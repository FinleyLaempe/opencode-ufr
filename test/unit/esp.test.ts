import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { EspSa } from "../../src/daemon/vpn/esp"

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "hex")
const AUTH = Buffer.alloc(32, 0x5a)
/** RFC 3602 has no integrity algorithm: append ours to its packets. */
const withIcv = (body: Buffer) => Buffer.concat([body, createHmac("sha256", AUTH).update(body).digest().subarray(0, 16)])

const PING_FF = "ffffffff ".repeat(8)
/** RFC 3602 section 4, tunnel mode cases 7 and 8. */
const VECTORS = [
  {
    name: "case 7",
    seq: 2,
    iv: "f4e76524 4f6407ad f13dc138 0f673f37",
    ip: `45000054 09040000 4001f988 c0a87b03 c0a87bc8 08009f76 a90a0100 b49c083d 02a20400 08090a0b 0c0d0e0f 10111213
         14151617 18191a1b 1c1d1e1f 20212223 24252627 28292a2b 2c2d2e2f 30313233 34353637`,
    cipher: `773b5241 a4c44922 5e4f3ce5 ed611b0c 237ca96c f74a9301 3c1b0ea1 a0cf70f8 e4ecaec7 8ac53aad 7a0f022b 859243c6
             47752e94 a859352b 8a4d4d2d ecd136e5 c177f132 ad3fbfb2 201ac990 4c74ee0a 109e0ca1 e4dfe9d5 a100b842 f1c22f0d`,
  },
  {
    name: "case 8",
    seq: 5,
    iv: "85d47224 b5f3dd5d 2101d4ea 8dffab22",
    ip: `45000044 090c0000 4001f990 c0a87b03 c0a87bc8 0800d63c aa0a0200 c69c083d a3de0300 ${PING_FF}`,
    cipher: `15b92683 819596a8 047232cc 00f7048f e45318e1 1f8a0f62 ede3c3fc 61203bb5 0f980a08 c9843fd3 a1b06d5c 07ff9639
             b7eb7dfb 3512e5de 435e7207 ed971ef3 d2726d9b 5ef6affc 6d17a0de cbb13892`,
  },
]
const KEY = hex("01234567 89abcdef 01234567 89abcdef")

describe("AES-CBC in ESP (RFC 3602)", () => {
  for (const v of VECTORS) {
    const packet = () => hex(`00008765 0000000${v.seq} ${v.iv} ${v.cipher}`)

    test(`${v.name}: seal reproduces the published packet and signs it`, () => {
      const sa = new EspSa(0x8765, KEY, AUTH)
      for (let n = 1; n < v.seq; n++) sa.seal(hex("45"))
      expect(sa.seal(hex(v.ip), hex(v.iv))).toEqual(withIcv(packet()))
    })

    test(`${v.name}: open returns the inner datagram`, () => {
      expect(new EspSa(0x8765, KEY, AUTH).open(withIcv(packet()))).toEqual(hex(v.ip))
    })
  }

  test("a packet with another next header (case 5: ICMP, transport mode) is rejected", () => {
    const packet = hex(`00004321 00000001 e96e8c08 ab465763 fd098d45 dd3ff893
      f663c25d 325c18c6 a9453e19 4e120849 a4870b66 cc6b9965 330013b4 898dc856 a4699e52 3a55db08 0b59ec3a 8e4b7e52
      775b07d1 db34ed9c 538ab50c 551b874a a269add0 47ad2d59 13ac19b7 cfbad4a6`)
    const sa = new EspSa(0x4321, hex("90d382b4 10eeba7a d938c46c ec1a82bf"), AUTH)
    expect(sa.open(withIcv(packet))).toBeNull()
  })
})

describe("EspSa", () => {
  const key = Buffer.alloc(32, 3)
  const pair = () => ({ tx: new EspSa(0x1234, key, AUTH), rx: new EspSa(0x1234, key, AUTH) })

  test("round trip at every alignment, AES-256, fresh IV per packet", () => {
    const { tx, rx } = pair()
    for (let length = 20; length < 52; length++) {
      const ip = Buffer.alloc(length, length)
      const packet = tx.seal(ip)
      expect((packet.length - 40) % 16).toBe(0) // SPI, sequence, IV and ICV around whole blocks
      expect(packet.readUInt32BE(4)).toBe(length - 19)
      expect(rx.open(packet)).toEqual(ip)
    }
    expect(tx.seal(hex("45")).subarray(8, 24)).not.toEqual(tx.seal(hex("45")).subarray(8, 24))
  })

  test("any changed byte, a truncation or a foreign SPI is rejected without moving the window", () => {
    const { tx, rx } = pair()
    const packet = tx.seal(Buffer.alloc(40, 7))
    for (const at of [0, 4, 8, 24, packet.length - 1]) {
      const bad = Buffer.from(packet)
      bad[at]! ^= 1
      expect(rx.open(bad)).toBeNull()
    }
    for (const length of [0, 3, 39, packet.length - 16]) expect(rx.open(packet.subarray(0, length))).toBeNull()
    expect(new EspSa(0x9999, key, AUTH).open(packet)).toBeNull()
    expect(rx.open(packet)).not.toBeNull()
  })

  test("replay window of 64 packets", () => {
    const { tx, rx } = pair()
    const packets = Array.from({ length: 200 }, (_, i) => tx.seal(Buffer.alloc(20, i))) // packets[n] has sequence n + 1
    const open = (seq: number) => rx.open(packets[seq - 1]!) !== null
    expect(open(1)).toBe(true)
    expect(open(1)).toBe(false) // replay of the newest
    expect(open(3)).toBe(true)
    expect(open(2)).toBe(true) // reordered
    expect(open(2)).toBe(false)
    expect(open(3)).toBe(false)
    expect(open(100)).toBe(true) // jumps past the whole window
    expect(open(37)).toBe(true) // 63 behind: still inside
    expect(open(36)).toBe(false) // 64 behind: too old
    expect(open(37)).toBe(false)
    expect(open(101)).toBe(true)
    expect(open(100)).toBe(false) // survived the shift
  })
})
