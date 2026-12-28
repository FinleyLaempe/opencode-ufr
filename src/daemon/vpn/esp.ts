/**
 * ESP in tunnel mode (RFC 4303) with AES-CBC (RFC 3602) and HMAC-SHA-256-128
 * (RFC 4868). One EspSa is one direction; the UDP layer around it (RFC 3948) is
 * the socket's business. No extended sequence numbers.
 */
import { randomBytes } from "node:crypto"
import { cbcDecrypt, cbcEncrypt, equal, prf, u32 } from "./ike"

const NEXT_IPV4 = 4
const ICV_LEN = 16
const WINDOW = 64n

export class EspSa {
  private seq = 0 // last sequence number sent
  private top = 0 // highest sequence number accepted
  private seen = 0n // bit n set: top - n was accepted

  constructor(readonly spi: number, private readonly encKey: Buffer, private readonly authKey: Buffer) {}

  /** `iv` is only passed by known-answer tests. */
  seal(ip: Uint8Array, iv: Buffer = randomBytes(16)): Buffer {
    const padLen = (16 - ((ip.length + 2) % 16)) % 16
    const trailer = Buffer.from([...Array.from({ length: padLen }, (_, i) => i + 1), padLen, NEXT_IPV4])
    const head = Buffer.concat([u32(this.spi), u32(++this.seq), iv])
    const body = Buffer.concat([head, cbcEncrypt(this.encKey, iv, Buffer.concat([ip, trailer]))])
    return Buffer.concat([body, this.icv(body)])
  }

  /** The inner IPv4 datagram, or null for anything that is rejected. */
  open(pkt: Buffer): Buffer | null {
    const cipherLen = pkt.length - 24 - ICV_LEN
    if (cipherLen < 16 || cipherLen % 16 !== 0 || pkt.readUInt32BE(0) !== this.spi) return null
    // integrity first: nothing unauthenticated may move the replay window or reach the cipher
    const body = pkt.subarray(0, pkt.length - ICV_LEN)
    if (!equal(this.icv(body), pkt.subarray(pkt.length - ICV_LEN))) return null
    if (!this.accept(pkt.readUInt32BE(4))) return null
    const plain = cbcDecrypt(this.encKey, pkt.subarray(8, 24), body.subarray(24))
    const padLen = plain[plain.length - 2]!
    if (plain[plain.length - 1] !== NEXT_IPV4 || padLen > plain.length - 2) return null
    const end = plain.length - 2 - padLen
    for (let i = 0; i < padLen; i++) if (plain[end + i] !== i + 1) return null
    return plain.subarray(0, end)
  }

  private icv(data: Buffer): Buffer {
    return prf(this.authKey, data).subarray(0, ICV_LEN)
  }

  /** Anti-replay window (RFC 4303 section 3.4.3). */
  private accept(seq: number): boolean {
    if (seq === 0) return false
    if (seq > this.top) {
      const shift = BigInt(seq - this.top)
      this.seen = shift >= WINDOW ? 1n : ((this.seen << shift) | 1n) & ((1n << WINDOW) - 1n)
      this.top = seq
      return true
    }
    const age = BigInt(this.top - seq)
    if (age >= WINDOW || this.seen & (1n << age)) return false
    this.seen |= 1n << age
    return true
  }
}
