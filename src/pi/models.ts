/**
 * Maps the gateway's model list onto omo's (senpi's) provider config. Pure:
 * no I/O, so the mapping is tested without omo.
 */

import type { GatewayModel } from "../shared/daemon-client"

export const PROVIDER_ID = "unifreiburg"
export const PROVIDER_NAME = "Uni Freiburg"

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

export type PiModel = {
  id: string
  name: string
  reasoning: boolean
  thinkingLevelMap?: Record<ThinkingLevel, string | null>
  input: ("text" | "image")[]
  contextWindow: number
  maxTokens: number
  /** Always present: omo reads model.cost on every usage chunk and does not fill in a missing one for extension models. */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; unknown?: true }
  /** Per model: omo ignores provider-level compat for extension-registered providers. */
  compat: typeof PI_COMPAT
}

/** The gateway's default port; once it has started, config.port keeps the one it took. */
export const DEFAULT_GATEWAY_PORT = 47300

/** senpi's own shape for "price unknown": shown as unknown, not $0. */
export const UNKNOWN_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true } as const

/** What omo stores in its auth.json after /login — only the gateway token, never a UFR key. */
export type OAuthCredentials = { access: string; refresh: string; expires: number }

export type PiOAuth = {
  name: string
  login(cb: any): Promise<OAuthCredentials>
  refreshToken(c: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials>
  getApiKey(c: OAuthCredentials): string
}

/**
 * The gateway forwards every request field to UFR's LiteLLM, and some backends
 * (Mistral) answer 422 to parameters they don't know — keep senpi's extras off.
 */
export const PI_COMPAT = {
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  supportsStrictMode: false,
} as const

/** omo's thinking levels → the reasoning_effort values a model accepts (measured, models.json). */
export function thinkingLevelMap(efforts: string[]): Record<ThinkingLevel, string | null> {
  const map = {} as Record<ThinkingLevel, string | null>
  for (const level of THINKING_LEVELS) {
    const value = level === "off" ? "none" : level
    map[level] = level !== "max" && efforts.includes(value) ? value : null
  }
  return map
}

export function toPiModel(m: GatewayModel): PiModel {
  const s = m.opencode
  const efforts = s.efforts ?? []
  const out: PiModel = {
    id: m.id,
    name: s.name,
    reasoning: efforts.length > 0,
    input: s.attachment ? ["text", "image"] : ["text"],
    contextWindow: s.limit.context,
    maxTokens: s.limit.output,
    cost: s.cost
      ? { input: s.cost.input, output: s.cost.output, cacheRead: s.cost.cache_read, cacheWrite: s.cost.cache_write }
      : { ...UNKNOWN_COST },
    compat: PI_COMPAT,
  }
  if (efforts.length > 0) out.thinkingLevelMap = thinkingLevelMap(efforts)
  return out
}

export function piProviderConfig(o: {
  port: number | null
  token: string | null
  models: GatewayModel[]
  oauth: PiOAuth
}): Record<string, unknown> {
  return {
    name: PROVIDER_NAME,
    // Before the gateway ever ran there is no port yet: it takes the default one on its first start.
    baseUrl: `http://127.0.0.1:${o.port ?? DEFAULT_GATEWAY_PORT}/v1`,
    apiKey: o.token ?? "login-required",
    api: "openai-completions",
    models: o.models.map(toPiModel),
    oauth: o.oauth,
  }
}
