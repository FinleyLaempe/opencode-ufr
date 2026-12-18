function jsonError(status: number, error: Record<string, string>, retryAfterMs?: number): Response {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (retryAfterMs !== undefined && retryAfterMs > 0) headers["retry-after"] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)))
  return new Response(JSON.stringify({ error }), { status, headers })
}

/** OpenAI-format error with a whole-second Retry-After when a wait is known. */
export function errorResponse(status: number, type: string, message: string, retryAfterMs?: number): Response {
  return jsonError(status, { message, type }, retryAfterMs)
}

/**
 * OpenAI's billing-class 429: clients switch to another model at once and hold the account
 * until Retry-After instead of retrying the same model.
 */
export function insufficientQuotaResponse(message: string, retryAfterMs: number): Response {
  return jsonError(429, { message, type: "insufficient_quota", code: "insufficient_quota" }, retryAfterMs)
}
