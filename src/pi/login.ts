/**
 * /login unifreiburg and /ufr-logout for omo. Keys and the uni login go to the
 * OS keyring through the same code as opencode's /connect; omo itself only ever
 * sees the gateway token.
 */

import { readFileSync } from "node:fs"
import type { FetchLike } from "../daemon/catalog-source"
import type { Conn } from "../plugin/ensure-daemon"
import { applyConnect } from "../shared/connect"
import { daemonRequest } from "../shared/daemon-client"
import { applyKeyChange, type DisconnectResult, disconnectAll } from "../shared/keys"
import { readKeysOwner, writeKeysOwner } from "../shared/keys-owner"
import type { Paths } from "../shared/paths"
import type { SecretStore } from "../shared/secrets"
import type { OAuthCredentials } from "./models"

export type { OAuthCredentials }

export type LoginCallbacks = {
  onPrompt(p: { message: string; type?: "text" | "secret"; placeholder?: string }): Promise<string>
  onProgress?(message: string): void
}

export type KeyDeps = {
  paths: Paths
  secrets: SecretStore
  fetch: FetchLike
  log: (m: string) => void
  connect: () => Promise<Conn>
  /** Re-registers the provider from the running gateway; returns how many models it lists. */
  refresh: (conn: Conn) => Promise<number>
}

/** The gateway token never expires; omo only needs a date it won't try to refresh before. */
export const FAR_FUTURE_MS = 253_402_300_799_000

export async function piLogin(cb: LoginCallbacks, d: KeyDeps): Promise<OAuthCredentials> {
  // omo implements onPrompt as prompt({ type: "text", ...p }), so type "secret" masks the input.
  const keys = await cb.onPrompt({ type: "secret", message: "UFR API key (several: separate with commas)" })
  const login = (
    await cb.onPrompt({
      type: "text",
      message: "Uni login for the built-in VPN — only off campus, leave empty on the uni network",
      placeholder: "xx0000@uni-freiburg.de",
    })
  ).trim()
  const password = login ? await cb.onPrompt({ type: "secret", message: "Uni password" }) : undefined

  const r = await applyConnect({ keys, login: login || undefined, password }, { paths: d.paths, secrets: d.secrets, log: d.log })
  if (r.errors.length > 0) throw new Error(r.errors.join("; "))
  const previous = await readKeysOwner(d.paths).catch(() => null)
  await writeKeysOwner(d.paths, { setBy: "omo", opencodeSig: previous?.opencodeSig })
  if (r.changed) {
    await applyKeyChange({ paths: d.paths, fetch: d.fetch, log: d.log })
    // The stopped gateway answers /health for a moment longer; connecting then would hand back the dying one.
    for (let i = 0; i < 25 && (await daemonRequest(d.paths, d.fetch, "/health"))?.ok; i++) await Bun.sleep(200)
  }

  cb.onProgress?.("Starting the UFR gateway…")
  const conn = await d.connect()
  const count = await d.refresh(conn)
  if (count === 0) cb.onProgress?.("No UFR models yet — off campus? Run /login unifreiburg again with your uni login.")
  return { access: conn.token, refresh: "", expires: FAR_FUTURE_MS }
}

export async function piLogout(d: Pick<KeyDeps, "paths" | "secrets" | "fetch" | "log">): Promise<DisconnectResult> {
  const previous = await readKeysOwner(d.paths).catch(() => null)
  const r = await disconnectAll({ paths: d.paths, secrets: d.secrets, fetch: d.fetch, log: d.log })
  await writeKeysOwner(d.paths, { setBy: "omo", opencodeSig: previous?.opencodeSig })
  return r
}

/** The gateway token as it is on disk now (omo asks synchronously, per request). */
export function currentToken(paths: Paths, fallback: string): string {
  try {
    return readFileSync(paths.tokenFile, "utf8").trim() || fallback
  } catch {
    return fallback
  }
}
