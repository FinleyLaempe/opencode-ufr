import { afterEach, describe, expect, test } from "bun:test"
import { loadConfig } from "../../src/shared/config"
import { readKeysOwner, writeKeysOwner } from "../../src/shared/keys-owner"
import { currentToken, FAR_FUTURE_MS, type KeyDeps, type LoginCallbacks, piLogin, piLogout } from "../../src/pi/login"
import { daemonEnv } from "../support/daemon-env"

let env: Awaited<ReturnType<typeof daemonEnv>> | null = null
afterEach(async () => {
  await env?.cleanup()
  env = null
})

type Prompt = { message: string; type?: string; placeholder?: string }

/** Scripted omo login callbacks: answers in order, records every prompt and progress line. */
function script(answers: string[]) {
  const prompts: Prompt[] = []
  const progress: string[] = []
  const cb: LoginCallbacks = {
    onPrompt: async (p) => {
      prompts.push(p)
      return answers[prompts.length - 1] ?? ""
    },
    onProgress: (m) => progress.push(m),
  }
  return { cb, prompts, progress }
}

async function setup(o: { models?: number } = {}) {
  env = await daemonEnv({ keys: {} })
  const e = env
  let token = ""
  let conns = 0
  const deps: KeyDeps = {
    paths: e.paths,
    secrets: e.secrets,
    fetch: (u, i) => fetch(u, i),
    log: () => {},
    connect: async () => {
      conns++
      const d = await e.start()
      token = d.token
      return { port: d.port, token: d.token }
    },
    refresh: async () => o.models ?? 3,
  }
  return { deps, token: () => token, conns: () => conns }
}

describe("piLogin", () => {
  test("stores keys and the uni login like /connect and returns only the gateway token", async () => {
    const { deps, token } = await setup()
    const s = script(["sk-a, sk-b", "xx0000@uni-freiburg.de", "pw"])
    const creds = await piLogin(s.cb, deps)
    expect(await env!.secrets.get("key1")).toBe("sk-a")
    expect(await env!.secrets.get("key2")).toBe("sk-b")
    expect(await env!.secrets.get("vpn-login")).toBe("xx0000@uni-freiburg.de")
    expect(await env!.secrets.get("vpn-pass")).toBe("pw")
    expect((await loadConfig(env!.paths.configFile)).keys).toEqual(["key1", "key2"])
    expect(creds).toEqual({ access: token(), refresh: "", expires: FAR_FUTURE_MS })
    expect(JSON.stringify(creds)).not.toContain("sk-a")
    expect((await readKeysOwner(env!.paths))!.setBy).toBe("omo")
  })

  test("key and password prompts are secret, the login prompt is not", async () => {
    const { deps } = await setup()
    const s = script(["sk-a", "xx0000@uni-freiburg.de", "pw"])
    await piLogin(s.cb, deps)
    expect(s.prompts.map((p) => p.type)).toEqual(["secret", "text", "secret"])
    expect(s.prompts[1]!.placeholder).toBe("xx0000@uni-freiburg.de")
  })

  test("an empty login skips the password prompt and stores no login", async () => {
    const { deps } = await setup()
    const s = script(["sk-a", ""])
    await piLogin(s.cb, deps)
    expect(s.prompts).toHaveLength(2)
    expect(await env!.secrets.get("vpn-login")).toBeNull()
    expect(await env!.secrets.get("key1")).toBe("sk-a")
  })

  test("keeps opencode's signature in the marker", async () => {
    const { deps } = await setup()
    await writeKeysOwner(env!.paths, { setBy: "opencode", opencodeSig: "abc" })
    await piLogin(script(["sk-a", ""]).cb, deps)
    expect(await readKeysOwner(env!.paths)).toEqual({ setBy: "omo", opencodeSig: "abc" })
  })

  test("a malformed login rejects, stores nothing and leaves the marker alone", async () => {
    const { deps, conns } = await setup()
    await expect(piLogin(script(["sk-a", "not-a-login", "pw"]).cb, deps)).rejects.toThrow(/does not look like a uni login/)
    expect(await env!.secrets.get("key1")).toBeNull()
    expect(await readKeysOwner(env!.paths)).toBeNull()
    expect(conns()).toBe(0)
  })

  test("an empty key rejects with 'no keys given'", async () => {
    const { deps } = await setup()
    await expect(piLogin(script(["  ", ""]).cb, deps)).rejects.toThrow(/no keys given/)
    expect(await readKeysOwner(env!.paths)).toBeNull()
  })

  test("zero models after login reports progress instead of failing", async () => {
    const { deps } = await setup({ models: 0 })
    const s = script(["sk-a", ""])
    const creds = await piLogin(s.cb, deps)
    expect(creds.access.length).toBeGreaterThan(0)
    expect(s.progress.join("\n")).toContain("No UFR models yet")
  })
})

describe("piLogin: key change on a running gateway", () => {
  test("the old gateway is gone before the new one is reached", async () => {
    env = await daemonEnv({ keys: {} })
    const e = env
    const old = await e.start()
    let oldAliveAtConnect = true
    const deps: KeyDeps = {
      paths: e.paths,
      secrets: e.secrets,
      fetch: (u, i) => fetch(u, i),
      log: () => {},
      connect: async () => {
        oldAliveAtConnect = await fetch(`http://127.0.0.1:${old.port}/health`).then((r) => r.ok).catch(() => false)
        const d = await e.start()
        return { port: d.port, token: d.token }
      },
      refresh: async () => 1,
    }
    await piLogin(script(["sk-new", ""]).cb, deps)
    expect(oldAliveAtConnect).toBe(false)
  })
})

describe("piLogout", () => {
  test("wipes keys, login and config and keeps opencode's signature", async () => {
    const { deps } = await setup()
    await piLogin(script(["sk-a", "xx0000@uni-freiburg.de", "pw"]).cb, deps)
    await writeKeysOwner(env!.paths, { setBy: "opencode", opencodeSig: "abc" })
    await piLogout(deps)
    expect(await env!.secrets.get("key1")).toBeNull()
    expect(await env!.secrets.get("vpn-login")).toBeNull()
    expect((await loadConfig(env!.paths.configFile)).keys).toEqual([])
    expect(await readKeysOwner(env!.paths)).toEqual({ setBy: "omo", opencodeSig: "abc" })
  })
})

describe("currentToken", () => {
  test("reads the token file and falls back when missing", async () => {
    env = await daemonEnv({ keys: {} })
    expect(currentToken(env.paths, "fb")).toBe("fb")
    await Bun.write(env.paths.tokenFile, "tok\n")
    expect(currentToken(env.paths, "fb")).toBe("tok")
  })
})
