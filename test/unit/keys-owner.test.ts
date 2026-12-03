import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { credentialSig, readKeysOwner, writeKeysOwner } from "../../src/shared/keys-owner"
import { type Paths, resolvePaths } from "../../src/shared/paths"

let home = ""
let paths: Paths
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ufr-owner-"))
  paths = resolvePaths({ OPENCODE_UFR_HOME: home })
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe("keys-owner marker", () => {
  test("round-trips the marker", async () => {
    await writeKeysOwner(paths, { setBy: "omo", opencodeSig: "ab12" })
    expect(await readKeysOwner(paths)).toEqual({ setBy: "omo", opencodeSig: "ab12" })
    await writeKeysOwner(paths, { setBy: "opencode" })
    expect(await readKeysOwner(paths)).toEqual({ setBy: "opencode" })
  })

  test("missing or malformed marker reads as null", async () => {
    expect(await readKeysOwner(paths)).toBeNull()
    await Bun.write(paths.keysOwnerFile, "{")
    expect(await readKeysOwner(paths)).toBeNull()
    await Bun.write(paths.keysOwnerFile, JSON.stringify({ setBy: "vim" }))
    expect(await readKeysOwner(paths)).toBeNull()
  })

  test("credentialSig is a sha256 hex digest that does not contain its input", () => {
    const s = credentialSig('{"login":"x"}|sk-secret-123')
    expect(s).toMatch(/^[0-9a-f]{64}$/)
    expect(s).not.toContain("sk-secret-123")
    expect(credentialSig("a")).not.toBe(credentialSig("b"))
  })
})
