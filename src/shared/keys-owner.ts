/**
 * opencode and omo share one keyring and one config. This marker records which
 * tool last logged in or out, so the opencode plugin neither wipes nor re-applies
 * over keys that omo set — the last login/logout wins, in either tool.
 *
 * It never holds a key: `opencodeSig` is a sha256 of opencode's credential
 * signature, enough to tell "opencode's credential changed" across restarts.
 */

import { createHash } from "node:crypto"
import { readJson, writeFileAtomic } from "./fs"
import type { Paths } from "./paths"

export type KeysOwner = { setBy: "opencode" | "omo"; opencodeSig?: string }

export async function readKeysOwner(paths: Paths): Promise<KeysOwner | null> {
  const j = (await readJson(paths.keysOwnerFile)) as Record<string, unknown> | null
  if (j === null || typeof j !== "object" || (j.setBy !== "opencode" && j.setBy !== "omo")) return null
  return typeof j.opencodeSig === "string" ? { setBy: j.setBy, opencodeSig: j.opencodeSig } : { setBy: j.setBy }
}

export async function writeKeysOwner(paths: Paths, o: KeysOwner): Promise<void> {
  const out: KeysOwner = o.opencodeSig === undefined ? { setBy: o.setBy } : { setBy: o.setBy, opencodeSig: o.opencodeSig }
  await writeFileAtomic(paths.keysOwnerFile, JSON.stringify(out) + "\n", 0o600)
}

export function credentialSig(raw: string): string {
  return createHash("sha256").update(raw).digest("hex")
}
