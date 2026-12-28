# FortiClient-compatible IPsec as spoken by the built-in tunnel

`src/daemon/vpn/{ike,esp,ipsec}.ts`, mirrored by `test/support/virtual-ipsec.ts`.

## Sources
RFC 2407 (IPsec DOI), 2408 (ISAKMP), 2409 (IKEv1), 3602 (AES-CBC), 3706 (DPD), 3947/3948 (NAT-T),
4303 (ESP), 4868 (HMAC-SHA-256), 5903 (DH group 20); draft-beaulieu-ike-xauth-02,
draft-dukes-ike-mode-cfg-02. Key derivation is checked against NIST CAVP SP 800-135 (IKEv1 PSK).

## Gateway
`fortivpn.uni-freiburg.de`, pre-shared key `homeoffice` (published by the RZ), then XAuth with the uni
account. RZ wiki: IKEv1 aggressive, mode config, AES128/256-SHA256, DH 20 (14, 5), phase 1 86400 s,
phase 2 43200 s, PFS, replay detection, DPD, NAT-T.

Measured 2026-12-28 (opening message only, no login, unprivileged source port, IPv4, UDP 500):
groups 20, 14, 5 answered; chosen AES-CBC-128, SHA2-256, auth 65001, life 86400; HASH_R verifies with
`homeoffice`; second message carries SA KE Ni ID HASH VID NAT-D NAT-D and vendor ids (NAT-T, DPD,
XAUTH, Unity, FortiGate).

Measured 2026-12-28 (one full login with a regular uni account, IPv4): XAuth asks for user and password
only; mode config assigns an address from 10.23.0.0/16 and the DNS servers 132.230.200.200 and
132.230.201.111; phase 2 with PFS group 20 is accepted for inner address <-> 0.0.0.0/0; the tunnel was up
after 251 ms and carried an HTTPS request to openwebui.uni-freiburg.de. Not measured: rekeying against the
real gateway (checked against strongSwan 6.1.0 only) and accounts of the central administration.

## Ports
UDP 500 for the first two messages, UDP 4500 from the third on, two sockets with ephemeral source
ports. On 4500 IKE has 4 zero bytes in front, a single `0xFF` is a NAT keepalive, the rest is ESP.

## Messages
Header: `ckyI(8) ckyR(8) next(1) 0x10 exchange(1) flags(1; 1 = encrypted) msgId(4) length(4)`.
Exchanges: aggressive 4, informational 5, transaction 6, quick 32.
Payloads: SA 1, proposal 2, transform 3, KE 4, ID 5, HASH 8, nonce 10, notify 11, delete 12, VID 13,
attributes 14, NAT-D 20. Attributes are TV (type bit 15 set) or TLV.

```
1  -> SA KE Ni IDii VID*                          IDii = ID_IPV4_ADDR (1), local address
2  <- SA KE Nr IDir HASH_R NAT-D NAT-D VID*
3  -> * HASH_I NAT-D(gateway) NAT-D(random)       random: a NAT is "seen", so ESP comes in UDP
XAuth  <- * HASH CFG_REQUEST(16521, 16522)        -> CFG_REPLY, same identifier
       <- * HASH CFG_SET(16527: 1 ok, 0 failed)   -> CFG_ACK
Mode config  -> * HASH CFG_REQUEST(1, 2, 3 empty) <- CFG_REPLY (address, netmask, DNS)
Quick  -> * HASH1 SA Ni KE IDci IDcr   <- * HASH2 SA Nr KE IDci IDcr [notify]   -> * HASH3
Informational  * HASH (notify | delete)
```
`*` = encrypted. XAUTH-TYPE 16520 is echoed if 0; a passcode (16523) or any other field means a one-time
code, which is not supported.

Phase 1 SA: DOI 1, situation 1, proposal protocol 1, transforms KEY_IKE (1) AES-256 then AES-128:
enc(1)=7 keylen(14) hash(2)=4 auth(3)=65001 group(4)=20 lifeType(11)=1 life(12)=86400.
Phase 2: protocol 3, 4-byte SPI, ESP_AES (12) 256 then 128: lifeType(1)=1 life(2)=43200 group(3)=20
encapsulation(4)=3 (UDP tunnel) auth(5)=5 (HMAC-SHA2-256) keylen(6). IDci = inner address (type 1),
IDcr = 0.0.0.0/0 (type 4).
Vendor ids: NAT-T `4a131c81070358455c5728f20e95452f`, DPD `afcad71368a1f1c96b8696fc77570100`,
XAUTH `09002689dfd6b712`, Unity `12f5f28c457168a9702d9fe274cc0100`.
Notify types: NO-PROPOSAL-CHOSEN 14, RESPONDER-LIFETIME 24576, R-U-THERE 36136, ACK 36137.

## Keys
`prf` = HMAC-SHA-256, `hash` = SHA-256. DH group 20: KE = X|Y (96 bytes), shared secret = X (48).

```
SKEYID   = prf(psk, Ni | Nr)
SKEYID_d = prf(SKEYID, gxy | ckyI | ckyR | 0)
SKEYID_a = prf(SKEYID, SKEYID_d | gxy | ckyI | ckyR | 1)
SKEYID_e = prf(SKEYID, SKEYID_a | gxy | ckyI | ckyR | 2)       AES key = first keylen bytes
HASH_I   = prf(SKEYID, gxi | gxr | ckyI | ckyR | SAi_b | IDii_b)
HASH_R   = prf(SKEYID, gxr | gxi | ckyR | ckyI | SAi_b | IDir_b)
IV       phase 1: hash(gxi | gxr)[0..16]; new msgId: hash(last phase 1 block | msgId)[0..16];
         then the last ciphertext block of the exchange's previous message. Padding: zero bytes.
NAT-D    = hash(ckyI | ckyR | ip | port)
HASH1    = prf(SKEYID_a, msgId | rest)        HASH2 = prf(SKEYID_a, msgId | Ni | rest)
HASH3    = prf(SKEYID_a, 0 | msgId | Ni | Nr)
other    = prf(SKEYID_a, msgId | rest)        rest = payloads after HASH, without padding
KEYMAT   = K1 | K2..  K1 = prf(SKEYID_d, gqm | 3 | SPI | Ni | Nr), Kn = prf(SKEYID_d, Kn-1 | gqm | ..)
           per direction with the receiver's SPI: AES key, then 32-byte HMAC key
```
ESP: `SPI seq IV(16) AES-CBC(ip | 1,2,3.. | padLen | 4) HMAC-SHA-256-128`, no ESN, 64-packet window.

## Behaviour
- Unanswered request: sent again after 2, 4 and 8 s, given up 8 s later. A repeated incoming message gets
  the previous answer. A refused port is fatal at once only before the second message, and only on Linux:
  Bun does not report it on macOS and Windows, where the retransmissions run out instead.
- DPD: after 20 s without inbound traffic R-U-THERE; three unanswered are death. NAT keepalive every 20 s.
- Phase 2: new quick mode at 85 % of the lifetime (RESPONDER-LIFETIME honoured); the old inbound SA lives
  60 s more and is then deleted. Phase 1: the tunnel ends at 90 %; the manager reconnects.
- A quick mode or phase 1 negotiation started by the gateway is not answered.
- Closing or failing sends Delete for ESP and ISAKMP once phase 1 is up. MTU 1360.
