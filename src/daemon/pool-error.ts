import { errorResponse, insufficientQuotaResponse } from "../shared/errors"
import type { KeyPool } from "./keypool"

export type PoolFailure = { response: Response; errorType: string }

const localTime = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

/** One key's state as the client reads it: what blocks it and for how long. */
function describeKey(k: ReturnType<KeyPool["availability"]>[number], now: number): string {
  if (k.invalid) return `${k.alias} rejected by UFR (invalid key)`
  if (k.blockedBy === "budget") return `${k.alias} over budget until ${localTime(now + k.blockedForMs)}`
  const seconds = Math.ceil(k.freeInMs / 1000)
  return k.blockedBy === "rate" ? `${k.alias} rate-limited for ${seconds} s` : `${k.alias} at its request limit for ${seconds} s`
}

/**
 * No key could be acquired within keyMaxWait: a pool problem, never evidence about the model
 * (every UFR model shares these keys). The two failures carry different remedies, so they get
 * different shapes: every key over its daily budget is a billing-class `insufficient_quota`
 * (clients switch models and hold the account until the reset), anything else is a plain
 * `key_pool_exhausted` whose Retry-After is the soonest key — never a budget block's 02:00
 * while a rate-limited key frees sooner, which would lock clients out of a usable pool.
 */
export function poolFailure(pool: KeyPool, now: number, keyMaxWaitS: number): PoolFailure {
  const keys = pool.availability()
  const usable = keys.filter((k) => !k.invalid)
  if (usable.length > 0 && usable.every((k) => k.blockedBy === "budget")) {
    const resetMs = Math.min(...usable.map((k) => k.blockedForMs))
    const at = localTime(now + resetMs)
    const message =
      `UFR account budget exhausted: all ${usable.length} keys over their daily budget (${usable.map((k) => k.alias).join(", ")} until ${at}). ` +
      `Every UFR model shares this key pool — another UFR model will not help; resets at ${at} local.`
    return { response: insufficientQuotaResponse(message, resetMs), errorType: "ufr_budget_exhausted" }
  }
  const message =
    `no UFR key free within ${keyMaxWaitS} s: ${keys.map((k) => describeKey(k, now)).join(", ")} (all UFR models share these keys)`
  const retryAfterMs = Math.min(...usable.map((k) => k.freeInMs))
  return { response: errorResponse(429, "key_pool_exhausted", message, retryAfterMs), errorType: "key_pool_exhausted" }
}
