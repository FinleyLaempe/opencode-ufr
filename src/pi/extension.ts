/**
 * The omo (senpi / pi) extension: registers the "unifreiburg" provider with
 * every model the local gateway lists, adds /login unifreiburg (via the
 * provider's oauth hook) and /ufr-logout, keeps the gateway alive while a
 * session runs, and lets omo compact on the gateway's context-overflow errors.
 *
 * The factory only reads files (plus one short request to an already running
 * gateway): omo waits for it, and its docs forbid spawning or timers there.
 */

import { rm } from "node:fs/promises"
import type { FetchLike } from "../daemon/catalog-source"
import { CONTEXT_RE, NOT_CONTEXT_RE } from "../daemon/upstream"
import type { Conn } from "../plugin/ensure-daemon"
import { loadConfig } from "../shared/config"
import { daemonRequest, fetchGatewayModels, type GatewayModel, readDaemonInfo } from "../shared/daemon-client"
import { readJson, readText, writeFileAtomic } from "../shared/fs"
import type { Paths } from "../shared/paths"
import type { SecretStore } from "../shared/secrets"
import { currentToken, type KeyDeps, piLogin, piLogout } from "./login"
import { type PiOAuth, PROVIDER_ID, PROVIDER_NAME, piProviderConfig } from "./models"

/** The slice of senpi's ExtensionAPI this extension uses (typed locally: no senpi imports). */
export type PiApi = {
  registerProvider(id: string, config: Record<string, unknown>): void
  registerCommand(name: string, o: { description: string; handler: (args: string, ctx: any) => Promise<void> }): void
  on(event: string, handler: (event: any, ctx: any) => unknown): void
}

export type ExtensionDeps = {
  paths: Paths
  secrets: SecretStore
  fetch: FetchLike
  log: (m: string) => void
  connect: () => Promise<Conn>
  heartbeatMs?: number
  /** Receives the work session_start starts but does not await (tests await it). */
  onBackground?: (p: Promise<void>) => void
}

const isGatewayModel = (m: unknown): m is GatewayModel => {
  const x = m as { id?: unknown; opencode?: { name?: unknown; limit?: { context?: unknown; output?: unknown } } } | null
  return (
    typeof x?.id === "string" &&
    typeof x.opencode?.name === "string" &&
    typeof x.opencode.limit?.context === "number" &&
    typeof x.opencode.limit?.output === "number"
  )
}

/** The last good model list; a missing or corrupt cache is an empty one. */
export async function readModelCache(paths: Paths): Promise<GatewayModel[]> {
  const j = await readJson(paths.piModelsCache).catch(() => null)
  return Array.isArray(j) ? j.filter(isGatewayModel) : []
}

export async function writeModelCache(paths: Paths, models: GatewayModel[]): Promise<void> {
  await writeFileAtomic(paths.piModelsCache, JSON.stringify(models))
}

/**
 * omo compacts and retries only on errors it recognises as context overflow.
 * The gateway passes UFR's own wording through; prefix it with the generic
 * marker omo knows. Rate-limit and budget errors never match CONTEXT_RE.
 */
export function rewriteOverflow(message: any, modelProvider?: string): { message: any } | undefined {
  if (message?.role !== "assistant" || message.stopReason !== "error") return undefined
  if ((message.provider ?? modelProvider) !== PROVIDER_ID) return undefined
  const err = typeof message.errorMessage === "string" ? message.errorMessage : ""
  if (err.includes("context_length_exceeded") || !CONTEXT_RE.test(err) || NOT_CONTEXT_RE.test(err)) return undefined
  return { message: { ...message, errorMessage: `context_length_exceeded: ${err}` } }
}

/** How long a request to a UFR model waits for a gateway that session_start is still booting. */
const BOOT_WAIT_MS = 45_000

export function createExtension(d: ExtensionDeps): (pi: PiApi) => Promise<void> {
  // Per process, not per session: /new, /resume and /reload must not repeat the hint.
  let loginNoticeShown = false
  return async (pi) => {
    const hasKeys = async () => ((await loadConfig(d.paths.configFile).catch(() => null))?.keys.length ?? 0) > 0
    const cfg = await loadConfig(d.paths.configFile).catch(() => null)
    const info = await readDaemonInfo(d.paths).catch(() => null)
    let token = (await readText(d.paths.tokenFile).catch(() => null))?.trim() || null
    let port: number | null = info?.port ?? cfg?.port ?? null
    let models: GatewayModel[] = []
    if (info && token) {
      const live = await fetchGatewayModels({ port: info.port, token }, d.fetch, 2_000)
      if (live && live.length > 0) {
        models = live
        await writeModelCache(d.paths, live).catch((e) => d.log(`model cache write failed: ${(e as Error).message}`))
      }
    }
    if (models.length === 0) models = await readModelCache(d.paths)

    const register = () => {
      pi.registerProvider(PROVIDER_ID, piProviderConfig({ port, token, models, oauth }))
      d.log(`registered ${PROVIDER_ID} with ${models.length} models`)
    }

    /**
     * Re-registers from the running gateway. An empty list keeps the registered models (off the VPN,
     * say) but still moves them to the gateway's address, which may differ from the cached one.
     */
    const refresh = async (conn: Conn): Promise<number> => {
      const live = await fetchGatewayModels(conn, d.fetch)
      if (!live || live.length === 0) {
        if (conn.port !== port || conn.token !== token) {
          port = conn.port
          token = conn.token
          register()
        }
        return 0
      }
      const changed = conn.port !== port || conn.token !== token || JSON.stringify(live) !== JSON.stringify(models)
      port = conn.port
      token = conn.token
      models = live
      if (changed) register()
      await writeModelCache(d.paths, live).catch((e) => d.log(`model cache write failed: ${(e as Error).message}`))
      return live.length
    }

    // One gateway start at a time: session_start, the heartbeat and /login may all want one at once,
    // and parallel starts would spawn competing gateways (the loser of the lock exits).
    let connecting: Promise<Conn> | null = null
    const connect = (): Promise<Conn> =>
      (connecting ??= d.connect().finally(() => {
        connecting = null
      }))

    const keyDeps: KeyDeps = { paths: d.paths, secrets: d.secrets, fetch: d.fetch, log: d.log, connect, refresh }
    const oauth: PiOAuth = {
      name: PROVIDER_NAME,
      login: (cb) => piLogin(cb, keyDeps),
      refreshToken: async (c) => ({ ...c, access: currentToken(d.paths, c.access) }),
      getApiKey: (c) => currentToken(d.paths, c.access),
    }

    // The footer of the running session (ctx.ui), set by session_start; null outside a session or in print/JSON mode.
    type FooterUi = { setStatus(key: string, text: string | undefined): void }
    let footer: FooterUi | null = null
    /** `UFR $3.12 left` in omo's footer, from the gateway's budget estimate. */
    const showBudget = async (ui: FooterUi | null) => {
      if (!ui) return
      const res = await daemonRequest(d.paths, d.fetch, "/v1/_status")
      if (!res?.ok || ui !== footer) return
      const remaining = ((await res.json()) as { budget?: { remainingUsd?: unknown } }).budget?.remainingUsd
      if (typeof remaining === "number") ui.setStatus(PROVIDER_ID, `UFR $${remaining.toFixed(2)} left`)
    }

    // One heartbeat at a time, per session: a slow one (gateway boot) must not pile up.
    let beat: ReturnType<typeof setInterval> | null = null
    let beating = false
    // Bumped on stop: a beat already past its first await must not POST or restart anything afterwards.
    let heartbeatGen = 0
    const stopHeartbeat = () => {
      if (beat) clearInterval(beat)
      beat = null
      heartbeatGen++
    }
    const startHeartbeat = () => {
      if (beat) return
      beat = setInterval(() => {
        if (beating) return
        beating = true
        const gen = heartbeatGen
        void (async () => {
          // No keys (never logged in, or logged out in either tool): neither keep a gateway alive nor restart one.
          if (!(await hasKeys()) || gen !== heartbeatGen) return
          // Checked at the moment of sending: daemonRequest reads daemon.json and the token first.
          const send: FetchLike = (u, i) => (gen === heartbeatGen ? d.fetch(u, i) : Promise.reject(new Error("heartbeat stopped")))
          const ok = await daemonRequest(d.paths, send, "/v1/_client/heartbeat", "POST")
            .then((r) => r?.ok ?? false)
            .catch(() => false)
          if (!ok && gen === heartbeatGen) await connect().then(refresh).catch((e) => d.log(`gateway restart failed: ${(e as Error).message}`))
          else if (ok) await showBudget(footer)
        })().finally(() => {
          beating = false
        })
      }, d.heartbeatMs ?? 60_000)
    }

    register()

    pi.registerCommand("ufr-logout", {
      description: "Remove your UFR API keys and uni login (also for opencode)",
      handler: async (_args, ctx) => {
        stopHeartbeat()
        await piLogout(keyDeps)
        await rm(d.paths.piModelsCache, { force: true })
        models = []
        register()
        ctx?.ui?.notify?.("UFR keys and uni login removed", "info")
      },
    })

    // The gateway boot session_start began; a request to a UFR model waits for it instead of failing.
    let booting: Promise<void> | null = null

    pi.on("session_start", (_event, ctx) => {
      // Always: a /login later in this session needs it, and each beat checks for keys itself.
      startHeartbeat()
      footer = typeof ctx?.ui?.setStatus === "function" ? ctx.ui : null
      const work = (async () => {
        if (!(await hasKeys())) {
          if (!loginNoticeShown) {
            loginNoticeShown = true
            ctx?.ui?.notify?.("Uni Freiburg: run /login unifreiburg to add your UFR API key", "info")
          }
          return
        }
        try {
          await refresh(await connect())
          await showBudget(footer)
        } catch (e) {
          d.log(`gateway start failed: ${(e as Error).message}`)
        }
      })()
      booting = work.finally(() => {
        if (booting === tracked) booting = null
      })
      const tracked = booting
      d.onBackground?.(work)
    })

    pi.on(
      "before_provider_request",
      async (_event, ctx) => {
        if (!booting || ctx?.model?.provider !== PROVIDER_ID) return undefined
        await Promise.race([booting, Bun.sleep(BOOT_WAIT_MS)])
        return undefined
      },
    )

    pi.on("session_shutdown", () => {
      stopHeartbeat()
      footer?.setStatus(PROVIDER_ID, undefined)
      footer = null
    })

    pi.on("message_end", (event, ctx) => rewriteOverflow(event?.message, ctx?.model?.provider))
  }
}
