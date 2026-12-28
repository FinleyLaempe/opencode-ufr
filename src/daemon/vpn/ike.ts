/**
 * IKEv1 wire codec and key derivation (RFC 2407/2408/2409) for the one profile the
 * uni gateway speaks: aggressive mode with pre-shared key and XAuth, AES-CBC,
 * SHA2-256, DH group 20. Pure: no sockets, no timers. See docs/ipsec-protocol.md.
 */
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, timingSafeEqual } from "node:crypto"

export class IkeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IkeError"
  }
}

export const EXCHANGE_AGGRESSIVE = 4
export const EXCHANGE_INFORMATIONAL = 5
export const EXCHANGE_TRANSACTION = 6
export const EXCHANGE_QUICK = 32
export const FLAG_ENCRYPTED = 1

export const PAYLOAD_SA = 1
export const PAYLOAD_PROPOSAL = 2
export const PAYLOAD_TRANSFORM = 3
export const PAYLOAD_KE = 4
export const PAYLOAD_ID = 5
export const PAYLOAD_HASH = 8
export const PAYLOAD_NONCE = 10
export const PAYLOAD_NOTIFY = 11
export const PAYLOAD_DELETE = 12
export const PAYLOAD_VID = 13
export const PAYLOAD_ATTR = 14
export const PAYLOAD_NATD = 20

export const PROTO_ISAKMP = 1
export const PROTO_ESP = 3
export const ID_IPV4_ADDR = 1
export const ID_IPV4_SUBNET = 4

// phase 1 attributes (RFC 2409 appendix A)
export const P1_ENCRYPTION = 1
export const P1_HASH = 2
export const P1_AUTH = 3
export const P1_GROUP = 4
export const P1_LIFE_TYPE = 11
export const P1_LIFE = 12
export const P1_KEY_LENGTH = 14
export const ENC_AES_CBC = 7
export const HASH_SHA2_256 = 4
export const AUTH_XAUTH_PSK = 65001
export const GROUP_ECP384 = 20
export const TRANSFORM_KEY_IKE = 1

// phase 2 attributes (RFC 2407 section 4.5)
export const P2_LIFE_TYPE = 1
export const P2_LIFE = 2
export const P2_GROUP = 3
export const P2_ENCAPSULATION = 4
export const P2_AUTH = 5
export const P2_KEY_LENGTH = 6
export const TRANSFORM_ESP_AES = 12
export const ENCAP_UDP_TUNNEL = 3
export const AUTH_HMAC_SHA2_256 = 5
export const LIFE_SECONDS = 1

export const CFG_REQUEST = 1
export const CFG_REPLY = 2
export const CFG_SET = 3
export const CFG_ACK = 4
export const CFG_IP4_ADDRESS = 1
export const CFG_IP4_NETMASK = 2
export const CFG_IP4_DNS = 3
export const XAUTH_TYPE = 16520
export const XAUTH_USER_NAME = 16521
export const XAUTH_USER_PASSWORD = 16522
export const XAUTH_PASSCODE = 16523
export const XAUTH_MESSAGE = 16524
export const XAUTH_STATUS = 16527

export const NOTIFY_NO_PROPOSAL_CHOSEN = 14
export const NOTIFY_STATUS_MIN = 16384 // everything below is an error
export const NOTIFY_RESPONDER_LIFETIME = 24576
export const NOTIFY_R_U_THERE = 36136
export const NOTIFY_R_U_THERE_ACK = 36137

export const PHASE1_LIFE_S = 86_400
export const PHASE2_LIFE_S = 43_200

/** RFC 3947 NAT-T, RFC 3706 DPD, XAuth, Cisco Unity (FortiGate answers mode config for it). */
export const VENDOR_IDS = [
  "4a131c81070358455c5728f20e95452f",
  "afcad71368a1f1c96b8696fc77570100",
  "09002689dfd6b712",
  "12f5f28c457168a9702d9fe274cc0100",
].map((hex) => Buffer.from(hex, "hex"))

const NOTIFY_NAMES: Record<number, string> = {
  1: "INVALID-PAYLOAD-TYPE",
  8: "INVALID-FLAGS",
  14: "NO-PROPOSAL-CHOSEN",
  15: "BAD-PROPOSAL-SYNTAX",
  16: "PAYLOAD-MALFORMED",
  17: "INVALID-KEY-INFORMATION",
  18: "INVALID-ID-INFORMATION",
  23: "INVALID-HASH-INFORMATION",
  24: "AUTHENTICATION-FAILED",
}
export const notifyName = (type: number): string => NOTIFY_NAMES[type] ?? `notify ${type}`

// -- bytes ------------------------------------------------------------------

export function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}

export function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

export const ipv4Bytes = (ip: string): Buffer => Buffer.from(ip.split(".").map(Number))

// -- payload chain ------------------------------------------------------------

export type Payload = { type: number; body: Buffer }

export function encodePayloads(payloads: Payload[]): Buffer {
  return Buffer.concat(payloads.flatMap((p, i) => [
    Buffer.from([payloads[i + 1]?.type ?? 0, 0]),
    u16(p.body.length + 4),
    p.body,
  ]))
}

/** `length` is what the chain occupies; the rest of an encrypted message is padding. */
export function decodePayloads(first: number, data: Buffer): { payloads: Payload[]; length: number } {
  const payloads: Payload[] = []
  let type = first
  let off = 0
  while (type !== 0) {
    if (off + 4 > data.length) throw new IkeError("truncated payload header")
    const next = data[off]!
    const len = data.readUInt16BE(off + 2)
    if (data[off + 1] !== 0 || len < 4 || off + len > data.length) throw new IkeError("bad payload header")
    payloads.push({ type, body: data.subarray(off + 4, off + len) })
    type = next
    off += len
  }
  return { payloads, length: off }
}

export function payload(payloads: Payload[], type: number): Buffer {
  const found = payloads.find((p) => p.type === type)
  if (!found) throw new IkeError(`payload ${type} is missing`)
  return found.body
}

// -- message ------------------------------------------------------------------

export type Header = { ckyI: Buffer; ckyR: Buffer; exchange: number; flags: number; msgId: number }

export function encodeMessage(h: Header, first: number, body: Buffer): Buffer {
  return Buffer.concat([
    h.ckyI,
    h.ckyR,
    Buffer.from([first, 0x10, h.exchange, h.flags]),
    u32(h.msgId),
    u32(28 + body.length),
    body,
  ])
}

export function decodeMessage(msg: Buffer): Header & { first: number; body: Buffer } {
  if (msg.length < 28) throw new IkeError("short ISAKMP message")
  if (msg[17] !== 0x10) throw new IkeError("not ISAKMP version 1.0")
  if (msg.readUInt32BE(24) !== msg.length) throw new IkeError("ISAKMP length does not match the datagram")
  return {
    ckyI: msg.subarray(0, 8),
    ckyR: msg.subarray(8, 16),
    first: msg[16]!,
    exchange: msg[18]!,
    flags: msg[19]!,
    msgId: msg.readUInt32BE(20),
    body: msg.subarray(28),
  }
}

// -- attributes ---------------------------------------------------------------

/** A number is sent as a basic (TV) attribute, bytes as a variable (TLV) one. */
export type Attr = { type: number; value: number | Buffer }

export function encodeAttrs(attrs: Attr[]): Buffer {
  return Buffer.concat(attrs.flatMap(({ type, value }) =>
    typeof value === "number"
      ? [u16(0x8000 | type), u16(value)]
      : [u16(type), u16(value.length), value],
  ))
}

export function decodeAttrs(data: Buffer): Attr[] {
  const attrs: Attr[] = []
  let off = 0
  while (off < data.length) {
    if (off + 4 > data.length) throw new IkeError("truncated attribute")
    const head = data.readUInt16BE(off)
    const word = data.readUInt16BE(off + 2)
    off += 4
    if (head & 0x8000) {
      attrs.push({ type: head & 0x7fff, value: word })
      continue
    }
    if (off + word > data.length) throw new IkeError("truncated attribute value")
    attrs.push({ type: head, value: data.subarray(off, off + word) })
    off += word
  }
  return attrs
}

/** Peers may send a number either way (RFC 2409 appendix A). */
export function attrNumber(attr: Attr | undefined): number | undefined {
  if (!attr) return undefined
  if (typeof attr.value === "number") return attr.value
  if (attr.value.length < 1 || attr.value.length > 6) throw new IkeError("attribute is not a number")
  return attr.value.readUIntBE(0, attr.value.length)
}

const find = (attrs: Attr[], type: number) => attrs.find((a) => a.type === type)

/** Life type and duration come in pairs; only the one in seconds matters here. */
function lifeSeconds(attrs: Attr[], typeAttr: number, lifeAttr: number): number | undefined {
  let unit = LIFE_SECONDS
  for (const a of attrs) {
    if (a.type === typeAttr) unit = attrNumber(a)!
    else if (a.type === lifeAttr && unit === LIFE_SECONDS) return attrNumber(a)
  }
  return undefined
}

// -- SA payload ---------------------------------------------------------------

export type Transform = { num: number; id: number; attrs: Attr[] }
export type Proposal = { num: number; protocol: number; spi: Buffer; transforms: Transform[] }

export function encodeSa(proposal: Proposal): Buffer {
  const transforms = encodePayloads(proposal.transforms.map((t) => ({
    type: PAYLOAD_TRANSFORM,
    body: Buffer.concat([Buffer.from([t.num, t.id, 0, 0]), encodeAttrs(t.attrs)]),
  })))
  const body = Buffer.concat([
    Buffer.from([proposal.num, proposal.protocol, proposal.spi.length, proposal.transforms.length]),
    proposal.spi,
    transforms,
  ])
  // DOI 1 (IPsec), situation 1 (identity only)
  return Buffer.concat([u32(1), u32(1), encodePayloads([{ type: PAYLOAD_PROPOSAL, body }])])
}

export function decodeSa(sa: Buffer): Proposal[] {
  if (sa.length < 8 || sa.readUInt32BE(0) !== 1 || sa.readUInt32BE(4) !== 1) throw new IkeError("unknown SA domain")
  return decodePayloads(PAYLOAD_PROPOSAL, sa.subarray(8)).payloads.map(({ type, body }) => {
    if (type !== PAYLOAD_PROPOSAL || body.length < 4) throw new IkeError("bad proposal")
    const spiSize = body[2]!
    if (4 + spiSize > body.length) throw new IkeError("bad proposal SPI")
    const transforms = decodePayloads(PAYLOAD_TRANSFORM, body.subarray(4 + spiSize)).payloads.map((t) => {
      if (t.type !== PAYLOAD_TRANSFORM || t.body.length < 4) throw new IkeError("bad transform")
      return { num: t.body[0]!, id: t.body[1]!, attrs: decodeAttrs(t.body.subarray(4)) }
    })
    if (transforms.length !== body[3]) throw new IkeError("transform count does not match")
    return { num: body[0]!, protocol: body[1]!, spi: body.subarray(4, 4 + spiSize), transforms }
  })
}

const KEY_BITS = [256, 128]

export function phase1Offer(): Buffer {
  return encodeSa({
    num: 1,
    protocol: PROTO_ISAKMP,
    spi: Buffer.alloc(0),
    transforms: KEY_BITS.map((bits, i) => ({
      num: i + 1,
      id: TRANSFORM_KEY_IKE,
      attrs: [
        { type: P1_ENCRYPTION, value: ENC_AES_CBC },
        { type: P1_KEY_LENGTH, value: bits },
        { type: P1_HASH, value: HASH_SHA2_256 },
        { type: P1_AUTH, value: AUTH_XAUTH_PSK },
        { type: P1_GROUP, value: GROUP_ECP384 },
        { type: P1_LIFE_TYPE, value: LIFE_SECONDS },
        { type: P1_LIFE, value: u32(PHASE1_LIFE_S) },
      ],
    })),
  })
}

export function phase2Offer(spi: number): Buffer {
  return encodeSa({
    num: 1,
    protocol: PROTO_ESP,
    spi: u32(spi),
    transforms: KEY_BITS.map((bits, i) => ({
      num: i + 1,
      id: TRANSFORM_ESP_AES,
      attrs: [
        { type: P2_LIFE_TYPE, value: LIFE_SECONDS },
        { type: P2_LIFE, value: u32(PHASE2_LIFE_S) },
        { type: P2_GROUP, value: GROUP_ECP384 },
        { type: P2_ENCAPSULATION, value: ENCAP_UDP_TUNNEL },
        { type: P2_AUTH, value: AUTH_HMAC_SHA2_256 },
        { type: P2_KEY_LENGTH, value: bits },
      ],
    })),
  })
}

/** The single transform of the responder's answer, checked against what we offered. */
function chosen(sa: Buffer, protocol: number, id: number, keyAttr: number, required: [number, number][]) {
  const proposals = decodeSa(sa)
  const [proposal] = proposals
  const [transform] = proposal?.transforms ?? []
  if (proposals.length !== 1 || proposal!.protocol !== protocol || proposal!.transforms.length !== 1 || transform!.id !== id) {
    throw new IkeError("the chosen proposal was not offered")
  }
  const bits = attrNumber(find(transform!.attrs, keyAttr))
  if (!KEY_BITS.includes(bits!) || required.some(([type, value]) => attrNumber(find(transform!.attrs, type)) !== value)) {
    throw new IkeError("the chosen transform was not offered")
  }
  return { keyLen: bits! / 8, spi: proposal!.spi, attrs: transform!.attrs }
}

export function chosenPhase1(sa: Buffer): { keyLen: number; lifeS: number } {
  const c = chosen(sa, PROTO_ISAKMP, TRANSFORM_KEY_IKE, P1_KEY_LENGTH, [
    [P1_ENCRYPTION, ENC_AES_CBC],
    [P1_HASH, HASH_SHA2_256],
    [P1_AUTH, AUTH_XAUTH_PSK],
    [P1_GROUP, GROUP_ECP384],
  ])
  return { keyLen: c.keyLen, lifeS: Math.min(lifeSeconds(c.attrs, P1_LIFE_TYPE, P1_LIFE) ?? PHASE1_LIFE_S, PHASE1_LIFE_S) }
}

export function chosenPhase2(sa: Buffer): { keyLen: number; spi: number; lifeS: number } {
  const c = chosen(sa, PROTO_ESP, TRANSFORM_ESP_AES, P2_KEY_LENGTH, [
    [P2_GROUP, GROUP_ECP384],
    [P2_ENCAPSULATION, ENCAP_UDP_TUNNEL],
    [P2_AUTH, AUTH_HMAC_SHA2_256],
  ])
  if (c.spi.length !== 4) throw new IkeError("ESP SPI is not 4 bytes")
  return {
    keyLen: c.keyLen,
    spi: c.spi.readUInt32BE(0),
    lifeS: Math.min(lifeSeconds(c.attrs, P2_LIFE_TYPE, P2_LIFE) ?? PHASE2_LIFE_S, PHASE2_LIFE_S),
  }
}

/** Lifetime in seconds from a RESPONDER-LIFETIME notification (RFC 2407 section 4.6.3.1). */
export const responderLifetime = (data: Buffer): number | undefined =>
  lifeSeconds(decodeAttrs(data), P2_LIFE_TYPE, P2_LIFE)

// -- notify, delete, mode config ----------------------------------------------

export type Notify = { protocol: number; spi: Buffer; type: number; data: Buffer }

export function encodeNotify(n: Notify): Buffer {
  return Buffer.concat([u32(1), Buffer.from([n.protocol, n.spi.length]), u16(n.type), n.spi, n.data])
}

export function decodeNotify(body: Buffer): Notify {
  if (body.length < 8 || 8 + body[5]! > body.length) throw new IkeError("bad notification")
  const end = 8 + body[5]!
  return { protocol: body[4]!, type: body.readUInt16BE(6), spi: body.subarray(8, end), data: body.subarray(end) }
}

export function encodeDelete(protocol: number, spis: Buffer[]): Buffer {
  return Buffer.concat([u32(1), Buffer.from([protocol, spis[0]!.length]), u16(spis.length), ...spis])
}

export function decodeDelete(body: Buffer): { protocol: number; spis: Buffer[] } {
  if (body.length < 8) throw new IkeError("bad delete payload")
  const size = body[5]!
  const count = body.readUInt16BE(6)
  if (size === 0 || 8 + size * count > body.length) throw new IkeError("bad delete payload")
  return { protocol: body[4]!, spis: Array.from({ length: count }, (_, i) => body.subarray(8 + i * size, 8 + (i + 1) * size)) }
}

export type Cfg = { type: number; id: number; attrs: Attr[] }

export function encodeCfg(cfg: Cfg): Buffer {
  return Buffer.concat([Buffer.from([cfg.type, 0]), u16(cfg.id), encodeAttrs(cfg.attrs)])
}

export function decodeCfg(body: Buffer): Cfg {
  if (body.length < 4) throw new IkeError("bad attribute payload")
  return { type: body[0]!, id: body.readUInt16BE(2), attrs: decodeAttrs(body.subarray(4)) }
}

// -- crypto -------------------------------------------------------------------

export function sha256(...data: Uint8Array[]): Buffer {
  const h = createHash("sha256")
  for (const d of data) h.update(d)
  return h.digest()
}

export function prf(key: Uint8Array | string, ...data: Uint8Array[]): Buffer {
  const h = createHmac("sha256", key)
  for (const d of data) h.update(d)
  return h.digest()
}

export const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && timingSafeEqual(a, b)

/** DH group 20 (RFC 5903): KE is X | Y, the shared secret is X alone. */
export function createDh(privateKey?: Buffer): { ke: Buffer; secret(peerKe: Buffer): Buffer } {
  const ecdh = createECDH("secp384r1")
  if (privateKey) ecdh.setPrivateKey(privateKey)
  else ecdh.generateKeys()
  return {
    ke: ecdh.getPublicKey().subarray(1),
    secret(peerKe) {
      if (peerKe.length !== 96) throw new IkeError("key exchange value has the wrong size")
      try {
        return ecdh.computeSecret(Buffer.concat([Buffer.from([4]), peerKe]))
      } catch {
        throw new IkeError("key exchange value is not on the curve")
      }
    },
  }
}

export type Phase1Keys = { skeyid: Buffer; d: Buffer; a: Buffer; e: Buffer }

/** RFC 2409 section 5: SKEYID for pre-shared keys and the three keys derived from it. */
export function phase1Keys(psk: string | Uint8Array, ni: Buffer, nr: Buffer, gxy: Buffer, ckyI: Buffer, ckyR: Buffer): Phase1Keys {
  const skeyid = prf(psk, ni, nr)
  const d = prf(skeyid, gxy, ckyI, ckyR, Buffer.from([0]))
  const a = prf(skeyid, d, gxy, ckyI, ckyR, Buffer.from([1]))
  const e = prf(skeyid, a, gxy, ckyI, ckyR, Buffer.from([2]))
  return { skeyid, d, a, e }
}

/** HASH_I with (gxi, gxr, ckyI, ckyR, SAi, IDii); HASH_R with the pairs swapped and IDir. */
export function authHash(skeyid: Buffer, ownKe: Buffer, peerKe: Buffer, ownCky: Buffer, peerCky: Buffer, sai: Buffer, id: Buffer): Buffer {
  return prf(skeyid, ownKe, peerKe, ownCky, peerCky, sai, id)
}

/** Quick mode keying material with PFS; `spi` is the one the receiver of that direction chose. */
export function keymat(skeyidD: Buffer, gqm: Buffer, spi: number, ni: Buffer, nr: Buffer, length: number): Buffer {
  const blocks: Buffer[] = []
  let last: Buffer = Buffer.alloc(0)
  for (let have = 0; have < length; have += last.length) {
    last = prf(skeyidD, last, gqm, Buffer.from([PROTO_ESP]), u32(spi), ni, nr)
    blocks.push(last)
  }
  return Buffer.concat(blocks).subarray(0, length)
}

export function cbcEncrypt(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const c = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv)
  c.setAutoPadding(false)
  return Buffer.concat([c.update(data), c.final()])
}

export function cbcDecrypt(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  if (data.length === 0 || data.length % 16 !== 0) throw new IkeError("ciphertext is not a multiple of the block size")
  const c = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv)
  c.setAutoPadding(false)
  return Buffer.concat([c.update(data), c.final()])
}

/** IVs (RFC 2409 appendix B): hash of both KE values for phase 1, of the last phase 1 block and the msgId later. */
export const deriveIv = (a: Buffer, b: Buffer): Buffer => sha256(a, b).subarray(0, 16)

/** NAT detection hash (RFC 3947 section 3.2). */
export const natD = (ckyI: Buffer, ckyR: Buffer, ip: string, port: number): Buffer =>
  sha256(ckyI, ckyR, ipv4Bytes(ip), u16(port))
