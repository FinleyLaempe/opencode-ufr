import { afterEach, describe, expect, test } from "bun:test"
import { PROTO_ISAKMP } from "../../src/daemon/vpn/ike"
import { VpnManager } from "../../src/daemon/vpn/manager"
import { EventLog, VirtualIpsecGateway } from "../support/virtual-ipsec"

let servers: Bun.Server<never>[] = []
afterEach(() => {
  for (const s of servers) s.stop(true)
  servers = []
})

function fakeUfr(o: { type: string; status?: number }) {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      calls.push(new URL(req.url).pathname)
      const type = o.type
      return new Response(type === "json" ? '{"detail":"Not authenticated"}' : '<title>Zugriff eingeschränkt | VPN erforderlich</title>', {
        status: o.status ?? 200,
        headers: { "content-type": type === "json" ? "application/json" : "text/html" },
      })
    },
  })
  servers.push(server)
  return { server, calls, url: `http://127.0.0.1:${server.port}/api` }
}

function fakeGateway(o: { status: number; body: string; cookie?: string }) {
  const calls: { path: string; status: number }[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      calls.push({ path, status: o.status })
      const headers = new Headers()
      if (o.cookie) headers.append("Set-Cookie", o.cookie)
      return new Response(o.body, { status: o.status, headers })
    },
  })
  servers.push(server)
  return { server, calls, url: `http://127.0.0.1:${server.port}` }
}

/** Accepts connections and never answers — a gateway behind a route that just went away. */
function silentGateway() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  listeners.push(listener)
  return { url: `http://127.0.0.1:${listener.port}` }
}
let listeners: { stop(force?: boolean): void }[] = []
afterEach(() => {
  for (const l of listeners) l.stop(true)
  listeners = []
})

/** Stopped after the test: a failed manager keeps reconnecting, into whatever test file runs next. */
function manager(o: ConstructorParameters<typeof VpnManager>[0]) {
  const m = new VpnManager(o)
  managers.push(m)
  return m
}
let managers: VpnManager[] = []
afterEach(async () => {
  await Promise.all(managers.map((m) => m.stop()))
  managers = []
})

const NO_CREDENTIALS = null
const CREDS = { user: "xx0000@uni-freiburg.de", pass: "pw" }
const LOG = () => {}
const SSL = { protocol: "ssl", psk: "homeoffice" } as const

describe("VpnManager", () => {
  test("direct JSON answer → no tunnel, no credentials needed", async () => {
    const ufr = fakeUfr({ type: "json" })
    const m = manager({ ...SSL, gateway: "https://fortivpn.example", upstreamHost: "x", baseUrl: ufr.url, credentials: NO_CREDENTIALS, log: LOG })
    expect(await m.ensurePath()).toBe("direct")
    expect(m.status.mode).toBe("off")
    expect(m.status.detail).toContain("directly")
  })

  test("VPN page + no login → failed with a clear message", async () => {
    const ufr = fakeUfr({ type: "html" })
    const m = manager({ ...SSL, gateway: "https://fortivpn.example", upstreamHost: "x", baseUrl: ufr.url, credentials: NO_CREDENTIALS, log: LOG })
    expect(await m.ensurePath()).toBe("failed")
    expect(m.status.mode).toBe("failed")
    expect(m.status.detail).toContain("uni login")
  })

  test("VPN page + login + gateway rejects the password → failed, credentials error", async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = fakeGateway({ status: 405, body: "ret=0" })
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: LOG })
    expect(await m.ensurePath()).toBe("failed")
    expect(m.status.mode).toBe("failed")
    expect(m.status.detail).toContain("rejected the login")
    expect(gw.calls.some((c) => c.path === "/remote/logincheck")).toBe(true)
  })

  test("a gateway that stops answering fails the attempt instead of wedging every later call (regression: own VPN toggled)", async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = silentGateway()
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: LOG, loginTimeoutMs: 200 })
    try {
      expect(await m.ensurePath()).toBe("failed")
      expect(m.status.detail).toContain("did not answer")
    } finally {
      await m.stop()
    }
  })

  test("a caller's abort ends its wait for the tunnel", async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = silentGateway()
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: LOG, loginTimeoutMs: 60_000 })
    try {
      const t0 = performance.now()
      await expect(m.transport().fetch(`${ufr.url}/models`, { signal: AbortSignal.timeout(100) })).rejects.toThrow()
      expect(performance.now() - t0).toBeLessThan(2_000)
    } finally {
      await m.stop()
    }
  })

  test('protocol "ssl" never tries IPsec: the failure is the SSL-VPN one alone', async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = fakeGateway({ status: 405, body: "ret=0" })
    const logs: string[] = []
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: (msg) => logs.push(msg) })
    try {
      expect(await m.ensurePath()).toBe("failed")
      expect(m.status.detail).toStartWith("the uni VPN rejected the login")
      expect(`${m.status.detail}\n${logs.join("\n")}`).not.toContain("IPsec")
    } finally {
      await m.stop()
    }
  })

  test('protocol "auto": when SSL-VPN and IPsec both fail, the detail names both reasons', async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = fakeGateway({ status: 405, body: "ret=0" })
    const ipsec = await VirtualIpsecGateway.start({ user: CREDS.user, pass: "another password" })
    const m = manager({ gateway: gw.url, protocol: "auto", psk: "homeoffice", ipsecPorts: ipsec.ports, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: LOG })
    try {
      expect(await m.ensurePath()).toBe("failed")
      expect(m.status.detail).toMatch(/^SSL-VPN: the uni VPN rejected the login.*; IPsec: the uni VPN rejected the login/)
    } finally {
      await m.stop()
      await ipsec.close()
    }
  })

  test('protocol "auto": SSL-VPN rejected → up over IPsec, which goes first on the next attempt', async () => {
    const ufr = fakeUfr({ type: "html" })
    const ssl = fakeGateway({ status: 405, body: "ret=0" })
    const ipsec = await VirtualIpsecGateway.start({ user: CREDS.user, pass: CREDS.pass, innerIp: "10.212.134.7" })
    const logins = () => ssl.calls.filter((c) => c.path === "/remote/logincheck").length
    const reconnects = new EventLog<{ type: "scheduled" }>()
    const m = manager({
      gateway: ssl.url, protocol: "auto", psk: "homeoffice", ipsecPorts: ipsec.ports, upstreamHost: "127.0.0.1", baseUrl: ufr.url, credentials: CREDS,
      log: (msg) => { if (msg.startsWith("vpn reconnect")) reconnects.push({ type: "scheduled" }) },
    })
    try {
      expect(await m.ensurePath()).toBe("vpn")
      expect(m.status.detail).toBe("tunnel up over IPsec (inner ip 10.212.134.7)")
      expect(logins()).toBe(1)

      ipsec.sendDelete(PROTO_ISAKMP)
      await reconnects.wait("scheduled")
      expect(m.status.mode).toBe("failed")

      expect(await m.ensurePath()).toBe("vpn")
      expect(m.status.detail).toContain("over IPsec")
      expect(logins()).toBe(1)
    } finally {
      await m.stop()
      await ipsec.close()
    }
  })

  test("mode always skips the direct check entirely", async () => {
    const ufr = fakeUfr({ type: "json" })
    const gw = fakeGateway({ status: 405, body: "ret=0" })
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, mode: "always", log: LOG })
    expect(await m.ensurePath()).toBe("failed") // tunnel attempted, login rejected by the fake gw
    expect(ufr.calls).toEqual([]) // UFR was never probed directly
  })

  test("UFR's HTML on the direct path drops the cached verdict, so the next call re-checks the route", async () => {
    const o = { type: "json" }
    const ufr = fakeUfr(o)
    const m = manager({ ...SSL, gateway: "https://fortivpn.example", upstreamHost: "x", baseUrl: ufr.url, credentials: NO_CREDENTIALS, log: LOG })
    expect(await m.ensurePath()).toBe("direct")
    const probes = () => ufr.calls.filter((p) => p.endsWith("/models")).length
    expect(probes()).toBe(1)
    o.type = "html" // the route changed: UFR now answers with its VPN page
    const res = await m.transport().fetch(`${ufr.url}/chat/completions`, { method: "POST" })
    expect(res.headers.get("content-type")).toContain("html")
    await m.ensurePath()
    expect(probes()).toBe(2)
  })

  test("a fresh direct check is cached: repeated calls do not re-probe UFR", async () => {
    const ufr = fakeUfr({ type: "json" })
    const m = manager({ ...SSL, gateway: "https://fortivpn.example", upstreamHost: "x", baseUrl: ufr.url, credentials: NO_CREDENTIALS, log: LOG })
    await m.ensurePath()
    const after = ufr.calls.length
    expect(after).toBeGreaterThan(0)
    await m.ensurePath()
    await m.ensurePath()
    expect(ufr.calls.length).toBe(after)
  })

  test("stop() during an in-flight connect shuts down cleanly instead of leaking the attempt", async () => {
    const ufr = fakeUfr({ type: "html" })
    const gw = silentGateway()
    const m = manager({ ...SSL, gateway: gw.url, upstreamHost: "x", baseUrl: ufr.url, credentials: CREDS, log: LOG, loginTimeoutMs: 60_000 })
    const inFlight = m.ensurePath() // connect starts, the silent gateway stalls it
    await Bun.sleep(50)
    await m.stop()
    expect(m.status.mode).toBe("off")
    expect(m.status.detail).toBe("stopped")
    // the stalled attempt fails on its own later; connect() swallows it because stopped
    inFlight.catch(() => {})
  })
})
