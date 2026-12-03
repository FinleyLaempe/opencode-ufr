import { afterEach, describe, expect, test } from "bun:test"
import type { OpencodeStamp } from "../../src/daemon/catalog"
import type { Conn } from "../../src/plugin/ensure-daemon"
import { createExtension, type PiApi, readModelCache, rewriteOverflow, writeModelCache } from "../../src/pi/extension"
import { daemonEnv } from "../support/daemon-env"

let env: Awaited<ReturnType<typeof daemonEnv>> | null = null
afterEach(async () => {
  await env?.cleanup()
  env = null
})

const stamp: OpencodeStamp = {
  name: "Cached model",
  limit: { context: 128000, output: 16384 },
  tool_call: true,
  attachment: false,
  reasoning: false,
  efforts: [],
  temperature: true,
}

function fakePi() {
  const providers: [string, Record<string, any>][] = []
  const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>()
  const handlers = new Map<string, (event: any, ctx: any) => unknown>()
  const api: PiApi = {
    registerProvider: (id, config) => providers.push([id, config]),
    registerCommand: (name, o) => commands.set(name, o),
    on: (event, handler) => handlers.set(event, handler),
  }
  const last = () => providers.at(-1)![1]
  const ids = () => (last().models as { id: string }[]).map((m) => m.id)
  return { api, providers, commands, handlers, last, ids }
}

/** Deps around a daemonEnv: connect starts (once) the in-process daemon and counts calls. */
function deps(e: NonNullable<typeof env>, o: { heartbeatMs?: number } = {}) {
  let conn: Conn | null = null
  let connectCalls = 0
  let background: Promise<void> = Promise.resolve()
  let heartbeats = 0
  const notified: string[] = []
  const d = {
    paths: e.paths,
    secrets: e.secrets,
    fetch: (u: string, i?: RequestInit) => {
      if (u.includes("/v1/_client/heartbeat")) heartbeats++
      return fetch(u, i)
    },
    log: () => {},
    connect: async () => {
      connectCalls++
      if (!conn) {
        const r = await e.start()
        conn = { port: r.port, token: r.token }
      }
      return conn
    },
    heartbeatMs: o.heartbeatMs,
    onBackground: (p: Promise<void>) => {
      background = p
    },
  }
  const ctx = { ui: { notify: (m: string) => notified.push(m) } }
  return {
    d,
    ctx,
    notified,
    connectCalls: () => connectCalls,
    heartbeats: () => heartbeats,
    background: () => background,
  }
}

describe("omo extension: registration", () => {
  test("registers unifreiburg from a running gateway at load, without spawning", async () => {
    env = await daemonEnv()
    const running = await env.start()
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    expect(t.connectCalls()).toBe(0)
    expect(pi.providers.at(-1)![0]).toBe("unifreiburg")
    expect(pi.last()).toMatchObject({ baseUrl: `http://127.0.0.1:${running.port}/v1`, apiKey: running.token })
    expect(pi.ids()).toContain("glm-5.2-llmlb")
    expect(pi.ids()).not.toContain("hidden-model-llmlb")
    expect((await readModelCache(env.paths)).map((m) => m.id)).toEqual(pi.ids())
  })

  test("with no gateway running, registers from the cache without starting one", async () => {
    env = await daemonEnv()
    await writeModelCache(env.paths, [{ id: "cached-model", opencode: stamp }])
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    expect(t.connectCalls()).toBe(0)
    expect(pi.ids()).toEqual(["cached-model"])
  })

  test("a corrupt cache counts as no cache", async () => {
    env = await daemonEnv()
    await Bun.write(env.paths.piModelsCache, "{")
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    expect(pi.last().models).toEqual([])
    expect(pi.last().oauth).toBeDefined()
  })

  test("session_start boots the gateway and registers the models when there was no cache", async () => {
    env = await daemonEnv()
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    expect(pi.last().models).toEqual([])
    await pi.handlers.get("session_start")!({ reason: "startup" }, t.ctx)
    await t.background()
    expect(t.connectCalls()).toBe(1)
    expect(pi.ids()).toContain("glm-5.2-llmlb")
    expect((await readModelCache(env.paths)).length).toBeGreaterThan(0)
    await pi.handlers.get("session_shutdown")!({}, t.ctx)
  })

  test("an empty list from the gateway never replaces registered models or the cache", async () => {
    env = await daemonEnv()
    env.ufr.vpnPage = true // the gateway lists no models
    await writeModelCache(env.paths, [{ id: "cached-model", opencode: stamp }])
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    await pi.handlers.get("session_start")!({ reason: "startup" }, t.ctx)
    await t.background()
    expect(t.connectCalls()).toBe(1)
    expect(pi.ids()).toEqual(["cached-model"])
    expect((await readModelCache(env.paths)).map((m) => m.id)).toEqual(["cached-model"])
    await pi.handlers.get("session_shutdown")!({}, t.ctx)
  })

  test("no keys → session_start asks for /login and starts nothing", async () => {
    env = await daemonEnv({ keys: {} })
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    await pi.handlers.get("session_start")!({ reason: "startup" }, t.ctx)
    await t.background()
    expect(t.notified.join("\n")).toContain("/login unifreiburg")
    expect(t.connectCalls()).toBe(0)
  })

  test("session_shutdown stops the heartbeat", async () => {
    env = await daemonEnv()
    await env.start()
    const t = deps(env, { heartbeatMs: 20 })
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    await pi.handlers.get("session_start")!({ reason: "startup" }, t.ctx)
    await t.background()
    await Bun.sleep(120)
    expect(t.heartbeats()).toBeGreaterThan(0)
    await pi.handlers.get("session_shutdown")!({}, t.ctx)
    const after = t.heartbeats()
    await Bun.sleep(120)
    expect(t.heartbeats()).toBe(after)
  })
})

describe("omo extension: login and logout", () => {
  test("/ufr-logout wipes the keys and re-registers with no models", async () => {
    env = await daemonEnv()
    await writeModelCache(env.paths, [{ id: "cached-model", opencode: stamp }])
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    await pi.commands.get("ufr-logout")!.handler("", t.ctx)
    expect(await env.secrets.get("main")).toBeNull()
    expect(pi.last().models).toEqual([])
    expect(await readModelCache(env.paths)).toEqual([])
    expect(t.notified.join("\n")).toContain("removed")
  })

  test("getApiKey returns the current gateway token", async () => {
    env = await daemonEnv()
    const t = deps(env)
    const pi = fakePi()
    await createExtension(t.d)(pi.api)
    const oauth = pi.last().oauth
    await Bun.write(env.paths.tokenFile, "fresh-token")
    expect(oauth.getApiKey({ access: "old", refresh: "", expires: 0 })).toBe("fresh-token")
  })
})

describe("rewriteOverflow", () => {
  const msg = (errorMessage: string, provider = "unifreiburg") => ({ role: "assistant", stopReason: "error", provider, errorMessage })

  test("rewrites a unifreiburg context error", () => {
    expect(rewriteOverflow(msg("This model's maximum context length is 131072 tokens."))!.message.errorMessage)
      .toBe("context_length_exceeded: This model's maximum context length is 131072 tokens.")
  })

  test("uses the session's model provider when the message names none", () => {
    const m = { role: "assistant", stopReason: "error", errorMessage: "maximum context length is 8k" }
    expect(rewriteOverflow(m, "unifreiburg")).toBeDefined()
    expect(rewriteOverflow(m, "openai")).toBeUndefined()
  })

  test("leaves rate-limit and budget errors alone", () => {
    expect(rewriteOverflow(msg("UFR rate-limited glm; gave up after 6 upstream calls"))).toBeUndefined()
    expect(rewriteOverflow(msg("budget_exceeded"))).toBeUndefined()
  })

  test("leaves other providers alone", () => {
    expect(rewriteOverflow(msg("maximum context length is 8k", "openai"))).toBeUndefined()
  })

  test("is idempotent", () => {
    expect(rewriteOverflow(msg("context_length_exceeded: maximum context length"))).toBeUndefined()
  })

  test("ignores non-error and non-assistant messages", () => {
    expect(rewriteOverflow({ ...msg("maximum context length"), stopReason: "stop" })).toBeUndefined()
    expect(rewriteOverflow({ ...msg("maximum context length"), role: "user" })).toBeUndefined()
  })
})
