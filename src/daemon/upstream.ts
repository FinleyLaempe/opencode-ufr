import { VPN_MESSAGE, isVpnPage } from "../shared/vpn"
import type { Transport } from "./transport"

export type UpstreamResult =
  | { kind: "ok"; response: Response }
  | { kind: "rate_limited"; status: number; body: string }
  /** UFR's per-key bucket (429 `throttling_error` for an end_user) — a key limit, never a model wall. */
  | { kind: "key_rate_limited"; status: 429; body: string; retryAfterMs?: number }
  | { kind: "budget_exhausted"; status: number; body: string; spend?: number; limit?: number }
  | { kind: "context_overflow"; status: number; body: string }
  | { kind: "auth_invalid"; status: number; body: string }
  | { kind: "unreachable"; message: string }
  | { kind: "error"; status: number; body: string; contentType: string }

/** Rate-limit, throttling and budget wording — never a context overflow, even when it mentions tokens. */
export const NOT_CONTEXT_RE = /rate.?limit|429|throttl|budget|quota|per minute|tokens per min/i
export const CONTEXT_RE = /maximum context length|max input tokens|context length|context window|too many tokens|prompt is too long/i

/** UFR's budget body names the numbers: `... Spend=24.0425389, Budget=5.0`. */
const BUDGET_RE = /Spend=([0-9.]+),\s*Budget=([0-9.]+)/

/** One call to UFR. Throws only if the caller's own signal aborted. */
export async function callUpstream(o: {
  transport: Transport
  baseUrl: string
  key: string
  body: unknown
  timeoutMs: number
  signal?: AbortSignal
  stream: boolean
}): Promise<UpstreamResult> {
  // The timeout guards time-to-first-byte: it aborts only until UFR answers
  // with response headers, then is cleared so a long SSE body can stream well
  // past it — a stream longer than requestTimeoutS must not be killed
  // mid-generation (the client's own signal still aborts via the composed
  // signal). Non-streaming calls keep the whole-request guarantee in practice:
  // UFR sends its JSON body immediately after the headers, so a slow generation
  // stalls the headers too; a body stalling after that is the caller's signal's
  // job (it composes into the same signal).
  const ttfb = new AbortController()
  const signal = o.signal ? AbortSignal.any([o.signal, ttfb.signal]) : ttfb.signal
  const timer = setTimeout(() => ttfb.abort(), o.timeoutMs)
  let res: Response
  try {
    res = await o.transport.fetch(`${o.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${o.key}`,
        "Content-Type": "application/json",
        Accept: o.stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(o.body),
      signal,
      redirect: "manual",
    })
  } catch (e) {
    clearTimeout(timer)
    if (o.signal?.aborted) throw e
    if (ttfb.signal.aborted) {
      const message = `UFR did not answer within ${Math.round(o.timeoutMs / 1000)} s`
      return {
        kind: "error",
        status: 504,
        body: JSON.stringify({ error: { message, type: "upstream_timeout", code: 504 } }),
        contentType: "application/json",
      }
    }
    return { kind: "unreachable", message: `cannot reach UFR (${(e as Error).message}) — are you connected to the uni VPN?` }
  }
  clearTimeout(timer) // headers are in — the body may now stream indefinitely
  const type = res.headers.get("content-type") ?? ""
  if (res.status >= 300 && res.status < 400) {
    // Not proof of the VPN wall (ruling R12): only UFR's HTML page below is.
    await res.body?.cancel()
    return { kind: "unreachable", message: `UFR answered with a redirect (HTTP ${res.status}) instead of JSON` }
  }
  if (type.includes("text/html")) {
    const html = await res.text()
    if (isVpnPage(html)) return { kind: "unreachable", message: VPN_MESSAGE }
    // Off the VPN, UFR's front proxy answers small requests with the VPN page and anything over
    // 1 MiB with an HTML 413 (measured 2026-11-10) — so a 413 means "not connected", not "too large".
    const hint = res.status === 413 ? " — the VPN wall rejects bodies over 1 MiB this way, so the uni VPN is most likely not connected" : ""
    return { kind: "unreachable", message: `UFR answered with an HTML page (HTTP ${res.status}) instead of JSON${hint}` }
  }
  if (res.ok) return { kind: "ok", response: res }
  const body = await res.text()
  // The daily-budget error has changed shape three times: a 429 text/plain carrying the
  // `budget_exceeded` marker (2026-09-28), a 400 `ExceededBudget` detail with the
  // Spend/Budget numbers (2026-10-07), and since 2026-11-13 a 422 whose JSON error.type
  // carries `budget_exceeded` (no numbers anymore). The marker in the body is the stable
  // tell and wins over every status-based rule — except that a 429 keeps its rate_limited
  // handling (the breaker reads UFR's walls there, and the router budget-blocks a
  // marker-carrying 429 itself).
  if (body.includes("ExceededBudget") || (res.status !== 429 && body.includes("budget_exceeded"))) {
    const m = BUDGET_RE.exec(body)
    return { kind: "budget_exhausted", status: res.status, body, spend: m?.[1] ? Number(m[1]) : undefined, limit: m?.[2] ? Number(m[2]) : undefined }
  }
  if (res.status === 429) {
    if (body.includes("throttling_error") && (body.includes("end_user") || body.includes("Limit type: requests"))) {
      const seconds = Number(res.headers.get("retry-after"))
      return { kind: "key_rate_limited", status: 429, body, retryAfterMs: seconds > 0 ? seconds * 1000 : undefined }
    }
    return { kind: "rate_limited", status: 429, body }
  }
  // UFR blocks single models with `403 litellm.PermissionDeniedError: Model is blocked` (seen 2026-11-11 on
  // gemma-4-12b). That says nothing about the key: treating it as auth_invalid took every key out of the
  // pool for 10 minutes and killed all other models with it.
  if (res.status === 403 && /Model is blocked|PermissionDeniedError/i.test(body) && /blocked/i.test(body)) {
    return { kind: "error", status: res.status, body, contentType: type || "application/json" }
  }
  if (res.status === 401 || res.status === 403) return { kind: "auth_invalid", status: res.status, body }
  if ((res.status === 400 || res.status === 413) && CONTEXT_RE.test(body)) return { kind: "context_overflow", status: res.status, body }
  return { kind: "error", status: res.status, body, contentType: type || "application/json" }
}
