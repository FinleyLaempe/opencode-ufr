/**
 * The IPsec backend: one IKEv1 session (aggressive mode, XAuth, mode config,
 * quick mode with PFS) and its ESP-in-UDP SAs, all on two unprivileged UDP
 * sockets. Carries IPv4 datagrams for the userspace TCP stack.
 * See docs/ipsec-protocol.md.
 */
import { randomBytes, randomInt } from "node:crypto"
import { createSocket, type Socket } from "node:dgram"
import { lookup } from "node:dns/promises"
import { EspSa } from "./esp"
import * as ike from "./ike"
import type { Tunnel, TunnelEvents } from "./tunnel"

export type Timing = {
  /** Waits before each retransmission; the last one is also waited once more before giving up. */
  retransmitMs: number[]
  /** Silence after which the gateway is probed (RFC 3706); three unanswered probes are fatal. */
  dpdMs: number
  keepaliveMs: number
  /** How long the previous inbound SA still accepts packets after a rekey. */
  graceMs: number
  /** Length of one second of SA lifetime (tests shrink it). */
  secondMs: number
}

const TIMING: Timing = {
  retransmitMs: [2_000, 4_000, 8_000],
  dpdMs: 20_000,
  keepaliveMs: 20_000,
  graceMs: 60_000,
  secondMs: 1_000,
}

const PORTS = { ike: 500, natt: 4500 }
const NON_ESP_MARKER = Buffer.alloc(4) // RFC 3948: tells IKE from ESP on port 4500
const KEEPALIVE = Buffer.from([0xff])
/** 1360 inner bytes are 1444 on the wire, which also fits a DS-Lite uplink. */
const MRU = 1360
const DPD_LIMIT = 3
const SEEN_LIMIT = 64

const NO_ANSWER = "the IPsec gateway did not answer"
const BAD_PSK = "the IPsec gateway did not accept the pre-shared key"
const BAD_LOGIN = "the uni VPN rejected the login (wrong user or password)"
const ONE_TIME_CODE = "the uni VPN asks for a one-time code, which the built-in IPsec tunnel does not support"

type Options = TunnelEvents & {
  host: string
  psk: string
  user: string
  pass: string
  log?: (msg: string) => void
  /** Test hooks: the gateway's ports (500/4500) and the timers. */
  ports?: { ike: number; natt: number }
  timing?: Partial<Timing>
}

type Timer = ReturnType<typeof setTimeout>
type QuickMode = { msgId: number; ni: Buffer; dh: ReturnType<typeof ike.createDh>; spi: number }

export async function openIpsecTunnel(o: Options): Promise<Tunnel> {
  const gateway = (await lookup(o.host, { family: 4 })).address
  const ports = o.ports ?? PORTS
  const ikeSocket = await connect(gateway, ports.ike)
  const nattSocket = await connect(gateway, ports.natt).catch((e) => {
    ikeSocket.close()
    throw e
  })
  const session = new IpsecSession(o, gateway, ports.natt, ikeSocket, nattSocket)
  session.start()
  return session
}

async function connect(address: string, port: number): Promise<Socket> {
  const socket = createSocket("udp4")
  await new Promise<void>((resolve, reject) => {
    const failed = (e: Error): void => {
      socket.close()
      reject(new Error(`cannot open a socket to the IPsec gateway: ${e.message}`))
    }
    socket.once("error", failed)
    // Bun hands a failed connect (offline: no route) to the callback, not to the error event
    socket.connect(port, address, (e?: Error) => {
      socket.off("error", failed)
      if (e) failed(e)
      else resolve()
    })
  })
  return socket
}

const messageId = (): number => randomInt(1, 0xffffffff)

class IpsecSession implements Tunnel {
  private readonly log: (msg: string) => void
  private readonly timing: Timing
  private state: "aggressive" | "xauth" | "modecfg" | "quick" | "up" = "aggressive"
  private done: Promise<void> | null = null // set once the session is shut down

  // phase 1
  private readonly ckyI = randomBytes(8)
  private ckyR: Buffer = Buffer.alloc(8)
  private readonly dh = ike.createDh()
  private readonly ni = randomBytes(32)
  private readonly offer = ike.phase1Offer()
  private keys: ike.Phase1Keys | null = null
  private encKey: Buffer = Buffer.alloc(0)
  private lastBlock: Buffer = Buffer.alloc(0) // last phase 1 ciphertext block
  private phase1Up = false
  private readonly ivs = new Map<number, Buffer>() // per transaction / quick mode exchange

  // inbound IKE messages already handled, with the answer they got
  private readonly seen = new Map<string, Buffer | null>()
  private inbound = ""

  private credentialsSent = false
  private modeId = 0
  private innerIp = ""
  private dns: string[] = []

  private quick: QuickMode | null = null
  private outbound: EspSa | null = null
  private inboundSas: EspSa[] = [] // newest first

  private retryTimer: Timer | undefined
  private dpdTimer: Timer | undefined
  private keepaliveTimer: Timer | undefined
  private phase1Timer: Timer | undefined
  private rekeyTimer: Timer | undefined
  private graceTimer: Timer | undefined
  private unanswered = 0
  private dpdSeq = randomInt(1, 0x7fffffff)

  constructor(
    private readonly o: Options,
    private readonly gateway: string,
    private readonly nattPort: number,
    private readonly ikeSocket: Socket,
    private readonly nattSocket: Socket,
  ) {
    this.log = o.log ?? (() => {})
    this.timing = { ...TIMING, ...o.timing }
    for (const socket of [ikeSocket, nattSocket]) {
      socket.on("message", (data) => this.receive(socket, data))
      socket.on("error", (e) => this.socketError(e))
    }
  }

  /** E.g. ICMP port unreachable. Final while the gateway has not answered yet; later a single
   *  error proves nothing, and retransmission and DPD decide. */
  private socketError(e: Error): void {
    if (this.done) return
    if (this.state === "aggressive") return this.fail(`${NO_ANSWER} (${e.message})`)
    this.log(`ipsec: udp error: ${e.message}`)
  }

  /** Aggressive mode, first message. */
  start(): void {
    const msg = ike.encodeMessage(
      { ckyI: this.ckyI, ckyR: this.ckyR, exchange: ike.EXCHANGE_AGGRESSIVE, flags: 0, msgId: 0 },
      ike.PAYLOAD_SA,
      ike.encodePayloads([
        { type: ike.PAYLOAD_SA, body: this.offer },
        { type: ike.PAYLOAD_KE, body: this.dh.ke },
        { type: ike.PAYLOAD_NONCE, body: this.ni },
        { type: ike.PAYLOAD_ID, body: this.identity(this.ikeSocket.address().address) },
        ...ike.VENDOR_IDS.map((body) => ({ type: ike.PAYLOAD_VID, body })),
      ]),
    )
    void this.transmit(this.ikeSocket, msg)
    this.expect(this.ikeSocket, msg)
  }

  sendIp(datagram: Uint8Array): void {
    // a dead tunnel drops like a downed interface: callers are timers and socket handlers
    if (this.done || !this.outbound) return
    void this.send(this.nattSocket, this.outbound.seal(datagram))
  }

  /** Also what tears a failed tunnel down, so calling it after onDead or twice is a no-op. */
  close(): Promise<void> {
    if (this.done) return this.done
    for (const t of [this.retryTimer, this.dpdTimer, this.keepaliveTimer, this.phase1Timer, this.rekeyTimer, this.graceTimer]) {
      clearTimeout(t)
    }
    const farewell: Buffer[] = []
    if (this.phase1Up) {
      if (this.inboundSas.length > 0) farewell.push(this.deleteMessage(ike.PROTO_ESP, this.inboundSas.map((sa) => ike.u32(sa.spi))))
      farewell.push(this.deleteMessage(ike.PROTO_ISAKMP, [Buffer.concat([this.ckyI, this.ckyR])]))
    }
    const sent = farewell.map((msg) => this.transmit(this.nattSocket, msg))
    this.done = Promise.all(sent).then(async () => {
      await Promise.all([this.ikeSocket, this.nattSocket].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
    })
    return this.done
  }

  private fail(reason: string): void {
    if (this.done) return
    this.log(`ipsec tunnel failed: ${reason}`)
    void this.close()
    this.o.onDead(reason)
  }

  // -- wire -------------------------------------------------------------------

  private send(socket: Socket, data: Buffer): Promise<void> {
    return new Promise((resolve) => {
      socket.send(data, (e) => {
        if (e) this.socketError(e)
        resolve()
      })
    })
  }

  private transmit(socket: Socket, msg: Buffer): Promise<void> {
    return this.send(socket, socket === this.nattSocket ? Buffer.concat([NON_ESP_MARKER, msg]) : msg)
  }

  /** Arm retransmission of a request until `answered()`. */
  private expect(socket: Socket, msg: Buffer): void {
    this.answered()
    const waits = this.timing.retransmitMs
    const arm = (attempt: number): void => {
      this.retryTimer = setTimeout(() => {
        if (attempt === waits.length) return this.fail(NO_ANSWER)
        void this.transmit(socket, msg)
        arm(attempt + 1)
      }, waits[Math.min(attempt, waits.length - 1)])
    }
    arm(0)
  }

  private answered(): void {
    clearTimeout(this.retryTimer)
  }

  private receive(socket: Socket, data: Buffer): void {
    if (this.done) return
    // Bun swallows what a socket handler throws, so nothing may get out of here unlogged
    try {
      if (socket === this.ikeSocket) return this.receiveIke(data)
      if (data.length === 1 && data[0] === 0xff) return
      if (data.length >= 4 && data.readUInt32BE(0) === 0) return this.receiveIke(data.subarray(4))
      this.receiveEsp(data)
    } catch (e) {
      this.log(`ipsec: dropped a packet: ${(e as Error).message}`)
    }
  }

  private receiveEsp(data: Buffer): void {
    if (data.length < 4) return
    const spi = data.readUInt32BE(0)
    const ip = this.inboundSas.find((sa) => sa.spi === spi)?.open(data)
    if (!ip) return
    this.alive()
    this.o.onIp(ip)
  }

  private receiveIke(msg: Buffer): void {
    const digest = ike.sha256(msg).toString("base64")
    const previous = this.seen.get(digest)
    if (previous !== undefined) {
      // the gateway retransmitted: our answer got lost
      if (previous) void this.transmit(this.nattSocket, previous)
      return
    }
    const h = ike.decodeMessage(msg)
    if (!ike.equal(h.ckyI, this.ckyI)) return
    this.inbound = digest

    if (this.state === "aggressive") {
      if (h.flags & ike.FLAG_ENCRYPTED) return
      if (h.exchange === ike.EXCHANGE_AGGRESSIVE) return this.onAggressive(h)
      if (h.exchange === ike.EXCHANGE_INFORMATIONAL) return this.onRefusal(h)
      return
    }
    // from here on only what phase 1 keys protect counts
    if (!(h.flags & ike.FLAG_ENCRYPTED) || !ike.equal(h.ckyR, this.ckyR)) return
    if (h.exchange === ike.EXCHANGE_TRANSACTION) return this.onTransaction(h)
    if (h.exchange === ike.EXCHANGE_QUICK) return this.onQuick(h)
    if (h.exchange === ike.EXCHANGE_INFORMATIONAL) return this.onInformational(h)
  }

  /** The inbound message was genuine: remember it, and answer it if there is an answer. */
  private accept(reply?: Buffer): void {
    this.seen.set(this.inbound, reply ?? null)
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.keys().next().value!)
    this.alive()
    if (reply) void this.transmit(this.nattSocket, reply)
  }

  // -- phase 1 ------------------------------------------------------------------

  private identity(address: string): Buffer {
    return Buffer.concat([Buffer.from([ike.ID_IPV4_ADDR, 0, 0, 0]), ike.ipv4Bytes(address)])
  }

  /** An unprotected notification can only be believed while there are no keys yet. */
  private onRefusal(h: ReturnType<typeof ike.decodeMessage>): void {
    const { payloads } = ike.decodePayloads(h.first, h.body)
    const { type } = ike.decodeNotify(ike.payload(payloads, ike.PAYLOAD_NOTIFY))
    if (type < ike.NOTIFY_STATUS_MIN) this.fail(`the IPsec gateway refused the connection: ${ike.notifyName(type)}`)
  }

  /** Aggressive mode, second message: authenticate the gateway and send the third. */
  private onAggressive(h: ReturnType<typeof ike.decodeMessage>): void {
    const { payloads } = ike.decodePayloads(h.first, h.body)
    const sa = ike.payload(payloads, ike.PAYLOAD_SA)
    const gxr = ike.payload(payloads, ike.PAYLOAD_KE)
    const nr = ike.payload(payloads, ike.PAYLOAD_NONCE)
    const idir = ike.payload(payloads, ike.PAYLOAD_ID)
    const hashR = ike.payload(payloads, ike.PAYLOAD_HASH)
    let choice: ReturnType<typeof ike.chosenPhase1>
    try {
      choice = ike.chosenPhase1(sa)
    } catch (e) {
      return this.fail(`the IPsec gateway answered with an unusable proposal: ${(e as Error).message}`)
    }
    const ckyR = Buffer.from(h.ckyR)
    const gxy = this.dh.secret(gxr)
    const keys = ike.phase1Keys(this.o.psk, this.ni, nr, gxy, this.ckyI, ckyR)
    if (!ike.equal(hashR, ike.authHash(keys.skeyid, gxr, this.dh.ke, ckyR, this.ckyI, this.offer, idir))) {
      return this.fail(BAD_PSK)
    }
    this.answered()
    this.ckyR = ckyR
    this.keys = keys
    this.encKey = keys.e.subarray(0, choice.keyLen)

    const idii = this.identity(this.ikeSocket.address().address)
    const cipher = ike.cbcEncrypt(this.encKey, ike.deriveIv(this.dh.ke, gxr), pad(ike.encodePayloads([
      { type: ike.PAYLOAD_HASH, body: ike.authHash(keys.skeyid, this.dh.ke, gxr, this.ckyI, ckyR, this.offer, idii) },
      { type: ike.PAYLOAD_NATD, body: ike.natD(this.ckyI, ckyR, this.gateway, this.nattPort) },
      // random on purpose: the gateway has to see a NAT so that it wraps ESP in UDP (raw ESP needs root)
      { type: ike.PAYLOAD_NATD, body: randomBytes(32) },
    ])))
    this.lastBlock = cipher.subarray(cipher.length - 16)
    const reply = ike.encodeMessage(
      { ckyI: this.ckyI, ckyR, exchange: ike.EXCHANGE_AGGRESSIVE, flags: ike.FLAG_ENCRYPTED, msgId: 0 },
      ike.PAYLOAD_HASH,
      cipher,
    )
    this.state = "xauth"
    this.phase1Up = true
    this.phase1Timer = setTimeout(
      () => this.fail("the IPsec phase 1 lifetime is over"),
      choice.lifeS * this.timing.secondMs * 0.9,
    )
    this.log("ipsec: phase 1 established")
    this.accept(reply)
    this.expect(this.nattSocket, reply)
  }

  // -- protected exchanges -----------------------------------------------------

  private iv(msgId: number): Buffer {
    return this.ivs.get(msgId) ?? ike.deriveIv(this.lastBlock, ike.u32(msgId))
  }

  /** Encrypt `HASH | payloads`; by default HASH = prf(SKEYID_a, msgId | payloads). */
  private protect(
    exchange: number,
    msgId: number,
    payloads: ike.Payload[],
    hash = (rest: Buffer) => ike.prf(this.keys!.a, ike.u32(msgId), rest),
  ): Buffer {
    const body = ike.encodePayloads([{ type: ike.PAYLOAD_HASH, body: hash(ike.encodePayloads(payloads)) }, ...payloads])
    const cipher = ike.cbcEncrypt(this.encKey, this.iv(msgId), pad(body))
    if (exchange !== ike.EXCHANGE_INFORMATIONAL) this.ivs.set(msgId, cipher.subarray(cipher.length - 16))
    return ike.encodeMessage(
      { ckyI: this.ckyI, ckyR: this.ckyR, exchange, flags: ike.FLAG_ENCRYPTED, msgId },
      ike.PAYLOAD_HASH,
      cipher,
    )
  }

  /** Decrypt and authenticate; `nonce` is the Ni that HASH(2) of quick mode covers. */
  private unprotect(h: ReturnType<typeof ike.decodeMessage>, nonce: Buffer = Buffer.alloc(0)): ike.Payload[] {
    const plain = ike.cbcDecrypt(this.encKey, this.iv(h.msgId), h.body)
    const { payloads, length } = ike.decodePayloads(h.first, plain)
    const [first, ...rest] = payloads
    if (first?.type !== ike.PAYLOAD_HASH) throw new ike.IkeError("protected message without a hash")
    const expected = ike.prf(this.keys!.a, ike.u32(h.msgId), nonce, plain.subarray(4 + first.body.length, length))
    if (!ike.equal(first.body, expected)) throw new ike.IkeError("wrong message hash")
    if (h.exchange !== ike.EXCHANGE_INFORMATIONAL) this.ivs.set(h.msgId, h.body.subarray(h.body.length - 16))
    return rest
  }

  // -- XAuth and mode config -----------------------------------------------------

  private onTransaction(h: ReturnType<typeof ike.decodeMessage>): void {
    const cfg = ike.decodeCfg(ike.payload(this.unprotect(h), ike.PAYLOAD_ATTR))
    if (cfg.type === ike.CFG_REQUEST && this.state === "xauth") return this.onLoginRequest(h.msgId, cfg)
    if (cfg.type === ike.CFG_SET) return this.onLoginStatus(h.msgId, cfg)
    if (cfg.type === ike.CFG_REPLY && this.state === "modecfg" && h.msgId === this.modeId) return this.onModeConfig(cfg)
  }

  private transaction(msgId: number, cfg: ike.Cfg): Buffer {
    return this.protect(ike.EXCHANGE_TRANSACTION, msgId, [{ type: ike.PAYLOAD_ATTR, body: ike.encodeCfg(cfg) }])
  }

  private onLoginRequest(msgId: number, cfg: ike.Cfg): void {
    const attrs: ike.Attr[] = []
    for (const a of cfg.attrs) {
      if (a.type === ike.XAUTH_USER_NAME) attrs.push({ type: a.type, value: Buffer.from(this.o.user) })
      else if (a.type === ike.XAUTH_USER_PASSWORD) attrs.push({ type: a.type, value: Buffer.from(this.o.pass) })
      else if (a.type === ike.XAUTH_TYPE && ike.attrNumber(a) === 0) attrs.push({ type: a.type, value: 0 })
      else if (a.type !== ike.XAUTH_MESSAGE) return this.fail(ONE_TIME_CODE)
    }
    // asked for the password again after we answered: never repeat it blindly
    if (this.credentialsSent) return this.fail(BAD_LOGIN)
    this.credentialsSent = true
    const reply = this.transaction(msgId, { type: ike.CFG_REPLY, id: cfg.id, attrs })
    this.accept(reply)
    this.expect(this.nattSocket, reply)
  }

  private onLoginStatus(msgId: number, cfg: ike.Cfg): void {
    const status = ike.attrNumber(cfg.attrs.find((a) => a.type === ike.XAUTH_STATUS))
    if (status === undefined) return
    this.accept(this.transaction(msgId, { type: ike.CFG_ACK, id: cfg.id, attrs: [] }))
    if (status !== 1) return this.fail(BAD_LOGIN)
    if (this.state !== "xauth") return
    this.log("ipsec: login accepted")
    this.state = "modecfg"
    this.modeId = messageId()
    const empty = Buffer.alloc(0)
    const request = this.transaction(this.modeId, {
      type: ike.CFG_REQUEST,
      id: randomInt(1, 0xffff),
      attrs: [ike.CFG_IP4_ADDRESS, ike.CFG_IP4_NETMASK, ike.CFG_IP4_DNS].map((type) => ({ type, value: empty })),
    })
    void this.transmit(this.nattSocket, request)
    this.expect(this.nattSocket, request)
  }

  private onModeConfig(cfg: ike.Cfg): void {
    const addresses = (type: number) => cfg.attrs.flatMap((a) =>
      a.type === type && Buffer.isBuffer(a.value) && a.value.length === 4 && a.value.readUInt32BE(0) !== 0
        ? [a.value.join(".")]
        : [],
    )
    const [innerIp] = addresses(ike.CFG_IP4_ADDRESS)
    if (!innerIp) return this.fail("the IPsec gateway assigned no inner address")
    this.innerIp = innerIp
    this.dns = addresses(ike.CFG_IP4_DNS)
    this.log(`ipsec: inner ip ${innerIp}, dns ${this.dns.join(", ") || "none"}`)
    this.accept()
    this.state = "quick"
    this.startQuickMode()
  }

  // -- quick mode ----------------------------------------------------------------

  private startQuickMode(): void {
    const quick = { msgId: messageId(), ni: randomBytes(32), dh: ike.createDh(), spi: randomInt(0x100, 0xffffffff) }
    this.quick = quick
    const msg = this.protect(ike.EXCHANGE_QUICK, quick.msgId, [
      { type: ike.PAYLOAD_SA, body: ike.phase2Offer(quick.spi) },
      { type: ike.PAYLOAD_NONCE, body: quick.ni },
      { type: ike.PAYLOAD_KE, body: quick.dh.ke },
      { type: ike.PAYLOAD_ID, body: this.identity(this.innerIp) },
      // 0.0.0.0/0: the gateway decides what it routes
      { type: ike.PAYLOAD_ID, body: Buffer.concat([Buffer.from([ike.ID_IPV4_SUBNET, 0, 0, 0]), Buffer.alloc(8)]) },
    ])
    void this.transmit(this.nattSocket, msg)
    this.expect(this.nattSocket, msg)
  }

  private onQuick(h: ReturnType<typeof ike.decodeMessage>): void {
    const quick = this.quick
    if (!quick || h.msgId !== quick.msgId) {
      this.log("ipsec: ignored a quick mode the gateway started")
      return
    }
    const payloads = this.unprotect(h, quick.ni)
    const nr = ike.payload(payloads, ike.PAYLOAD_NONCE)
    const sa = ike.payload(payloads, ike.PAYLOAD_SA)
    let choice: ReturnType<typeof ike.chosenPhase2>
    try {
      choice = ike.chosenPhase2(sa)
    } catch (e) {
      return this.fail(`the IPsec gateway answered with an unusable proposal: ${(e as Error).message}`)
    }
    const gqm = quick.dh.secret(ike.payload(payloads, ike.PAYLOAD_KE))
    let lifeS = choice.lifeS
    for (const p of payloads) {
      if (p.type !== ike.PAYLOAD_NOTIFY) continue
      const notify = ike.decodeNotify(p.body)
      if (notify.type === ike.NOTIFY_RESPONDER_LIFETIME) lifeS = Math.min(lifeS, ike.responderLifetime(notify.data) ?? lifeS)
    }
    this.answered()
    this.quick = null
    this.accept(this.protect(ike.EXCHANGE_QUICK, h.msgId, [], () =>
      ike.prf(this.keys!.a, Buffer.from([0]), ike.u32(h.msgId), quick.ni, nr)))
    this.ivs.delete(h.msgId)

    const esp = (spi: number): EspSa => {
      const km = ike.keymat(this.keys!.d, gqm, spi, quick.ni, nr, choice.keyLen + 32)
      return new EspSa(spi, km.subarray(0, choice.keyLen), km.subarray(choice.keyLen))
    }
    this.outbound = esp(choice.spi)
    this.inboundSas.unshift(esp(quick.spi))
    if (this.inboundSas.length > 1) this.retireOldSas()
    this.rekeyTimer = setTimeout(() => this.startQuickMode(), lifeS * this.timing.secondMs * 0.85)

    if (this.state === "up") {
      this.log("ipsec: phase 2 rekeyed")
      return
    }
    this.state = "up"
    this.armDpd()
    this.armKeepalive()
    this.log("ipsec: tunnel established")
    this.o.onEstablished({ innerIp: this.innerIp, dns: [...this.dns], mru: MRU })
  }

  /** Keep the replaced inbound SA for packets in flight, then tell the gateway it is gone. */
  private retireOldSas(): void {
    clearTimeout(this.graceTimer)
    this.graceTimer = setTimeout(() => {
      const old = this.inboundSas.splice(1)
      void this.transmit(this.nattSocket, this.deleteMessage(ike.PROTO_ESP, old.map((sa) => ike.u32(sa.spi))))
    }, this.timing.graceMs)
  }

  // -- informational, DPD, keepalive ---------------------------------------------

  private informational(type: number, body: Buffer): Buffer {
    return this.protect(ike.EXCHANGE_INFORMATIONAL, messageId(), [{ type, body }])
  }

  private deleteMessage(protocol: number, spis: Buffer[]): Buffer {
    return this.informational(ike.PAYLOAD_DELETE, ike.encodeDelete(protocol, spis))
  }

  private dpdMessage(type: number, sequence: Buffer): Buffer {
    return this.informational(ike.PAYLOAD_NOTIFY, ike.encodeNotify({
      protocol: ike.PROTO_ISAKMP,
      spi: Buffer.concat([this.ckyI, this.ckyR]),
      type,
      data: sequence,
    }))
  }

  private onInformational(h: ReturnType<typeof ike.decodeMessage>): void {
    for (const p of this.unprotect(h)) {
      if (p.type === ike.PAYLOAD_DELETE) {
        const { protocol, spis } = ike.decodeDelete(p.body)
        if (protocol === ike.PROTO_ISAKMP && spis.some((s) => ike.equal(s, Buffer.concat([this.ckyI, this.ckyR])))) {
          return this.fail("the IPsec gateway closed the connection")
        }
        const current = [this.outbound?.spi, this.inboundSas[0]?.spi]
        if (protocol === ike.PROTO_ESP && spis.some((s) => s.length === 4 && current.includes(s.readUInt32BE(0)))) {
          return this.fail("the IPsec gateway deleted the tunnel")
        }
        this.accept()
      } else if (p.type === ike.PAYLOAD_NOTIFY) {
        const notify = ike.decodeNotify(p.body)
        if (notify.type === ike.NOTIFY_R_U_THERE) {
          this.accept(this.dpdMessage(ike.NOTIFY_R_U_THERE_ACK, notify.data))
          continue
        }
        // an error while we wait for an answer is that answer; later it is only worth a line
        if (notify.type < ike.NOTIFY_STATUS_MIN) {
          if (this.state !== "up" || this.quick) return this.fail(`the IPsec gateway refused: ${ike.notifyName(notify.type)}`)
          this.log(`ipsec: gateway reports ${ike.notifyName(notify.type)}`)
        }
        this.accept()
      }
    }
  }

  private alive(): void {
    this.unanswered = 0
    this.dpdTimer?.refresh()
  }

  private armDpd(): void {
    this.dpdTimer = setTimeout(() => {
      if (this.unanswered === DPD_LIMIT) return this.fail("the IPsec gateway stopped answering (dead peer detection)")
      this.unanswered++
      void this.transmit(this.nattSocket, this.dpdMessage(ike.NOTIFY_R_U_THERE, ike.u32(this.dpdSeq++)))
      this.armDpd()
    }, this.timing.dpdMs)
  }

  private armKeepalive(): void {
    this.keepaliveTimer = setTimeout(() => {
      void this.send(this.nattSocket, KEEPALIVE)
      this.armKeepalive()
    }, this.timing.keepaliveMs)
  }
}

/** IKE pads encrypted messages with zero bytes up to the block size (RFC 2409 appendix B). */
function pad(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((16 - (data.length % 16)) % 16)])
}
