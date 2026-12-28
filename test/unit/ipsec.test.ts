import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createSocket, Socket } from "node:dgram"
import { openIpsecTunnel, type Timing } from "../../src/daemon/vpn/ipsec"
import type { Tunnel, TunnelInfo } from "../../src/daemon/vpn/tunnel"
import { PROTO_ESP, PROTO_ISAKMP } from "../../src/daemon/vpn/ike"
import { EventLog, VirtualIpsecGateway, type GatewayOptions } from "../support/virtual-ipsec"

const PSK = "homeoffice"
const USER = "xx0000@uni-freiburg.de"
const PASS = "correct horse"

type ClientEvent =
  | { type: "up"; cfg: TunnelInfo }
  | { type: "dead"; reason: string }
  | { type: "ip"; data: Buffer }
  | { type: "udp-error"; message: string }

const cleanups: (() => unknown)[] = []
let gateways: VirtualIpsecGateway[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  // whatever the gateway could not parse or verify is a client bug
  expect(gateways.flatMap((g) => g.events.of("error"))).toEqual([])
  gateways = []
})

async function gateway(opts: GatewayOptions = {}): Promise<VirtualIpsecGateway> {
  const gw = await VirtualIpsecGateway.start(opts)
  gateways.push(gw)
  cleanups.push(() => gw.close())
  return gw
}

async function open(ports: { ike: number; natt: number }, timing: Partial<Timing> = {}, psk = PSK) {
  const events = new EventLog<ClientEvent>()
  const logs: string[] = []
  const tunnel: Tunnel = await openIpsecTunnel({
    host: "127.0.0.1",
    psk,
    user: USER,
    pass: PASS,
    ports,
    timing,
    onEstablished: (cfg) => events.push({ type: "up", cfg }),
    onDead: (reason) => events.push({ type: "dead", reason }),
    onIp: (data) => events.push({ type: "ip", data: Buffer.from(data) }),
    log: (message) => {
      logs.push(message)
      if (message.startsWith("ipsec: udp error")) events.push({ type: "udp-error", message })
    },
  })
  cleanups.push(() => tunnel.close())
  return { tunnel, events, logs }
}

/** A gateway and a tunnel on which both sides have finished the last message. */
async function establish(opts: GatewayOptions = {}, timing: Partial<Timing> = {}) {
  const gw = await gateway(opts)
  const client = await open(gw.ports, timing)
  await client.events.wait("up")
  await gw.events.wait("quick-done")
  return { gw, ...client }
}

/** An IPv4 header is enough: ESP does not look inside. */
const packet = (n: number) => Buffer.concat([Buffer.from([0x45, 0, 0, 40]), Buffer.alloc(36, n)])

const deadReason = async (events: EventLog<ClientEvent>) => (await events.wait("dead")).reason

/** Replaces how the client's sockets connect (the gateway's only bind). */
function onConnect(connect: (socket: Socket, args: Parameters<Socket["connect"]>) => void): void {
  const spy = spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
    connect(this, args as Parameters<Socket["connect"]>)
  })
  cleanups.push(() => spy.mockRestore())
}

/** The client's sockets, UDP 500 first. Tests raise errors on them: Bun reports a refused port only on Linux. */
function clientSockets(): Socket[] {
  const sockets: Socket[] = []
  const connect = Socket.prototype.connect
  onConnect((socket, args) => {
    sockets.push(socket)
    connect.apply(socket, args)
  })
  return sockets
}

/** Binding the same port only works once the client's socket is gone. */
async function isFree(port: number): Promise<boolean> {
  const s = createSocket("udp4")
  const free = await new Promise<boolean>((resolve) => {
    s.once("error", () => resolve(false))
    s.bind(port, "127.0.0.1", () => resolve(true))
  })
  await new Promise<void>((r) => s.close(() => r()))
  return free
}

/** Every timer ipsec.ts has armed and neither cleared nor let fire; other code in this process has its own. */
function trackTimers(): Set<unknown> {
  const live = new Set<unknown>()
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const timer = real.set(() => {
      live.delete(timer)
      fn()
    }, ms)
    if (/vpn[\\/]ipsec\.ts/.test(new Error().stack ?? "")) live.add(timer)
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => {
    live.delete(timer)
    real.clear(timer)
  }) as typeof clearTimeout
  cleanups.push(() => Object.assign(globalThis, { setTimeout: real.set, clearTimeout: real.clear }))
  return live
}

describe("bring-up", () => {
  for (const keyBits of [256, 128] as const) {
    test(`AES-${keyBits}: established with the mode config values, one IP datagram each way`, async () => {
      const { gw, tunnel, events, logs } = await establish({ keyBits })
      expect(events.of("up")).toEqual([{ type: "up", cfg: { innerIp: "10.212.134.7", dns: ["10.1.0.53", "10.1.0.54"], mru: 1360 } }])
      expect(gw.events.of("quick")[0]!.idci).toBe("10.212.134.7")
      expect(gw.events.of("am1")[0]!.vids).toEqual([
        "4a131c81070358455c5728f20e95452f",
        "afcad71368a1f1c96b8696fc77570100",
        "09002689dfd6b712",
        "12f5f28c457168a9702d9fe274cc0100",
      ])
      tunnel.sendIp(packet(1))
      expect((await gw.events.wait("ip")).data).toEqual(packet(1))
      gw.sendIp(packet(2))
      expect((await events.wait("ip")).data).toEqual(packet(2))
      for (const secret of [PSK, USER, PASS]) expect(logs.join("\n")).not.toContain(secret)
    })
  }

  test("sendIp before the tunnel is up drops the datagram", async () => {
    const gw = await gateway()
    const { tunnel, events } = await open(gw.ports)
    tunnel.sendIp(packet(1))
    await events.wait("up")
    tunnel.sendIp(packet(2))
    expect((await gw.events.wait("ip")).data).toEqual(packet(2))
  })
})

describe("refusals", () => {
  test("wrong pre-shared key", async () => {
    const gw = await gateway({ psk: "something else" })
    const { events } = await open(gw.ports)
    expect(await deadReason(events)).toBe("the IPsec gateway did not accept the pre-shared key")
  })

  test("rejected login: acknowledged, then the ISAKMP SA is deleted", async () => {
    const gw = await gateway({ pass: "another password" })
    const { events } = await open(gw.ports)
    expect(await deadReason(events)).toBe("the uni VPN rejected the login (wrong user or password)")
    await gw.events.wait("xauth-ack")
    expect((await gw.events.wait("delete")).protocol).toBe(PROTO_ISAKMP)
  })

  test("request for a one-time code", async () => {
    const gw = await gateway({ askPasscode: true })
    const { events } = await open(gw.ports)
    expect(await deadReason(events)).toBe("the uni VPN asks for a one-time code, which the built-in IPsec tunnel does not support")
    expect(gw.events.of("modecfg")).toEqual([])
  })

  test("no proposal chosen", async () => {
    const gw = await gateway({ refuse: true })
    const { events } = await open(gw.ports)
    expect(await deadReason(events)).toBe("the IPsec gateway refused the connection: NO-PROPOSAL-CHOSEN")
  })

  test("mode config without a usable address", async () => {
    const gw = await gateway({ innerIp: "0.0.0.0" })
    const { events } = await open(gw.ports)
    expect(await deadReason(events)).toBe("the IPsec gateway assigned no inner address")
  })
})

describe("loss and silence", () => {
  test("a silent gateway: three retransmissions of the same bytes, then dead", async () => {
    const sink = createSocket("udp4")
    const received = new EventLog<{ type: "datagram"; data: Buffer }>()
    sink.on("message", (data) => received.push({ type: "datagram", data }))
    await new Promise<void>((r) => sink.bind(0, "127.0.0.1", r))
    cleanups.push(() => new Promise<void>((r) => sink.close(() => r())))
    const port = sink.address().port
    const { events } = await open({ ike: port, natt: port }, { retransmitMs: [10, 20, 40] })
    expect(await deadReason(events)).toBe("the IPsec gateway did not answer")
    await received.wait("datagram", 4)
    const sent = received.of("datagram").map((e) => e.data.toString("hex"))
    expect(sent).toEqual([sent[0]!, sent[0]!, sent[0]!, sent[0]!])
  })

  test("a lost opening is retransmitted", async () => {
    const { gw } = await establish({ lose: ["am1"] }, { retransmitMs: [100, 2_000, 4_000] })
    const openings = gw.events.of("am1")
    expect(openings.length).toBe(2)
    expect(openings[1]!.raw).toEqual(openings[0]!.raw)
  })

  // the client's own retransmission is out of reach: only answering the gateway's repeat can succeed
  const NEVER = { retransmitMs: [60_000] }

  test("a lost third message: the repeated second one gets it again", async () => {
    const { gw } = await establish({ lose: ["am3"] }, NEVER)
    expect(gw.events.of("am3").length).toBe(1)
  })

  test("a retransmitted XAuth request gets the identical reply", async () => {
    const { gw } = await establish({ lose: ["xauth-reply"] }, NEVER)
    const replies = gw.events.of("xauth-reply")
    expect(replies.length).toBe(2)
    expect(replies[1]!.raw).toEqual(replies[0]!.raw)
  })

  test("an address that cannot be connected rejects the open", async () => {
    onConnect((_, args) => (args as unknown[] as [number, string, (e: Error) => void])[2](new Error("connect ENETUNREACH")))
    await expect(open({ ike: 500, natt: 4500 })).rejects.toThrow("cannot open a socket to the IPsec gateway: connect ENETUNREACH")
  })

  test("a refused port before phase 1 is fatal at once, with the cause", async () => {
    const gw = await gateway()
    gw.mute = true
    const timers = trackTimers()
    const sockets = clientSockets()
    const { tunnel, events } = await open(gw.ports)
    sockets[0]!.emit("error", new Error("recv ECONNREFUSED"))
    expect(events.of("dead").map((e) => e.reason)).toEqual(["the IPsec gateway did not answer (recv ECONNREFUSED)"])
    // the manager closes a dead tunnel, maybe twice
    await tunnel.close()
    await tunnel.close()
    expect(timers.size).toBe(0)
    expect(events.all.map((e) => e.type)).toEqual(["dead"])
  })

  test("one socket error on an established tunnel is not fatal", async () => {
    const sockets = clientSockets()
    const { gw, tunnel, events } = await establish()
    sockets[1]!.emit("error", new Error("recv ECONNREFUSED"))
    expect(events.of("udp-error").map((e) => e.message)).toEqual(["ipsec: udp error: recv ECONNREFUSED"])
    gw.sendIp(packet(2))
    expect((await events.wait("ip")).data).toEqual(packet(2))
    tunnel.sendIp(packet(3))
    expect((await gw.events.wait("ip")).data).toEqual(packet(3))
    expect(events.of("dead")).toEqual([])
  })
})

describe("running tunnel", () => {
  test("the gateway's R-U-THERE is answered, a repeated one again", async () => {
    const { gw } = await establish()
    const probe = gw.sendDpd(4711)
    expect((await gw.events.wait("dpd-ack")).sequence).toBe(4711)
    gw.resend(probe)
    expect((await gw.events.wait("dpd-ack", 2)).sequence).toBe(4711)
  })

  test("idle: probes go out and answered ones keep the tunnel", async () => {
    const { gw, events } = await establish({}, { dpdMs: 40 })
    await gw.events.wait("dpd", 6)
    const sequences = gw.events.of("dpd").map((e) => e.sequence)
    expect(new Set(sequences).size).toBe(sequences.length)
    expect(events.of("dead")).toEqual([])
  })

  test("three unanswered probes are death", async () => {
    const gw = await gateway()
    gw.ignoreDpd = true
    const { events } = await open(gw.ports, { dpdMs: 30 })
    expect(await deadReason(events)).toBe("the IPsec gateway stopped answering (dead peer detection)")
    await gw.events.wait("delete", 2)
    expect(gw.events.of("dpd").length).toBe(3)
  })

  test("NAT keepalives", async () => {
    const { gw } = await establish({}, { keepaliveMs: 10 })
    await gw.events.wait("keepalive", 2)
  })

  test("Delete of the ISAKMP SA", async () => {
    const { gw, events } = await establish()
    gw.sendDelete(PROTO_ISAKMP)
    expect(await deadReason(events)).toBe("the IPsec gateway closed the connection")
  })

  test("Delete of the current ESP SA; one of an unknown SPI is ignored", async () => {
    const { gw, events } = await establish()
    gw.sendDelete(PROTO_ESP, 0xdead)
    gw.sendIp(packet(1))
    await events.wait("ip")
    expect(events.of("dead")).toEqual([])
    gw.sendDelete(PROTO_ESP)
    expect(await deadReason(events)).toBe("the IPsec gateway deleted the tunnel")
  })

  test("the phase 1 lifetime ends the tunnel", async () => {
    const gw = await gateway({ phase1LifeS: 100 })
    const { events } = await open(gw.ports, { secondMs: 3 })
    expect(await deadReason(events)).toBe("the IPsec phase 1 lifetime is over")
  })

  test("ESP: tampered, replayed and non-IPv4 packets are dropped", async () => {
    const { gw, events } = await establish()
    const good = gw.buildEsp(packet(1))
    const tampered = Buffer.from(gw.buildEsp(packet(2)))
    tampered[30]! ^= 1
    gw.sendRaw(tampered)
    gw.sendRaw(good)
    gw.sendRaw(good)
    gw.sendRaw(gw.buildEsp(packet(3), { nextHeader: 41 }))
    gw.sendIp(packet(4))
    await events.wait("ip", 2)
    expect(events.of("ip").map((e) => e.data)).toEqual([packet(1), packet(4)])
  })
})

describe("phase 2 rekey", () => {
  // the gateway grants 100 "seconds" to the first quick mode: rekey after 85 of them
  const SHORT = { secondMs: 2 }

  test("traffic moves to the new SA and packets still in flight on the old one arrive", async () => {
    const { gw, tunnel, events } = await establish({ quickLifeS: [100] }, SHORT)
    tunnel.sendIp(packet(1))
    expect((await gw.events.wait("ip")).sa).toBe(0)
    await gw.events.wait("quick-done", 2)
    tunnel.sendIp(packet(2))
    expect((await gw.events.wait("ip", 2)).sa).toBe(1)
    gw.sendIp(packet(3), 0)
    gw.sendIp(packet(4), 1)
    await events.wait("ip", 2)
    expect(events.of("ip").map((e) => e.data)).toEqual([packet(3), packet(4)])
    expect(events.of("up").length).toBe(1)
    expect(events.of("dead")).toEqual([])
  })

  test("after the grace period the old SA is deleted and no longer accepted", async () => {
    const { gw, events } = await establish({ quickLifeS: [100] }, { ...SHORT, graceMs: 20 })
    const gone = await gw.events.wait("delete")
    expect(gone.protocol).toBe(PROTO_ESP)
    expect(gone.spis).toEqual([gw.sas[0]!.spiOut.toString(16).padStart(8, "0")])
    gw.sendIp(packet(1), 0)
    gw.sendIp(packet(2), 1)
    await events.wait("ip")
    expect(events.of("ip").map((e) => e.data)).toEqual([packet(2)])
  })
})

describe("close", () => {
  test("sends Delete for ESP and ISAKMP, releases timers and sockets, stays silent; twice is fine", async () => {
    const timers = trackTimers()
    const { gw, tunnel, events } = await establish({ quickLifeS: [100] }, { secondMs: 2 })
    await gw.events.wait("quick-done", 2) // so that the grace timer is armed too
    expect(timers.size).toBeGreaterThanOrEqual(5) // DPD, keepalive, phase 1, rekey, grace
    const first = tunnel.close()
    await Promise.all([first, tunnel.close()])
    expect(timers.size).toBe(0)
    expect(gw.clientPorts.length).toBe(2)
    for (const port of gw.clientPorts) expect(await isFree(port)).toBe(true)
    await gw.events.wait("delete", 2)
    expect(gw.events.of("delete").map((d) => [d.protocol, d.spis.length])).toEqual([[PROTO_ESP, 2], [PROTO_ISAKMP, 1]])
    tunnel.sendIp(packet(1))
    await tunnel.close()
    expect(events.all.map((e) => e.type)).toEqual(["up"])
  })

  test("in the middle of the bring-up: no events, nothing left behind", async () => {
    const gw = await gateway()
    const timers = trackTimers()
    const { tunnel, events } = await open(gw.ports)
    await tunnel.close()
    expect(timers.size).toBe(0)
    expect(events.all).toEqual([])
    expect(gw.events.of("delete")).toEqual([])
  })

  test("from inside onDead", async () => {
    const gw = await gateway({ refuse: true })
    const events = new EventLog<{ type: "closed" } | { type: "dead" }>()
    const tunnel: Tunnel = await openIpsecTunnel({
      host: "127.0.0.1", psk: PSK, user: USER, pass: PASS, ports: gw.ports,
      onEstablished: () => {},
      onIp: () => {},
      onDead: () => {
        events.push({ type: "dead" })
        void tunnel.close().then(() => events.push({ type: "closed" }))
      },
    })
    cleanups.push(() => tunnel.close())
    await events.wait("closed")
    expect(events.of("dead").length).toBe(1)
  })
})
