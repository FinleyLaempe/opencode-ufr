/**
 * omo (pi) package entry — `omo install npm:opencode-ufr` loads this file
 * (package.json "pi.extensions"). Wires the extension to the real keyring,
 * paths and gateway.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ensureDaemon, spawnDaemon } from "../plugin/ensure-daemon"
import { resolvePaths } from "../shared/paths"
import { KeyringStore } from "../shared/secrets"
import { VERSION } from "../shared/version"
import { createExtension } from "./extension"

const DAEMON_ENTRY = fileURLToPath(new URL("../daemon/main.ts", import.meta.url))
const paths = resolvePaths()
const LOG_FILE = join(paths.stateDir, "omo-extension.log")

/** Console output would garble omo's TUI — log to a file in the state directory. Never logs a key. */
function log(msg: string): void {
  try {
    mkdirSync(paths.stateDir, { recursive: true })
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`)
  } catch {
    // logging must never break omo
  }
}

export default createExtension({
  paths,
  secrets: new KeyringStore(),
  fetch: (u, i) => fetch(u, i),
  log,
  connect: () =>
    ensureDaemon({
      paths,
      version: VERSION,
      spawn: (onError) => spawnDaemon(DAEMON_ENTRY, paths.stateDir, onError),
    }),
})
