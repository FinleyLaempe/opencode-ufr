import { describe, expect, test } from "bun:test"
import type { OpencodeStamp } from "../../src/daemon/catalog"
import { PI_COMPAT, type PiModel, type PiOAuth, piProviderConfig, thinkingLevelMap, toPiModel } from "../../src/pi/models"

function stamp(o: { efforts?: string[]; attachment?: boolean; context?: number; output?: number; cost?: OpencodeStamp["cost"] }): OpencodeStamp {
  const s: OpencodeStamp = {
    name: "Test model",
    limit: { context: o.context ?? 128000, output: o.output ?? 16384 },
    tool_call: true,
    attachment: o.attachment ?? false,
    reasoning: (o.efforts ?? []).length > 0,
    efforts: o.efforts ?? [],
    temperature: true,
  }
  if (o.cost) s.cost = o.cost
  return s
}

const oauth: PiOAuth = {
  name: "Uni Freiburg",
  login: async () => ({ access: "t", refresh: "", expires: 0 }),
  refreshToken: async (c) => c,
  getApiKey: (c) => c.access,
}

describe("thinkingLevelMap", () => {
  test("all six efforts map one-to-one, max is unsupported", () => {
    expect(thinkingLevelMap(["none", "minimal", "low", "medium", "high", "xhigh"]))
      .toEqual({ off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null })
  })

  test("none/high only", () => {
    expect(thinkingLevelMap(["none", "high"]))
      .toEqual({ off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null })
  })

  test("a model that cannot turn reasoning off has off = null", () => {
    expect(thinkingLevelMap(["minimal", "low", "medium", "high", "xhigh"]).off).toBeNull()
  })
})

describe("toPiModel", () => {
  test("no efforts → no reasoning and no map", () => {
    const m = toPiModel({ id: "x", opencode: stamp({ efforts: [] }) })
    expect(m.reasoning).toBe(false)
    expect(m.thinkingLevelMap).toBeUndefined()
  })

  test("efforts → reasoning with the mapped levels", () => {
    const m = toPiModel({ id: "x", opencode: stamp({ efforts: ["none", "low", "medium", "xhigh"] }) })
    expect(m.reasoning).toBe(true)
    expect(m.thinkingLevelMap).toEqual({ off: "none", minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null })
  })

  test("vision, limits and prices carry over", () => {
    const m = toPiModel({
      id: "glm-5.3-flash-llmlb",
      opencode: stamp({ attachment: true, context: 200000, output: 32000, cost: { input: 0.1, output: 0.1, cache_read: 0, cache_write: 0.1 } }),
    })
    expect(m).toMatchObject({
      id: "glm-5.3-flash-llmlb",
      name: "Test model",
      input: ["text", "image"],
      contextWindow: 200000,
      maxTokens: 32000,
      cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0.1 },
    })
  })

  test("text-only models take text input only", () => {
    expect(toPiModel({ id: "x", opencode: stamp({}) }).input).toEqual(["text"])
  })

  test("no price → cost marked unknown, never missing (omo reads model.cost on every usage chunk)", () => {
    expect(toPiModel({ id: "x", opencode: stamp({}) }).cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true })
  })

  test("every model carries the conservative compat (omo ignores provider-level compat from extensions)", () => {
    expect(toPiModel({ id: "x", opencode: stamp({}) }).compat).toEqual(PI_COMPAT)
    expect(PI_COMPAT).toMatchObject({ supportsDeveloperRole: false, supportsStore: false, maxTokensField: "max_tokens" })
  })
})

describe("piProviderConfig", () => {
  test("points at the gateway with its token and conservative compat", () => {
    const c = piProviderConfig({ port: 47300, token: "tok", models: [{ id: "x", opencode: stamp({}) }], oauth })
    expect(c).toMatchObject({
      name: "Uni Freiburg",
      baseUrl: "http://127.0.0.1:47300/v1",
      apiKey: "tok",
      api: "openai-completions",
    })
    expect((c.models as PiModel[]).map((m) => m.id)).toEqual(["x"])
    expect(c.oauth).toBe(oauth)
  })

  test("before the gateway ever ran: no models, the gateway's default port, oauth still present", () => {
    const c = piProviderConfig({ port: null, token: null, models: [], oauth })
    expect(c.baseUrl).toBe("http://127.0.0.1:47300/v1")
    expect(c.models).toEqual([])
    expect(c.oauth).toBe(oauth)
  })
})
