/**
 * A virtual IPsec gateway on loopback UDP: the responder side of IKEv1 aggressive
 * mode, XAuth, mode config and quick mode plus ESP, per docs/ipsec-protocol.md.
 * It deliberately has its own parsing, key derivation and ESP and imports only
 * numbers from the client, so a wrong formula there cannot pass its own test.
 */
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, randomBytes } from "node:crypto"
import { createSocket, type RemoteInfo, type Socket } from "node:dgram"
import {
  AUTH_HMAC_SHA2_256,
  AUTH_XAUTH_PSK,
  CFG_ACK,
  CFG_IP4_ADDRESS,
  CFG_IP4_DNS,
  CFG_IP4_NETMASK,
  CFG_REPLY,
  CFG_REQUEST,
  CFG_SET,
  ENCAP_UDP_TUNNEL,
  ENC_AES_CBC,
  EXCHANGE_AGGRESSIVE,
  EXCHANGE_INFORMATIONAL,
  EXCHANGE_QUICK,
  EXCHANGE_TRANSACTION,
  GROUP_ECP384,
  HASH_SHA2_256,
  ID_IPV4_ADDR,
  ID_IPV4_SUBNET,
  NOTIFY_NO_PROPOSAL_CHOSEN,
  NOTIFY_RESPONDER_LIFETIME,
  NOTIFY_R_U_THERE,
  NOTIFY_R_U_THERE_ACK,
  P1_AUTH,
  P1_ENCRYPTION,
  P1_GROUP,
  P1_HASH,
  P1_KEY_LENGTH,
  P1_LIFE,
  P2_AUTH,
  P2_ENCAPSULATION,
  P2_GROUP,
  P2_KEY_LENGTH,
  PAYLOAD_ATTR,
  PAYLOAD_DELETE,
  PAYLOAD_HASH,
  PAYLOAD_ID,
  PAYLOAD_KE,
  PAYLOAD_NATD,
  PAYLOAD_NONCE,
  PAYLOAD_NOTIFY,
  PAYLOAD_PROPOSAL,
  PAYLOAD_SA,
  PAYLOAD_TRANSFORM,
  PAYLOAD_VID,
  PROTO_ESP,
  PROTO_ISAKMP,
  XAUTH_PASSCODE,
  XAUTH_STATUS,
  XAUTH_TYPE,
  XAUTH_USER_NAME,
  XAUTH_USER_PASSWORD,
} from "../../src/daemon/vpn/ike"

// the real one: waits must not show up among the timers a test tracks
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

/** Events of a test, awaitable without racing: `wait` also counts what already happened. */
export class EventLog<E extends { type: string }> {
  readonly all: E[] = []
  private waiters = new Set<() => void>()

  push(event: E): void {
    this.all.push(event)
    for (const w of [...this.waiters]) w()
  }

  of<T extends E["type"]>(type: T): Extract<E, { type: T }>[] {
    return this.all.filter((e): e is Extract<E, { type: T }> => e.type === type)
  }

  /** The `nth` event of this type, waiting for it if it has not happened yet. */
  wait<T extends E["type"]>(type: T, nth = 1, ms = 4_000): Promise<Extract<E, { type: T }>> {
    return new Promise((resolve, reject) => {
      const check = (): void => {
        const found = this.of(type)[nth - 1]
        if (!found) return
        realClearTimeout(timer)
        this.waiters.delete(check)
        resolve(found)
      }
      const timer = realSetTimeout(() => {
        this.waiters.delete(check)
        reject(new Error(`no ${type} #${nth} within ${ms} ms; saw ${this.all.map((e) => e.type).join(", ") || "nothing"}`))
      }, ms)
      this.waiters.add(check)
      check()
    })
  }
}

export type GatewayEvent =
  | { type: "am1"; vids: string[]; raw: Buffer }
  | { type: "am3" }
  | { type: "xauth-reply"; raw: Buffer }
  | { type: "xauth-ack" }
  | { type: "modecfg" }
  | { type: "quick"; nth: number; idci: string }
  | { type: "quick-done"; nth: number }
  | { type: "ip"; data: Buffer; sa: number }
  | { type: "esp-rejected"; why: string }
  | { type: "dpd"; sequence: number }
  | { type: "dpd-ack"; sequence: number }
  | { type: "delete"; protocol: number; spis: string[] }
  | { type: "keepalive" }
  | { type: "error"; message: string }

export type GatewayOptions = {
  psk?: string
  user?: string
  pass?: string
  innerIp?: string
  dns?: string[]
  /** Which of the offered AES key sizes to pick. */
  keyBits?: 128 | 256
  /** Answer the opening with NO-PROPOSAL-CHOSEN. */
  refuse?: boolean
  /** Ask for a one-time code after the password. */
  askPasscode?: boolean
  phase1LifeS?: number
  /** RESPONDER-LIFETIME for the nth quick mode; none when undefined. */
  quickLifeS?: (number | undefined)[]
  /** Lose the first message of these kinds. */
  lose?: ("am1" | "am3" | "xauth-reply")[]
}

type Payload = { type: number; body: Buffer }
type Sa = { spiIn: number; spiOut: number; inEnc: Buffer; inAuth: Buffer; outEnc: Buffer; outAuth: Buffer; seqOut: number; seqIn: number }
type Quick = { nth: number; ni: Buffer; nr: Buffer; sa: Sa }

const hmac = (key: Buffer | string, ...parts: Buffer[]) => createHmac("sha256", key).update(Buffer.concat(parts)).digest()
const sha = (...parts: Buffer[]) => createHash("sha256").update(Buffer.concat(parts)).digest()
const be16 = (n: number) => Buffer.from([n >> 8, n & 0xff])
const be32 = (n: number) => Buffer.from([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const quad = (ip: string) => Buffer.from(ip.split(".").map(Number))

function chain(payloads: Payload[]): Buffer {
  const out: Buffer[] = []
  for (let i = 0; i < payloads.length; i++) {
    const { body } = payloads[i]!
    out.push(Buffer.from([i + 1 < payloads.length ? payloads[i + 1]!.type : 0, 0]), be16(4 + body.length), body)
  }
  return Buffer.concat(out)
}

function unchain(first: number, data: Buffer): { list: Payload[]; end: number } {
  const list: Payload[] = []
  let at = 0
  for (let type = first; type !== 0; ) {
    const length = data.readUInt16BE(at + 2)
    if (length < 4 || at + length > data.length) throw new Error("gateway: bad payload length")
    list.push({ type, body: data.subarray(at + 4, at + length) })
    type = data[at]!
    at += length
  }
  return { list, end: at }
}

function attributes(data: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer>()
  for (let at = 0; at < data.length; ) {
    const type = data.readUInt16BE(at)
    if (type & 0x8000) {
      out.set(type & 0x7fff, data.subarray(at + 2, at + 4))
      at += 4
    } else {
      const length = data.readUInt16BE(at + 2)
      out.set(type, data.subarray(at + 4, at + 4 + length))
      at += 4 + length
    }
  }
  return out
}

const basic = (type: number, value: number) => Buffer.concat([be16(0x8000 | type), be16(value)])
const variable = (type: number, value: Buffer) => Buffer.concat([be16(type), be16(value.length), value])
const num = (b: Buffer | undefined) => (b ? b.readUIntBE(0, b.length) : -1)

function must(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`gateway: ${what}`)
}

/** The proposal inside an SA body, with each transform's attributes. */
function readProposal(sa: Buffer) {
  must(sa.readUInt32BE(0) === 1 && sa.readUInt32BE(4) === 1, "SA DOI/situation")
  const [proposal] = unchain(PAYLOAD_PROPOSAL, sa.subarray(8)).list
  const body = proposal!.body
  const spi = body.subarray(4, 4 + body[2]!)
  const transforms = unchain(PAYLOAD_TRANSFORM, body.subarray(4 + body[2]!)).list.map((t) => ({
    raw: t.body,
    num: t.body[0]!,
    id: t.body[1]!,
    attrs: attributes(t.body.subarray(4)),
  }))
  must(transforms.length === body[3], "transform count")
  return { num: body[0]!, protocol: body[1]!, spi, transforms }
}

function answerSa(protocol: number, spi: Buffer, transform: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from([1, protocol, spi.length, 1]), spi, chain([{ type: PAYLOAD_TRANSFORM, body: transform }])])
  return Buffer.concat([be32(1), be32(1), chain([{ type: PAYLOAD_PROPOSAL, body }])])
}

export class VirtualIpsecGateway {
  readonly events = new EventLog<GatewayEvent>()
  /** Ignore everything from now on. */
  mute = false
  ignoreDpd = false
  readonly ports = { ike: 0, natt: 0 }
  /** Source ports of the client, to check that it released them. */
  readonly clientPorts: number[] = []
  readonly sas: Sa[] = []

  private ike!: Socket
  private natt!: Socket
  private ikePeer!: RemoteInfo
  private nattPeer!: RemoteInfo
  private readonly ecdh = createECDH("secp384r1")
  private readonly ckyR = randomBytes(8)
  private ckyI: Buffer = Buffer.alloc(8)
  private ni: Buffer = Buffer.alloc(0)
  private readonly nr = randomBytes(20) // any size from 8 to 256 is legal
  private gxi: Buffer = Buffer.alloc(0)
  private sai: Buffer = Buffer.alloc(0)
  private idii: Buffer = Buffer.alloc(0)
  private skeyid: Buffer = Buffer.alloc(0)
  private skeyidD: Buffer = Buffer.alloc(0)
  private skeyidA: Buffer = Buffer.alloc(0)
  private key: Buffer = Buffer.alloc(0)
  private lastBlock: Buffer = Buffer.alloc(0)
  private readonly ivs = new Map<number, Buffer>()
  private am2: Buffer = Buffer.alloc(0)
  private xauthRequest: Buffer = Buffer.alloc(0)
  private quickCount = 0
  private readonly quicks = new Map<number, Quick>()
  private readonly lose: Set<string>
  private askedPasscode = false
  /** Messages already handled: a retransmission must not advance the IV state again. */
  private readonly seen = new Set<string>()
  private digest = ""

  private constructor(private readonly opts: GatewayOptions) {
    this.lose = new Set(opts.lose)
    this.ecdh.generateKeys()
  }

  static async start(opts: GatewayOptions = {}): Promise<VirtualIpsecGateway> {
    const gw = new VirtualIpsecGateway(opts)
    gw.ike = await gw.bind(0, (data, peer) => {
      gw.ikePeer = peer
      gw.note(peer.port)
      gw.receiveIke(data)
    })
    gw.natt = await gw.bind(0, (data, peer) => gw.receiveNatt(data, peer))
    gw.ports.ike = gw.ike.address().port
    gw.ports.natt = gw.natt.address().port
    return gw
  }

  async close(): Promise<void> {
    await Promise.all([this.ike, this.natt].map((s) => new Promise<void>((r) => s.close(() => r()))))
  }

  /** Take port 4500 away, so that the client's datagrams get ICMP port unreachable. */
  async unplug(): Promise<void> {
    await new Promise<void>((r) => this.natt.close(() => r()))
  }

  async plug(): Promise<void> {
    this.natt = await this.bind(this.ports.natt, (data, peer) => this.receiveNatt(data, peer))
  }

  private async bind(port: number, onData: (data: Buffer, peer: RemoteInfo) => void): Promise<Socket> {
    const socket = createSocket("udp4")
    socket.on("message", (data, peer) => {
      if (this.mute) return
      try {
        onData(data, peer)
      } catch (e) {
        this.events.push({ type: "error", message: (e as Error).message })
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject)
      socket.bind(port, "127.0.0.1", () => resolve())
    })
    return socket
  }

  private note(port: number): void {
    if (!this.clientPorts.includes(port)) this.clientPorts.push(port)
  }

  private receiveNatt(data: Buffer, peer: RemoteInfo): void {
    this.nattPeer = peer
    this.note(peer.port)
    if (data.length === 1 && data[0] === 0xff) return this.events.push({ type: "keepalive" })
    if (data.readUInt32BE(0) === 0) return this.receiveIke(data.subarray(4))
    this.receiveEsp(data)
  }

  private sendNatt(msg: Buffer): void {
    this.natt.send(Buffer.concat([Buffer.alloc(4), msg]), this.nattPeer.port, this.nattPeer.address)
  }

  private message(exchange: number, flags: number, msgId: number, first: number, body: Buffer): Buffer {
    return Buffer.concat([this.ckyI, this.ckyR, Buffer.from([first, 0x10, exchange, flags]), be32(msgId), be32(28 + body.length), body])
  }

  private receiveIke(msg: Buffer): void {
    must(msg.readUInt32BE(24) === msg.length && msg[17] === 0x10, "header")
    const first = msg[16]!
    const exchange = msg[18]!
    this.digest = sha(msg).toString("hex")
    if (this.seen.has(this.digest)) return
    // informational messages stand alone, and a test counts repeated answers
    if (exchange !== EXCHANGE_INFORMATIONAL) this.seen.add(this.digest)
    const encrypted = (msg[19]! & 1) === 1
    const msgId = msg.readUInt32BE(20)
    const body = msg.subarray(28)
    if (exchange === EXCHANGE_AGGRESSIVE && !encrypted) return this.onAm1(msg, first, body)
    must(encrypted, "unprotected message after phase 1")
    must(msg.subarray(0, 8).equals(this.ckyI) && msg.subarray(8, 16).equals(this.ckyR), "cookies")
    if (exchange === EXCHANGE_AGGRESSIVE) return this.onAm3(first, body)
    const { plain, list, end } = this.decrypt(msgId, first, body)
    if (exchange === EXCHANGE_INFORMATIONAL) this.ivs.delete(msgId)
    const [hash, ...rest] = list
    must(hash?.type === PAYLOAD_HASH, "no hash payload")
    const after = plain.subarray(4 + hash.body.length, end)
    if (exchange === EXCHANGE_QUICK) return this.onQuick(msgId, hash.body, rest, after)
    must(hash.body.equals(hmac(this.skeyidA, be32(msgId), after)), "message hash")
    if (exchange === EXCHANGE_TRANSACTION) return this.onTransaction(msg, msgId, rest)
    if (exchange === EXCHANGE_INFORMATIONAL) return this.onInformational(rest)
  }

  /** Act as if the message being handled never arrived. */
  private lost(kind: "am1" | "am3" | "xauth-reply"): boolean {
    if (!this.lose.delete(kind)) return false
    this.seen.delete(this.digest)
    return true
  }

  // -- phase 1 ------------------------------------------------------------------

  private onAm1(msg: Buffer, first: number, body: Buffer): void {
    const { list } = unchain(first, body)
    const get = (type: number) => list.find((p) => p.type === type)!.body
    this.ckyI = Buffer.from(msg.subarray(0, 8))
    const vids = list.filter((p) => p.type === PAYLOAD_VID).map((p) => p.body.toString("hex"))
    this.events.push({ type: "am1", vids, raw: Buffer.from(msg) })
    if (this.lost("am1")) return
    if (this.opts.refuse) {
      const notify = Buffer.concat([be32(1), Buffer.from([PROTO_ISAKMP, 0]), be16(NOTIFY_NO_PROPOSAL_CHOSEN)])
      const reply = this.message(EXCHANGE_INFORMATIONAL, 0, 0x1234, PAYLOAD_NOTIFY, chain([{ type: PAYLOAD_NOTIFY, body: notify }]))
      this.ike.send(reply, this.ikePeer.port, this.ikePeer.address)
      return
    }
    this.sai = Buffer.from(get(PAYLOAD_SA))
    this.gxi = Buffer.from(get(PAYLOAD_KE))
    this.ni = Buffer.from(get(PAYLOAD_NONCE))
    this.idii = Buffer.from(get(PAYLOAD_ID))
    must(this.idii[0] === ID_IPV4_ADDR && this.idii.subarray(4).equals(quad("127.0.0.1")), "IDii")
    must(vids.includes("4a131c81070358455c5728f20e95452f"), "no NAT-T vendor id")

    const offer = readProposal(this.sai)
    must(offer.protocol === PROTO_ISAKMP && offer.spi.length === 0, "phase 1 proposal")
    const bits = this.opts.keyBits ?? 256
    const pick = offer.transforms.find((t) =>
      num(t.attrs.get(P1_ENCRYPTION)) === ENC_AES_CBC && num(t.attrs.get(P1_KEY_LENGTH)) === bits &&
      num(t.attrs.get(P1_HASH)) === HASH_SHA2_256 && num(t.attrs.get(P1_AUTH)) === AUTH_XAUTH_PSK &&
      num(t.attrs.get(P1_GROUP)) === GROUP_ECP384)
    must(pick, "no acceptable phase 1 transform")
    let transform: Buffer = pick.raw
    if (this.opts.phase1LifeS !== undefined) {
      must(num(pick.attrs.get(P1_LIFE)) === 86_400, "offered phase 1 life")
      transform = Buffer.from(pick.raw)
      transform.writeUInt32BE(this.opts.phase1LifeS, transform.length - 4) // the life is the last attribute
    }

    const gxr = this.ecdh.getPublicKey().subarray(1)
    const gxy = this.ecdh.computeSecret(Buffer.concat([Buffer.from([4]), this.gxi]))
    const cky = Buffer.concat([this.ckyI, this.ckyR])
    this.skeyid = hmac(this.opts.psk ?? "homeoffice", this.ni, this.nr)
    this.skeyidD = hmac(this.skeyid, gxy, cky, Buffer.from([0]))
    this.skeyidA = hmac(this.skeyid, this.skeyidD, gxy, cky, Buffer.from([1]))
    this.key = hmac(this.skeyid, this.skeyidA, gxy, cky, Buffer.from([2])).subarray(0, bits / 8)

    const idir = Buffer.concat([Buffer.from([ID_IPV4_ADDR, 0, 0, 0]), quad("127.0.0.1")])
    const hashR = hmac(this.skeyid, gxr, this.gxi, this.ckyR, this.ckyI, this.sai, idir)
    this.am2 = this.message(EXCHANGE_AGGRESSIVE, 0, 0, PAYLOAD_SA, chain([
      { type: PAYLOAD_SA, body: answerSa(PROTO_ISAKMP, Buffer.alloc(0), transform) },
      { type: PAYLOAD_KE, body: gxr },
      { type: PAYLOAD_NONCE, body: this.nr },
      { type: PAYLOAD_ID, body: idir },
      { type: PAYLOAD_HASH, body: hashR },
      { type: PAYLOAD_VID, body: Buffer.from("afcad71368a1f1c96b8696fc77570100", "hex") },
      { type: PAYLOAD_NATD, body: this.natd(this.ikePeer.port) },
      { type: PAYLOAD_NATD, body: this.natd(this.ports.ike) },
    ]))
    this.sendAm2()
  }

  private natd(port: number): Buffer {
    return sha(this.ckyI, this.ckyR, quad("127.0.0.1"), be16(port))
  }

  private sendAm2(): void {
    this.ike.send(this.am2, this.ikePeer.port, this.ikePeer.address)
  }

  private onAm3(first: number, body: Buffer): void {
    // a lost third message: the gateway's retransmission timer sends the second again
    if (this.lost("am3")) return this.sendAm2()
    const gxr = this.ecdh.getPublicKey().subarray(1)
    const d = createDecipheriv(`aes-${this.key.length * 8}-cbc`, this.key, sha(this.gxi, gxr).subarray(0, 16)).setAutoPadding(false)
    const { list } = unchain(first, Buffer.concat([d.update(body), d.final()]))
    const [hash, natRemote, natLocal] = list
    must(hash?.type === PAYLOAD_HASH && natRemote?.type === PAYLOAD_NATD && natLocal?.type === PAYLOAD_NATD, "AM3 payloads")
    must(hash.body.equals(hmac(this.skeyid, this.gxi, gxr, this.ckyI, this.ckyR, this.sai, this.idii)), "HASH_I")
    must(natRemote.body.equals(this.natd(this.ports.natt)), "NAT-D of the gateway")
    must(!natLocal.body.equals(this.natd(this.nattPeer.port)), "NAT-D of the client must not match")
    this.lastBlock = Buffer.from(body.subarray(body.length - 16))
    this.events.push({ type: "am3" })
    this.askLogin([XAUTH_TYPE, XAUTH_USER_NAME, XAUTH_USER_PASSWORD])
  }

  // -- protected exchanges -------------------------------------------------------

  private iv(msgId: number): Buffer {
    return this.ivs.get(msgId) ?? sha(this.lastBlock, be32(msgId)).subarray(0, 16)
  }

  private decrypt(msgId: number, first: number, body: Buffer) {
    const d = createDecipheriv(`aes-${this.key.length * 8}-cbc`, this.key, this.iv(msgId)).setAutoPadding(false)
    const plain = Buffer.concat([d.update(body), d.final()])
    this.ivs.set(msgId, Buffer.from(body.subarray(body.length - 16)))
    return { plain, ...unchain(first, plain) }
  }

  private protect(exchange: number, msgId: number, payloads: Payload[], hash?: Buffer): Buffer {
    const digest = hash ?? hmac(this.skeyidA, be32(msgId), chain(payloads))
    let plain = chain([{ type: PAYLOAD_HASH, body: digest }, ...payloads])
    plain = Buffer.concat([plain, Buffer.alloc((16 - (plain.length % 16)) % 16)])
    const c = createCipheriv(`aes-${this.key.length * 8}-cbc`, this.key, this.iv(msgId)).setAutoPadding(false)
    const cipher = Buffer.concat([c.update(plain), c.final()])
    this.ivs.set(msgId, cipher.subarray(cipher.length - 16))
    return this.message(exchange, 1, msgId, PAYLOAD_HASH, cipher)
  }

  private newId(): number {
    return randomBytes(4).readUInt32BE(0) || 1
  }

  private cfg(msgId: number, type: number, id: number, attrs: Buffer[]): Buffer {
    const body = Buffer.concat([Buffer.from([type, 0]), be16(id), ...attrs])
    return this.protect(EXCHANGE_TRANSACTION, msgId, [{ type: PAYLOAD_ATTR, body }])
  }

  private askLogin(types: number[]): void {
    const attrs = types.map((t) => (t === XAUTH_TYPE ? basic(t, 0) : variable(t, Buffer.alloc(0))))
    this.xauthRequest = this.cfg(this.newId(), CFG_REQUEST, 7, attrs)
    this.sendNatt(this.xauthRequest)
  }

  private onTransaction(msg: Buffer, msgId: number, payloads: Payload[]): void {
    const body = payloads.find((p) => p.type === PAYLOAD_ATTR)!.body
    const type = body[0]!
    const id = body.readUInt16BE(2)
    const attrs = attributes(body.subarray(4))
    if (type === CFG_REPLY) {
      this.events.push({ type: "xauth-reply", raw: Buffer.from(msg) })
      // lost on the way: retransmit the very same request
      if (this.lost("xauth-reply")) {
        this.ivs.set(msgId, this.xauthRequest.subarray(this.xauthRequest.length - 16))
        return this.sendNatt(this.xauthRequest)
      }
      must(id === 7 && num(attrs.get(XAUTH_TYPE)) === 0, "XAuth reply")
      if (this.opts.askPasscode && !this.askedPasscode) {
        this.askedPasscode = true
        return this.askLogin([XAUTH_PASSCODE])
      }
      const ok = attrs.get(XAUTH_USER_NAME)?.toString() === (this.opts.user ?? "xx0000@uni-freiburg.de") &&
        attrs.get(XAUTH_USER_PASSWORD)?.toString() === (this.opts.pass ?? "correct horse")
      this.sendNatt(this.cfg(this.newId(), CFG_SET, 8, [basic(XAUTH_STATUS, ok ? 1 : 0)]))
      return
    }
    if (type === CFG_ACK) {
      must(id === 8, "XAuth ACK identifier")
      this.events.push({ type: "xauth-ack" })
      return
    }
    must(type === CFG_REQUEST, "transaction type")
    must([CFG_IP4_ADDRESS, CFG_IP4_NETMASK, CFG_IP4_DNS].every((t) => attrs.get(t)?.length === 0), "mode config request")
    this.events.push({ type: "modecfg" })
    const dns = this.opts.dns ?? ["10.1.0.53", "10.1.0.54"]
    this.sendNatt(this.cfg(msgId, CFG_REPLY, id, [
      variable(CFG_IP4_ADDRESS, quad(this.opts.innerIp ?? "10.212.134.7")),
      variable(CFG_IP4_NETMASK, quad("255.255.255.255")),
      ...dns.map((ip) => variable(CFG_IP4_DNS, quad(ip))),
    ]))
  }

  // -- quick mode -----------------------------------------------------------------

  private onQuick(msgId: number, hash: Buffer, payloads: Payload[], after: Buffer): void {
    const pending = this.quicks.get(msgId)
    if (pending) {
      must(hash.equals(hmac(this.skeyidA, Buffer.from([0]), be32(msgId), pending.ni, pending.nr)), "HASH(3)")
      this.quicks.delete(msgId)
      this.events.push({ type: "quick-done", nth: pending.nth })
      return
    }
    must(hash.equals(hmac(this.skeyidA, be32(msgId), after)), "HASH(1)")
    const get = (type: number) => payloads.find((p) => p.type === type)!.body
    const ni = Buffer.from(get(PAYLOAD_NONCE))
    const ids = payloads.filter((p) => p.type === PAYLOAD_ID).map((p) => p.body)
    must(ids[0]![0] === ID_IPV4_ADDR && ids[1]![0] === ID_IPV4_SUBNET && ids[1]!.subarray(4).equals(Buffer.alloc(8)), "IDci/IDcr")

    const offer = readProposal(get(PAYLOAD_SA))
    must(offer.protocol === PROTO_ESP && offer.spi.length === 4, "ESP proposal")
    const bits = this.opts.keyBits ?? 256
    const pick = offer.transforms.find((t) =>
      t.id === 12 && num(t.attrs.get(P2_KEY_LENGTH)) === bits && num(t.attrs.get(P2_GROUP)) === GROUP_ECP384 &&
      num(t.attrs.get(P2_ENCAPSULATION)) === ENCAP_UDP_TUNNEL && num(t.attrs.get(P2_AUTH)) === AUTH_HMAC_SHA2_256)
    must(pick, "no acceptable ESP transform")

    const nth = ++this.quickCount
    const nr = randomBytes(32)
    const ecdh = createECDH("secp384r1")
    ecdh.generateKeys()
    const gqm = ecdh.computeSecret(Buffer.concat([Buffer.from([4]), get(PAYLOAD_KE)]))
    const spiIn = 0x1000 + nth // the gateway's inbound SPI
    const spiOut = offer.spi.readUInt32BE(0)
    const keymat = (spi: number) => {
      const seed = [gqm, Buffer.from([PROTO_ESP]), be32(spi), ni, nr]
      const k1 = hmac(this.skeyidD, ...seed)
      const k2 = hmac(this.skeyidD, k1, ...seed)
      const all = Buffer.concat([k1, k2])
      return { enc: all.subarray(0, bits / 8), auth: all.subarray(bits / 8, bits / 8 + 32) }
    }
    const inbound = keymat(spiIn)
    const outbound = keymat(spiOut)
    this.sas.push({ spiIn, spiOut, inEnc: inbound.enc, inAuth: inbound.auth, outEnc: outbound.enc, outAuth: outbound.auth, seqOut: 0, seqIn: 0 })
    this.quicks.set(msgId, { nth, ni, nr, sa: this.sas.at(-1)! })
    this.events.push({ type: "quick", nth, idci: [...ids[0]!.subarray(4)].join(".") })

    const reply: Payload[] = [
      { type: PAYLOAD_SA, body: answerSa(PROTO_ESP, be32(spiIn), pick.raw) },
      { type: PAYLOAD_NONCE, body: nr },
      { type: PAYLOAD_KE, body: ecdh.getPublicKey().subarray(1) },
      ...ids.map((body) => ({ type: PAYLOAD_ID, body })),
    ]
    const life = this.opts.quickLifeS?.[nth - 1]
    if (life !== undefined) {
      reply.push({
        type: PAYLOAD_NOTIFY,
        body: Buffer.concat([be32(1), Buffer.from([PROTO_ESP, 4]), be16(NOTIFY_RESPONDER_LIFETIME), be32(spiIn),
          basic(1, 1), variable(2, be32(life))]),
      })
    }
    this.sendNatt(this.protect(EXCHANGE_QUICK, msgId, reply, hmac(this.skeyidA, be32(msgId), ni, chain(reply))))
  }

  // -- informational ----------------------------------------------------------------

  private onInformational(payloads: Payload[]): void {
    for (const { type, body } of payloads) {
      if (type === PAYLOAD_DELETE) {
        const size = body[5]!
        const spis = Array.from({ length: body.readUInt16BE(6) }, (_, i) => body.subarray(8 + i * size, 8 + (i + 1) * size).toString("hex"))
        this.events.push({ type: "delete", protocol: body[4]!, spis })
      } else if (type === PAYLOAD_NOTIFY) {
        const kind = body.readUInt16BE(6)
        must(body.subarray(8, 24).equals(Buffer.concat([this.ckyI, this.ckyR])), "DPD SPI")
        const sequence = body.readUInt32BE(8 + body[5]!)
        if (kind === NOTIFY_R_U_THERE_ACK) this.events.push({ type: "dpd-ack", sequence })
        if (kind !== NOTIFY_R_U_THERE) continue
        this.events.push({ type: "dpd", sequence })
        if (!this.ignoreDpd) this.sendDpd(sequence, NOTIFY_R_U_THERE_ACK)
      }
    }
  }

  private inform(type: number, body: Buffer): Buffer {
    const msgId = this.newId()
    return this.protect(EXCHANGE_INFORMATIONAL, msgId, [{ type, body }])
  }

  /** Returns the datagram so that a test can send it again. */
  sendDpd(sequence: number, kind = NOTIFY_R_U_THERE): Buffer {
    const body = Buffer.concat([be32(1), Buffer.from([PROTO_ISAKMP, 16]), be16(kind), this.ckyI, this.ckyR, be32(sequence)])
    const msg = this.inform(PAYLOAD_NOTIFY, body)
    this.sendNatt(msg)
    return msg
  }

  resend(msg: Buffer): void {
    this.sendNatt(msg)
  }

  /** Delete the ISAKMP SA, or ESP SAs by the gateway's inbound SPI. */
  sendDelete(protocol: number, spi?: number): void {
    const value = protocol === PROTO_ISAKMP ? Buffer.concat([this.ckyI, this.ckyR]) : be32(spi ?? this.sas.at(-1)!.spiIn)
    this.sendNatt(this.inform(PAYLOAD_DELETE, Buffer.concat([be32(1), Buffer.from([protocol, value.length]), be16(1), value])))
  }

  // -- ESP --------------------------------------------------------------------------

  /** An ESP packet of the gateway on SA number `sa` (default: the newest). */
  buildEsp(data: Buffer, o: { sa?: number; nextHeader?: number } = {}): Buffer {
    const sa = this.sas[o.sa ?? this.sas.length - 1]!
    const iv = randomBytes(16)
    const pad = (16 - ((data.length + 2) % 16)) % 16
    const trailer = Buffer.from([...Array.from({ length: pad }, (_, i) => i + 1), pad, o.nextHeader ?? 4])
    const c = createCipheriv(`aes-${sa.outEnc.length * 8}-cbc`, sa.outEnc, iv).setAutoPadding(false)
    const packet = Buffer.concat([be32(sa.spiOut), be32(++sa.seqOut), iv, c.update(Buffer.concat([data, trailer])), c.final()])
    return Buffer.concat([packet, hmac(sa.outAuth, packet).subarray(0, 16)])
  }

  sendRaw(packet: Buffer): void {
    this.natt.send(packet, this.nattPeer.port, this.nattPeer.address)
  }

  sendIp(data: Buffer, sa?: number): void {
    this.sendRaw(this.buildEsp(data, { sa }))
  }

  private receiveEsp(packet: Buffer): void {
    const index = this.sas.findIndex((s) => s.spiIn === packet.readUInt32BE(0))
    const sa = this.sas[index]
    if (!sa) return this.events.push({ type: "esp-rejected", why: "unknown SPI" })
    const signed = packet.subarray(0, packet.length - 16)
    if (!hmac(sa.inAuth, signed).subarray(0, 16).equals(packet.subarray(packet.length - 16))) {
      return this.events.push({ type: "esp-rejected", why: "bad ICV" })
    }
    const sequence = packet.readUInt32BE(4)
    if (sequence <= sa.seqIn) return this.events.push({ type: "esp-rejected", why: "sequence did not increase" })
    sa.seqIn = sequence
    const d = createDecipheriv(`aes-${sa.inEnc.length * 8}-cbc`, sa.inEnc, packet.subarray(8, 24)).setAutoPadding(false)
    const plain = Buffer.concat([d.update(signed.subarray(24)), d.final()])
    const pad = plain[plain.length - 2]!
    if (plain[plain.length - 1] !== 4) return this.events.push({ type: "esp-rejected", why: "next header" })
    this.events.push({ type: "ip", data: plain.subarray(0, plain.length - 2 - pad), sa: index })
  }
}
