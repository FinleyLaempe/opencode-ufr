import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import * as ike from "../../src/daemon/vpn/ike"

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "hex")

describe("DH group 20 (RFC 5903 section 8.2)", () => {
  const i = hex("099F3C7034D4A2C699884D73A375A67F7624EF7C6B3C0F160647B67414DCE655E35B538041E649EE3FAEF896783AB194")
  const r = hex("41CB0779B4BDB85D47846725FBEC3C9430FAB46CC8DC5060855CC9BDA0AA2942E0308312916B8ED2960E4BD55A7448FC")
  const gi = hex(`
    667842D7D180AC2CDE6F74F37551F55755C7645C20EF73E31634FE72B4C55EE6DE3AC808ACB4BDB4C88732AEE95F41AA
    9482ED1FC0EEB9CAFC4984625CCFC23F65032149E0E144ADA024181535A0F38EEB9FCFF3C2C947DAE69B4C634573A81C`)
  const gr = hex(`
    E558DBEF53EECDE3D3FCCFC1AEA08A89A987475D12FD950D83CFA41732BC509D0D1AC43A0336DEF96FDA41D0774A3571
    DCFBEC7AACF3196472169E838430367F66EEBE3C6E70C416DD5F0C68759DD1FFF83FA40142209DFF5EAAD96DB9E6386C`)
  const shared = hex("11187331C279962D93D604243FD592CB9D0A926F422E47187521287E7156C5C4D603135569B9E9D09CF5D4A270F59746")

  test("KE is X|Y without the point prefix and the shared secret is X alone", () => {
    expect(ike.createDh(i).ke).toEqual(gi)
    expect(ike.createDh(r).ke).toEqual(gr)
    expect(ike.createDh(i).secret(gr)).toEqual(shared)
    expect(ike.createDh(r).secret(gi)).toEqual(shared)
  })

  test("a peer value of the wrong size or off the curve is an IkeError", () => {
    expect(() => ike.createDh().secret(gr.subarray(0, 95))).toThrow(ike.IkeError)
    expect(() => ike.createDh().secret(Buffer.alloc(96, 1))).toThrow(ike.IkeError)
  })
})

/** NIST CAVP, SP 800-135 "IKE v1 Pre-shared Key Authentication", ikev1_psk.rsp, [SHA-256] COUNT 0 and 1. */
const NIST = [
  {
    ckyI: "885a0b788b7d9df6", ckyR: "96b809c9560d97de", ni: "955f402a393fb0b7", nr: "06b4d4eb9ab90e11", psk: "16",
    gxy: "212f09f65add203f22d67ad071dcea0ef547b5f5d5d6d9c963328446168d79ee36279a8cb3fbcbb9f29030be2a381a0746385ec1e890d989a7aa797770afad8ac0c5865e2a1911037f03bfe352cf993dbe69f1bc26b4d51bb992014b5763ede1c3a4fc76b2e3e1507b75ecfcf0444a0d753ae3aec7d4ded88dd72c3d84f87b69",
    skeyid: "fe8877c8a12029ef6d6ab8c60db8ee79b224d6547fc985c0d6a4d427e6b3fca8",
    d: "48b1a95f1a8539b7a30b7d441e076f834d71516b7481d68f32ec97c5630cd97c",
    a: "abbaee4a6f621ccfbd12fdce3cba7375e4a6bb071823f6a7ddcb531cf328aedb",
    e: "1fc3ea27c7de43fb21482fa2483bee83b5aefca9532d46743612b664da0966b0",
  },
  {
    ckyI: "ac9ddd4df9f0c4d9", ckyR: "5086d81c7a49246c", ni: "ed3884eef577ca00", nr: "912dec333eeb5513", psk: "9b",
    gxy: "db54a3c17cafcde35204b0392b4cadb09242533fa1c83027e561773dafbcf0032877b54b19a0da772e18a042b7bb0491e2a3c0d22e0d6fd1a42026e626e9c7fc29b7b4ffcf32c881cc13082f5d3d7fc2f9ddecc621a437e91184def7dab609f0faba219c4ef8681aee89fb376ed198d9566dbb1aaefe4ebf6f4283ccd9c4fd51",
    skeyid: "386eb846512f657a881a155044ae7b981f227a4c91085066eeb8564370cd4b38",
    d: "ba470d3d6544ff89337a5339ce87ac72ed7c9cdc7dc17aebc80fad48e9580f10",
    a: "d384bc5e9a1578544afc25c6348c08db7194419824887fca90aaa61156d850d8",
    e: "5a20759b19a2ca88d82349fe0721b86667e383aa964872175ae598de553ec180",
  },
]

describe("key derivation", () => {
  test("SKEYID, SKEYID_d, _a and _e match NIST's vectors", () => {
    for (const v of NIST) {
      const k = ike.phase1Keys(hex(v.psk), hex(v.ni), hex(v.nr), hex(v.gxy), hex(v.ckyI), hex(v.ckyR))
      expect([k.skeyid, k.d, k.a, k.e].map((b) => b.toString("hex"))).toEqual([v.skeyid, v.d, v.a, v.e])
    }
  })

  test("KEYMAT feeds the previous block back (RFC 2409 section 5.5)", () => {
    const [d, gqm, ni, nr] = [Buffer.alloc(32, 1), Buffer.alloc(48, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4)]
    const seed = Buffer.concat([gqm, hex("03 cafef00d"), ni, nr])
    const k1 = createHmac("sha256", d).update(seed).digest()
    const k2 = createHmac("sha256", d).update(k1).update(seed).digest()
    expect(ike.keymat(d, gqm, 0xcafef00d, ni, nr, 64)).toEqual(Buffer.concat([k1, k2]))
    expect(ike.keymat(d, gqm, 0xcafef00d, ni, nr, 48)).toEqual(Buffer.concat([k1, k2]).subarray(0, 48))
  })
})

describe("codec", () => {
  const header = { ckyI: Buffer.alloc(8, 1), ckyR: Buffer.alloc(8, 2), exchange: ike.EXCHANGE_QUICK, flags: 1, msgId: 0xdeadbeef }

  test("message and payload chain", () => {
    const chain = ike.encodePayloads([{ type: ike.PAYLOAD_NONCE, body: hex("aabb") }, { type: ike.PAYLOAD_VID, body: hex("cc") }])
    expect(chain).toEqual(hex("0d000006aabb 00000005cc"))
    const msg = ike.encodeMessage(header, ike.PAYLOAD_NONCE, chain)
    expect(msg).toEqual(hex("0101010101010101 0202020202020202 0a102001 deadbeef 00000027 0d000006aabb 00000005cc"))
    const m = ike.decodeMessage(msg)
    expect([m.exchange, m.flags, m.msgId, m.first]).toEqual([32, 1, 0xdeadbeef, 10])
    // trailing padding of an encrypted message is not part of the chain
    const d = ike.decodePayloads(m.first, Buffer.concat([m.body, Buffer.alloc(5)]))
    expect(d.length).toBe(chain.length)
    expect(d.payloads).toEqual([{ type: 10, body: hex("aabb") }, { type: 13, body: hex("cc") }])
  })

  test("malformed messages and payloads are IkeErrors", () => {
    const msg = ike.encodeMessage(header, 0, Buffer.alloc(0))
    expect(() => ike.decodeMessage(msg.subarray(0, 27))).toThrow(ike.IkeError)
    expect(() => ike.decodeMessage(Buffer.concat([msg, Buffer.alloc(1)]))).toThrow("length")
    for (const bad of ["00", "00000003", "00000009aa", "00010004", "0d000004"]) {
      expect(() => ike.decodePayloads(ike.PAYLOAD_NONCE, hex(bad))).toThrow(ike.IkeError)
    }
    expect(() => ike.decodeAttrs(hex("000b"))).toThrow(ike.IkeError)
    expect(() => ike.decodeAttrs(hex("000c0004 00"))).toThrow(ike.IkeError)
    expect(() => ike.decodeNotify(hex("00000001 0110 000e"))).toThrow(ike.IkeError)
    expect(() => ike.decodeDelete(hex("00000001 0304 0002 00000001"))).toThrow(ike.IkeError)
    expect(() => ike.decodeCfg(hex("01"))).toThrow(ike.IkeError)
    expect(() => ike.decodeSa(hex("00000002 00000001"))).toThrow(ike.IkeError)
    expect(() => ike.cbcDecrypt(Buffer.alloc(16), Buffer.alloc(16), Buffer.alloc(15))).toThrow(ike.IkeError)
  })

  test("attributes in both encodings", () => {
    const attrs = [{ type: 11, value: 1 }, { type: 12, value: ike.u32(86_400) }]
    expect(ike.encodeAttrs(attrs)).toEqual(hex("800b0001 000c0004 00015180"))
    expect(ike.decodeAttrs(ike.encodeAttrs(attrs))).toEqual(attrs)
    expect(ike.attrNumber(attrs[1])).toBe(86_400)
  })

  test("notify, delete and mode config bodies", () => {
    const notify = { protocol: 1, spi: Buffer.alloc(16, 9), type: ike.NOTIFY_R_U_THERE, data: ike.u32(7) }
    expect(ike.decodeNotify(ike.encodeNotify(notify))).toEqual(notify)
    const spis = [ike.u32(1), ike.u32(2)]
    expect(ike.decodeDelete(ike.encodeDelete(ike.PROTO_ESP, spis))).toEqual({ protocol: 3, spis })
    const cfg = { type: ike.CFG_REPLY, id: 513, attrs: [{ type: ike.XAUTH_USER_NAME, value: Buffer.from("x") }] }
    expect(ike.decodeCfg(ike.encodeCfg(cfg))).toEqual(cfg)
  })
})

describe("proposals", () => {
  const values = (t: ike.Transform) => Object.fromEntries(t.attrs.map((a) => [a.type, ike.attrNumber(a)]))
  /** The responder's answer: one of the offered transforms, possibly changed. */
  const answer = (offer: Buffer, pick: number, change: Record<number, number> = {}, spi?: Buffer) => {
    const [p] = ike.decodeSa(offer)
    const t = p!.transforms[pick]!
    const attrs = t.attrs.map((a) => (a.type in change ? { type: a.type, value: change[a.type]! } : a))
    return ike.encodeSa({ ...p!, spi: spi ?? p!.spi, transforms: [{ ...t, attrs }] })
  }

  test("phase 1 offers AES-256 then AES-128, SHA2-256, XAuth PSK, group 20, one day", () => {
    const [p] = ike.decodeSa(ike.phase1Offer())
    expect([p!.protocol, p!.spi.length, p!.transforms.map((t) => [t.num, t.id])]).toEqual([1, 0, [[1, 1], [2, 1]]])
    expect(p!.transforms.map(values)).toEqual([256, 128].map((bits) => ({ 1: 7, 14: bits, 2: 4, 3: 65001, 4: 20, 11: 1, 12: 86_400 })))
  })

  test("phase 2 offers ESP AES-256 then AES-128 with PFS, UDP tunnel, HMAC-SHA2-256", () => {
    const [p] = ike.decodeSa(ike.phase2Offer(0x01020304))
    expect([p!.protocol, p!.spi, p!.transforms.map((t) => t.id)]).toEqual([3, hex("01020304"), [12, 12]])
    expect(p!.transforms.map(values)).toEqual([256, 128].map((bits) => ({ 1: 1, 2: 43_200, 3: 20, 4: 3, 5: 5, 6: bits })))
  })

  test("the chosen transform is checked against the offer", () => {
    expect(ike.chosenPhase1(answer(ike.phase1Offer(), 1))).toEqual({ keyLen: 16, lifeS: 86_400 })
    // a shorter life sent as a basic attribute, and one longer than ours
    expect(ike.chosenPhase1(answer(ike.phase1Offer(), 0, { [ike.P1_LIFE]: 3600 }))).toEqual({ keyLen: 32, lifeS: 3600 })
    const unoffered = [[ike.P1_GROUP, 14], [ike.P1_HASH, 2], [ike.P1_AUTH, 1], [ike.P1_KEY_LENGTH, 192]] as const
    for (const [type, value] of unoffered) {
      expect(() => ike.chosenPhase1(answer(ike.phase1Offer(), 0, { [type]: value }))).toThrow("not offered")
    }
    expect(() => ike.chosenPhase1(ike.phase1Offer())).toThrow("not offered") // two transforms are not an answer

    const spi = hex("c0ffee01")
    expect(ike.chosenPhase2(answer(ike.phase2Offer(1), 0, {}, spi))).toEqual({ keyLen: 32, spi: 0xc0ffee01, lifeS: 43_200 })
    expect(() => ike.chosenPhase2(answer(ike.phase2Offer(1), 0, { [ike.P2_ENCAPSULATION]: 1 }, spi))).toThrow("not offered")
  })

  test("RESPONDER-LIFETIME data: the seconds pair counts, kilobytes do not", () => {
    const data = ike.encodeAttrs([{ type: 1, value: 2 }, { type: 2, value: 4_608_000 >> 8 }, { type: 1, value: 1 }, { type: 2, value: ike.u32(1800) }])
    expect(ike.responderLifetime(data)).toBe(1800)
  })
})
