import { afterEach, describe, expect, test } from "bun:test"
import type { Transport } from "../../src/daemon/transport"
import { usageOf } from "../../src/daemon/router"
import { startOfUfrDay } from "../../src/shared/time"
import { TEST_MODELS_FILE } from "../support/models"
import { errorOf, routerEnv } from "../support/router-env"

type Env = ReturnType<typeof routerEnv>
let env: Env | null = null
const setup = (o?: Parameters<typeof routerEnv>[0]) => (env = routerEnv(o))
afterEach(() => {
  env?.stop()
  env = null
})

const GLM = "glm-5.2-llmlb"
const GEMMA = "gemma-4-31b-llmlb"
const MISTRAL = "mistral-small-4-llmlb"
/** The fake UFR only accepts the keys it was started with — keep pool and fake in sync. */
const KEYS4 = ["key-a", "key-b", "key-c", "key-d"]

describe("Router, a blocked model", () => {
  test("403 'Model is blocked' is passed through and does not take the key out of the pool", async () => {
    const e = setup({ keys: ["key-a"] })
    e.ufr.blockedModels.add(GEMMA)
    const blocked = await e.chat({ model: GEMMA })
    expect(blocked.status).toBe(403)
    // regression 2026-11-11: this used to mark every key invalid for 10 minutes
    expect((await e.chat({ model: GLM })).status).toBe(200)
    expect(e.keys.snapshot().every((k) => !k.invalid)).toBe(true)
  })
})

describe("Router, reasoning summary", () => {
  const withSummary = () => {
    const file = structuredClone(TEST_MODELS_FILE)
    file.models["glm-5.2-llmlb"] = { ...file.models["glm-5.2-llmlb"], reasoning: { efforts: ["none", "high"], summary: true } }
    return setup({ keys: ["key-a"], models: file })
  }
  test("a model measured to support it gets reasoning_summary auto once an effort is set", async () => {
    const e = withSummary()
    await e.chat({ model: GLM, reasoning_effort: "high" })
    expect(e.ufr.calls[0]!.body.reasoning_summary).toBe("auto")
  })
  test("without an effort nothing is added (UFR returns no summary text then)", async () => {
    const e = withSummary()
    await e.chat({ model: GLM })
    expect(e.ufr.calls[0]!.body.reasoning_summary).toBeUndefined()
  })
  test("not with reasoning_effort none, and a client's own value is kept", async () => {
    const e = withSummary()
    await e.chat({ model: GLM, reasoning_effort: "none" })
    await e.chat({ model: GLM, reasoning_effort: "high", reasoning_summary: "detailed" })
    expect(e.ufr.calls[0]!.body.reasoning_summary).toBeUndefined()
    expect(e.ufr.calls[1]!.body.reasoning_summary).toBe("detailed")
  })
  test("a model without the flag is left alone", async () => {
    const e = setup({ keys: ["key-a"] })
    await e.chat({ model: GLM, reasoning_effort: "high" })
    expect(e.ufr.calls[0]!.body.reasoning_summary).toBeUndefined()
  })
})

describe("usageOf", () => {
  test("reads cached and cache-write tokens in the three spellings seen live", () => {
    const u = (d: object) => usageOf({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: d } })
    expect(u({ cached_tokens: 90 })).toEqual({ prompt: 100, completion: 5, cached: 90, written: 0 })
    expect(u({ cache_write_tokens: 95, cache_creation_tokens: 95 })).toEqual({ prompt: 100, completion: 5, cached: 0, written: 95 }) // OpenAI
    expect(u({ cached_tokens: 0, created_cache_tokens: 64 })).toEqual({ prompt: 100, completion: 5, cached: 0, written: 64 }) // deepseek
  })

  test("a usage without details (e.g. ufr/vision-complex) has no cache tokens", () => {
    expect(usageOf({ usage: { prompt_tokens: 7, completion_tokens: 1 } })).toEqual({ prompt: 7, completion: 1, cached: 0, written: 0 })
    expect(usageOf({})).toBeNull()
  })
})

describe("Router, non-streaming", () => {
  test("answers a request and records its cost", async () => {
    const e = setup()
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).choices[0].message.content).toBe("Hello")
    const row = e.stats.summary(0).byModel[0]!
    expect(row).toMatchObject({ name: GLM, requests: 1, promptTokens: 10, completionTokens: 2 })
    expect(row.costUsd).toBeCloseTo(4.8e-6, 12)
  })

  test("a finished request lands in the live meter with its real usage", async () => {
    const e = setup()
    await (await e.chat({ model: GLM })).json()
    expect(e.meter.sum(60_000)).toEqual({ requests: 1, tokensIn: 10, tokensOut: 2 })
  })

  test("resolves alias spellings before calling UFR", async () => {
    const e = setup()
    await e.chat({ model: "gpt-5.6-llmlb" })
    expect(e.ufr.calls[0]!.model).toBe("openai/gpt-5.6-llmlb")
  })

  test("forwards unknown models unchanged", async () => {
    const e = setup()
    const res = await e.chat({ model: "someones-custom-model" })
    expect(res.status).toBe(200)
    expect(e.ufr.calls[0]!.model).toBe("someones-custom-model")
  })

  test("a request without a model is rejected locally", async () => {
    const e = setup()
    const res = await e.router.handleChat({ messages: [] })
    expect(res.status).toBe(400)
    expect(e.ufr.calls).toHaveLength(0)
  })

  test("a rate-limited key is retried once on another key", async () => {
    const e = setup()
    e.ufr.rateLimitedKeys.add("key-a")
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.map((c) => c.key)[0]).toBe("key-a")
    expect(e.ufr.calls[1]!.key).not.toBe("key-a")
  })

  test("a walled model falls back down its chain", async () => {
    const e = setup()
    e.ufr.walled.add(GLM)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM, GLM, GEMMA])
    expect(e.breakers.get(GLM).consecutive).toBe(1)
  })

  test("never more than four upstream calls per client request", async () => {
    // Four keys: every 429 carries the budget marker (the fake's only 429 body),
    // so each attempt budget-blocks its key until midnight — the attempt cap
    // must be hit before the pool runs dry, which is what this test is about.
    const e = setup({ keys: KEYS4, ufr: { keys: KEYS4 } })
    for (const m of [GLM, GEMMA, MISTRAL]) e.ufr.walled.add(m)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    expect((await errorOf(res)).type).toBe("upstream_rate_limited")
    expect(e.ufr.calls).toHaveLength(4)
  })

  test("the breaker opens after three walled client requests, then UFR is left alone", async () => {
    // Twelve keys: every 429 budget-blocks its key (the fake's only 429 body),
    // and each walled request burns up to maxUpstreamAttempts keys — the pool
    // must outlast the three requests the breaker threshold counts.
    const keys = Array.from({ length: 12 }, (_, i) => `key-${i + 1}`)
    const e = setup({ keys, ufr: { keys } })
    e.ufr.walled.add(MISTRAL)
    for (let i = 0; i < 3; i++) expect((await e.chat({ model: MISTRAL })).status).toBe(429)
    const before = e.ufr.calls.length
    const res = await e.chat({ model: MISTRAL })
    expect(res.status).toBe(429)
    expect((await errorOf(res)).type).toBe("upstream_circuit_open")
    expect(res.headers.get("retry-after")).toBe("30")
    expect(e.ufr.calls.length).toBe(before)
  })

  test("the pool cap rejects locally with Retry-After and no upstream call", async () => {
    const e = setup({ config: { limits: { poolPerHour: 2, poolMaxWaitS: 0 } } })
    await e.chat({ model: GLM })
    await e.chat({ model: GLM })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    expect((await errorOf(res)).type).toBe("upstream_pool_cap")
    expect(res.headers.get("retry-after")).toBe("3600")
    expect(e.ufr.calls).toHaveLength(2)
  })

  test("over the pool cap a request waits for its slot instead of failing", async () => {
    const e = setup({ config: { limits: { poolPerHour: 1, poolMaxWaitS: 3600 } } })
    await e.chat({ model: GLM })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.sleeps).toContain(3_600_000)
  })

  test("releases the pool slot when the client goes away while held", async () => {
    const e = setup({ config: { limits: { poolPerHour: 1, poolMaxWaitS: 3600 } } })
    await e.chat({ model: GLM })
    const ac = new AbortController()
    ac.abort()
    const res = await e.chat({ model: GLM }, ac.signal)
    expect(res.status).toBe(499)
    expect(e.ufr.calls).toHaveLength(1)
    expect(e.pool.inWindow()).toBe(1)
  })

  test("by default a key is paced below UFR's bucket of 20: the 20th request in a window waits", async () => {
    const e = setup({ keys: ["key-a"] })
    for (let i = 0; i < 19; i++) expect((await e.chat({ model: GLM })).status).toBe(200)
    expect(e.sleeps).toEqual([])
    expect((await e.chat({ model: GLM })).status).toBe(200)
    expect(e.sleeps).toHaveLength(1)
    expect(e.sleeps[0]).toBeGreaterThan(0)
    expect(e.ufr.calls).toHaveLength(20)
  })

  test("with every key at its limit, a request waits up to keyMaxWait", async () => {
    const e = setup({ keys: ["key-a"], config: { limits: { keyRpm: 1 } } })
    await e.chat({ model: GLM })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.sleeps).toContain(60_000)
  })

  test("beyond keyMaxWait the pool of keys reports exhausted", async () => {
    const e = setup({ keys: ["key-a"], config: { limits: { keyRpm: 1, keyMaxWaitS: 0 } } })
    await e.chat({ model: GLM })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    expect((await errorOf(res)).type).toBe("key_pool_exhausted")
    expect(res.headers.get("retry-after")).toBe("60")
  })

  test("a budget-marker 429 only suspects the budget; the next one within 15 minutes confirms it", async () => {
    const e = setup({ keys: ["key-a"], config: { limits: { keyMaxWaitS: 0 } } })
    e.ufr.rateLimitedKeys.add("key-a")
    await e.chat({ model: GLM })
    expect(e.keys.snapshot()[0]).toMatchObject({ blockedBy: "rate", budgetSuspect: true, blockedForMs: 60_000 })
    e.clock.advance(60_000)
    await e.chat({ model: GLM })
    expect(e.keys.snapshot()[0]).toMatchObject({ blockedBy: "budget" })
    expect(e.keys.snapshot()[0]!.blockedForMs).toBeGreaterThan(60_000)
  })

  test("a rate-blocked-only pool is a key_pool_exhausted with a per-key message and the short wait", async () => {
    const e = setup({ keys: ["key-a"], ufr: { bucket: 1 }, config: { limits: { keyMaxWaitS: 0 } } })
    expect((await e.chat({ model: GLM })).status).toBe(200)
    const res = await e.chat({ model: GLM }) // key-a's bucket is spent: UFR answers the throttling 429
    expect(res.status).toBe(429)
    const err = await errorOf(res)
    expect(err.type).toBe("key_pool_exhausted")
    expect(err.message).toBe("no UFR key free within 0 s: k1 rate-limited for 60 s (all UFR models share these keys)")
    expect(res.headers.get("retry-after")).toBe("60")
    expect(e.breakers.get(GLM).consecutive).toBe(0)
  })

  test("a budget-dead key is skipped: the healthy key answers and the dead one is marked with its spend", async () => {
    const e = setup({ keys: ["key-a", "key-b"], ufr: { keys: ["key-a", "key-b"] } })
    e.ufr.budgetDeadKeys.add("key-a")
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    // key-a got the one budget call, key-b answered — no second call to key-a.
    expect(e.ufr.calls.map((c) => c.key)).toEqual(["key-a", "key-b"])
    expect(e.keys.snapshot()[0]).toMatchObject({ blockedBy: "budget", budgetSpend: 24.0425389, budgetLimit: 5.0 })
  })

  test("a 422 budget_exceeded key is skipped too (2026-11-13 shape): the healthy key answers", async () => {
    const e = setup({ keys: ["key-a", "key-b"], ufr: { keys: ["key-a", "key-b"] } })
    e.ufr.budget422Keys.add("key-a")
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.map((c) => c.key)).toEqual(["key-a", "key-b"])
    expect(e.keys.snapshot()[0]).toMatchObject({ blockedBy: "budget" })
    // The 422 body carries no Spend/Budget numbers, so none are shown.
    expect(e.keys.snapshot()[0]!.budgetSpend).toBeUndefined()
  })

  test("every key over budget is an insufficient_quota 429 until 02:00, and no model's breaker is struck", async () => {
    const e = setup()
    for (const key of ["key-a", "key-b", "key-c"]) e.ufr.budget422Keys.add(key)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    const body = (await res.json()) as { error: { type: string; code: string; message: string } }
    expect(body.error.type).toBe("insufficient_quota")
    expect(body.error.code).toBe("insufficient_quota")
    expect(body.error.message).toBe(
      "UFR account budget exhausted: all 3 keys over their daily budget (k1, k2, k3 until 02:00). " +
        "Every UFR model shares this key pool — another UFR model will not help; resets at 02:00 local.",
    )
    const untilReset = startOfUfrDay(e.clock.now()) + 24 * 3_600_000 - e.clock.now()
    expect(res.headers.get("retry-after")).toBe(String(Math.ceil(untilReset / 1000)))
    expect(e.breakers.get(GLM).consecutive).toBe(0)
    expect(e.ufr.calls).toHaveLength(3) // no hop to another model on a dead pool
  })

  test("a window-only exhaustion (no 429 at all) names the key's request limit", async () => {
    const e = setup({ keys: ["key-a"], config: { limits: { keyRpm: 1, keyMaxWaitS: 0 } } })
    await e.chat({ model: GLM }) // succeeds; the window is now full without any 429
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    const err = await errorOf(res)
    expect(err.type).toBe("key_pool_exhausted")
    expect(err.message).toContain("k1 at its request limit for 60 s")
  })

  test("incident 2026-12-18: two budget-blocked keys and one bucket-limited key wait out the bucket on the same model", async () => {
    const e = setup({ ufr: { bucket: 1 } })
    e.ufr.budget422Keys.add("key-b")
    e.ufr.budget422Keys.add("key-c")
    expect((await e.chat({ model: GLM })).status).toBe(200) // spends key-a's only bucket slot
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.filter((c) => c.key === "key-a")).toHaveLength(3) // ok, bucket 429, ok after the cooldown
    expect(e.ufr.calls.every((c) => c.model === GLM)).toBe(true) // a key limit does not move the request to another model
    expect(e.sleeps).toContain(60_000)
    expect(e.breakers.get(GLM).consecutive).toBe(0)
    expect(e.keys.snapshot().map((k) => k.blockedBy)).toEqual([null, "budget", "budget"])
  })

  test("beyond keyMaxWait a pool with a rate-limited and budget-blocked keys reports the rate key's wait, not 02:00", async () => {
    const e = setup({ ufr: { bucket: 1 }, config: { limits: { keyMaxWaitS: 0 } } })
    e.ufr.budget422Keys.add("key-b")
    e.ufr.budget422Keys.add("key-c")
    await e.chat({ model: GLM })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    const err = await errorOf(res)
    expect(err.type).toBe("key_pool_exhausted")
    expect(err.message).toMatch(/^no UFR key free within 0 s: k1 rate-limited for 60 s, k2 over budget until \d\d:\d\d, k3 over budget until \d\d:\d\d \(all UFR models share these keys\)$/)
    expect(res.headers.get("retry-after")).toBe("60")
    expect(e.breakers.get(GLM).consecutive).toBe(0)
  })

  test("a model wall without the budget marker still drives the breaker and the fallback chain", async () => {
    const e = setup()
    e.ufr.noDeployments.add(GLM)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM, GLM, GEMMA])
    expect(e.breakers.get(GLM).consecutive).toBe(1)
    expect(e.keys.snapshot().every((k) => k.blockedBy === null)).toBe(true)
  })

  test("an invalid key is marked and the next key is used", async () => {
    const e = setup({ keys: ["wrong", "key-b"] })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.keys.snapshot()[0]!.invalid).toBe(true)
  })

  test("no valid key at all is a 401 no_keys", async () => {
    const e = setup({ keys: ["wrong"] })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(401)
    expect((await errorOf(res)).type).toBe("no_keys")
  })

  test("context overflow returns UFR's own error unless allowPaid", async () => {
    const e = setup()
    e.ufr.contextLimitChars.set(GLM, 5)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("maximum context length")
    expect(e.ufr.calls).toHaveLength(1)
  })

  test("with allowPaid a context overflow hops once to the hub", async () => {
    const e = setup({ config: { allowPaid: true } })
    e.ufr.contextLimitChars.set(GLM, 5)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(200)
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM, "openai/gpt-5.6-llmlb"])
  })

  test("with allowPaid a context overflow does not hop to a hub whose breaker is open", async () => {
    const e = setup({ config: { allowPaid: true } })
    const HUB = "openai/gpt-5.6-llmlb"
    for (let i = 0; i < 3; i++) e.breakers.get(HUB).onRateLimited()
    expect(e.breakers.get(HUB).state()).toBe("open")
    e.ufr.contextLimitChars.set(GLM, 5)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("maximum context length")
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM])
  })

  test("a context overflow on the last allowed attempt does not take the hub's probe", async () => {
    const e = setup({ config: { allowPaid: true, limits: { maxUpstreamAttempts: 1 } } })
    const HUB = "openai/gpt-5.6-llmlb"
    for (let i = 0; i < 3; i++) e.breakers.get(HUB).onRateLimited()
    e.clock.advance(30_000)
    expect(e.breakers.get(HUB).state()).toBe("half_open")
    e.ufr.contextLimitChars.set(GLM, 5)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("maximum context length")
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM])
    expect(e.breakers.get(HUB).allow().allowed).toBe(true)
  })

  test("off the VPN the client gets 503 transport_unreachable naming the VPN", async () => {
    const e = setup()
    e.ufr.vpnPage = true
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(503)
    const err = await errorOf(res)
    expect(err.type).toBe("transport_unreachable")
    expect(err.message).toContain("VPN")
    expect(e.reach.at(-1)).toMatchObject({ ok: false })
  })

  test("a client that disconnects mid-call gets 499 and is recorded", async () => {
    const e = setup()
    e.ufr.delayMs = 300
    const ac = new AbortController()
    const pending = e.chat({ model: GLM }, ac.signal)
    while (e.ufr.calls.length === 0) await Bun.sleep(1) // the upstream call is in flight
    ac.abort()
    const res = await pending
    expect(res.status).toBe(499)
    expect(e.stats.summary(0).byModel[0]!.errors).toBe(1)
  })

  test("a client abort mid-call resolves the half-open probe instead of wedging it", async () => {
    const e = setup()
    for (let i = 0; i < 3; i++) e.breakers.get(GLM).onRateLimited()
    e.clock.advance(30_000)
    expect(e.breakers.get(GLM).state()).toBe("half_open")
    e.ufr.delayMs = 300
    const ac = new AbortController()
    const pending = e.chat({ model: GLM }, ac.signal)
    while (e.ufr.calls.length === 0) await Bun.sleep(1) // the upstream call is in flight
    ac.abort()
    const res = await pending
    expect(res.status).toBe(499)
    expect(e.ufr.calls).toHaveLength(1)
    expect(e.breakers.get(GLM).state()).toBe("half_open")
    expect(e.breakers.get(GLM).level).toBe(0)
    expect(e.breakers.get(GLM).allow().allowed).toBe(true)
  })

  test("a client gone before the first call resolves the half-open probe", async () => {
    const e = setup()
    for (let i = 0; i < 3; i++) e.breakers.get(GLM).onRateLimited()
    e.clock.advance(30_000)
    const ac = new AbortController()
    ac.abort()
    const res = await e.chat({ model: GLM }, ac.signal)
    expect(res.status).toBe(499)
    expect(e.ufr.calls).toHaveLength(0)
    expect(e.breakers.get(GLM).state()).toBe("half_open")
    expect(e.breakers.get(GLM).allow().allowed).toBe(true)
  })

  test("a call that fails without a client abort is a 503, not client_closed", async () => {
    const broken: Transport = {
      name: "broken",
      fetch: async () =>
        new Response(new ReadableStream({ start: (c) => c.error(new Error("connection reset mid-body")) }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    }
    const e = setup({ transport: broken })
    for (let i = 0; i < 3; i++) e.breakers.get(GLM).onRateLimited()
    e.clock.advance(30_000)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(503)
    const err = await errorOf(res)
    expect(err.type).toBe("transport_unreachable")
    expect(err.message).toContain("connection reset mid-body")
    expect(e.breakers.get(GLM).allow().allowed).toBe(true)
  })

  test("a local rejection does not escalate a half-open breaker", async () => {
    const e = setup({ config: { limits: { poolPerHour: 1, poolMaxWaitS: 0 } } })
    e.breakers.get(GLM).onRateLimited()
    e.breakers.get(GLM).onRateLimited()
    e.breakers.get(GLM).onRateLimited()
    e.clock.advance(30_000)
    await e.chat({ model: GEMMA })
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    expect((await errorOf(res)).type).toBe("upstream_pool_cap")
    expect(e.breakers.get(GLM).state()).toBe("half_open")
    expect(e.breakers.get(GLM).level).toBe(0)
    expect(e.breakers.get(GLM).allow().allowed).toBe(true)
  })

  test("at the attempt cap the failure is recorded under the last model called", async () => {
    // Four keys — the attempt cap, not a drained pool, must end this request
    // (each walled 429 budget-blocks its key; see "never more than four").
    const e = setup({ keys: KEYS4, ufr: { keys: KEYS4 } })
    for (const m of [GLM, GEMMA, MISTRAL]) e.ufr.walled.add(m)
    const res = await e.chat({ model: GLM })
    expect(res.status).toBe(429)
    expect(e.ufr.calls.map((c) => c.model)).toEqual([GLM, GLM, GEMMA, GEMMA])
    const byModel = e.stats.summary(0).byModel
    expect(byModel.find((r) => r.name === GEMMA)).toBeDefined()
    expect(byModel.find((r) => r.name === MISTRAL)).toBeUndefined()
    expect(e.breakers.get(MISTRAL).state()).toBe("closed")
  })
})
