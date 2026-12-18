import { UFR_RAW_MODELS } from "./models"

/** UFR's real 429 body (2026-09-28), served as text/plain like UFR does. */
export const BUDGET_BODY = JSON.stringify(
  {
    error: {
      message:
        "You have exceeded your daily budget, or are sending too many requests per minute! \n For extended access to our frontier models please contact ki@rz.uni-freiburg.de.",
      type: "budget_exceeded",
      code: 429,
    },
  },
  null,
  4,
)

/** UFR's real budget error (2026-10-07): 400 application/json with the parsed numbers in the detail. Budget=5.0 since 2026-12-02 (was 20.0). */
export const EXCEEDED_BUDGET_BODY =
  '{"detail":"ExceededBudget: End User=a70e838a-71a2-482e-a7c4-3e1fee7ad814 over budget. Spend=24.0425389, Budget=5.0"}'

/** UFR's real budget error (2026-11-13): 422 application/json, the marker moved to error.type, no numbers. */
export const BUDGET_422_BODY = JSON.stringify({
  error: {
    message:
      "You have exceeded your daily budget, or are sending too many requests per minute! For extended access to our frontier models please contact ki@rz.uni-freiburg.de. ",
    type: "budget_exceeded",
    param: null,
    code: "422",
  },
})

/** UFR's real per-key bucket 429 (2026-12-18): JSON `throttling_error`, no budget marker (Retry-After: 60 seen on the same body 2026-11-09). */
export const THROTTLING_BODY = JSON.stringify({
  error: {
    message:
      "Rate limit exceeded for end_user: a70e838a-71a2-482e-a7c4-3e1fee7ad814. Limit type: requests. Current limit: 20, Remaining: 0. Limit resets at: 2026-12-18 23:05:56 UTC",
    type: "throttling_error",
  },
})

/** What UFR serves on every path when the caller is not on the VPN — with HTTP 200. */
export const VPN_PAGE =
  '<!DOCTYPE html><html lang="de"><head><title>Zugriff eingeschränkt | VPN erforderlich | Open WebUI</title></head><body>VPN</body></html>'

/** bucket: requests per key per windowMs before a 429; default 20 like UFR, 0 = unlimited. now: the bucket's clock, so a test that fakes the router's clock moves the bucket with it. */
export type FakeUfrOptions = { keys?: string[]; bucket?: number; windowMs?: number; models?: unknown[]; now?: () => number }
export type FakeCall = { key: string; model: string; stream: boolean; body: Record<string, any>; at: number; aborted: boolean }

const text429 = () => new Response(BUDGET_BODY, { status: 429, headers: { "content-type": "text/plain; charset=utf-8" } })

/** A model-level 429 without the budget marker (qwen3.5-9b, 2026-11-11): text/plain, no JSON, no Retry-After. */
const noDeployments429 = () =>
  new Response("litellm.RateLimitError: No deployments available for selected model", { status: 429, headers: { "content-type": "text/plain; charset=utf-8" } })

const bucket429 = () =>
  new Response(THROTTLING_BODY, { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } })

/** The real 2026-10-07 daily-budget error: 400 application/json, `detail` carries the marker and numbers. */
const budget400 = () => new Response(EXCEEDED_BUDGET_BODY, { status: 400, headers: { "content-type": "application/json" } })

/** The real 2026-11-13 daily-budget error: 422 application/json, `error.type` carries the marker, no numbers. */
const budget422 = () => new Response(BUDGET_422_BODY, { status: 422, headers: { "content-type": "application/json" } })

/** A local stand-in for openwebui.uni-freiburg.de/api with UFR's measured behaviour. */
export class FakeUfr {
  calls: FakeCall[] = []
  walled = new Set<string>()
  /** Models answering 429 "No deployments available" (no budget marker) on every call. */
  noDeployments = new Set<string>()
  /** Models UFR blocks with `403 litellm.PermissionDeniedError: Model is blocked` (gemma-4-12b, 2026-11-11) — says nothing about the key. */
  blockedModels = new Set<string>()
  rateLimitedKeys = new Set<string>()
  /** Keys over their daily budget: served the real 400 ExceededBudget body before any bucket check. */
  budgetDeadKeys = new Set<string>()
  /** Keys over their daily budget as UFR answers since 2026-11-13: a 422 whose error.type carries the marker. */
  budget422Keys = new Set<string>()
  contextLimitChars = new Map<string, number>()
  reasoningOnly = new Set<string>()
  /** When > 0, usage reports this many prompt tokens as cached (prompt_tokens_details.cached_tokens), as UFR does since 2026-11-09. */
  cachedTokens = 0
  /** Models in this set answer normally on their first call, then are walled (429) on every call after. */
  wallAfterFirst = new Set<string>()
  errorModels = new Map<string, number>()
  delayMs = 0
  streamChunkDelayMs = 0
  /**
   * When > 0, an SSE stream delivers that many bytes and then dies mid-generation.
   * Bun's HTTP layer swallows serve-side ReadableStream errors (the client sees a
   * clean EOF), so the death is an abrupt connection teardown — what a dropped
   * UFR connection looks like on the wire.
   */
  failStreamAfterBytes = 0
  vpnPage = false
  private readonly admissions = new Map<string, number[]>()
  private server!: ReturnType<typeof Bun.serve>

  private constructor(private readonly o: Required<FakeUfrOptions>) {}

  static start(o: FakeUfrOptions = {}): FakeUfr {
    const f = new FakeUfr({
      keys: o.keys ?? ["key-a", "key-b", "key-c"],
      bucket: o.bucket ?? 20, // UFR enforces 20/min per key again (2026-12-18); pass 0 for no bucket
      windowMs: o.windowMs ?? 60_000,
      models: o.models ?? UFR_RAW_MODELS,
      now: o.now ?? Date.now,
    })
    f.server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (req) => f.handle(req) })
    return f
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}/api`
  }

  stop(): void {
    this.server.stop(true)
  }

  callsFor(model: string): FakeCall[] {
    return this.calls.filter((c) => c.model === model)
  }

  private async handle(req: Request): Promise<Response> {
    if (this.vpnPage) return new Response(VPN_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } })
    const url = new URL(req.url)
    const key = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "")
    if (!this.o.keys.includes(key)) return Response.json({ detail: "Invalid API key" }, { status: 401 })
    if (req.method === "GET" && url.pathname === "/api/models") return Response.json({ data: this.o.models })
    if (req.method !== "POST" || url.pathname !== "/api/chat/completions") return new Response("not found", { status: 404 })

    let body: Record<string, any>
    try {
      body = (await req.json()) as Record<string, any>
    } catch {
      // malformed JSON: answer like upstream's error shape instead of crashing Bun.serve
      return Response.json({ error: { message: "Invalid JSON body", code: 400 } }, { status: 400 })
    }
    const priorCallsToModel = this.calls.filter((c) => c.model === String(body.model)).length
    const call: FakeCall = { key, model: String(body.model), stream: body.stream === true, body, at: this.o.now(), aborted: false }
    this.calls.push(call)
    req.signal.addEventListener("abort", () => {
      call.aborted = true
    })

    if (this.blockedModels.has(call.model)) {
      return Response.json({ error: { message: "litellm.PermissionDeniedError: Model is blocked", type: "throttling_error", code: "403" } }, { status: 403 })
    }
    const walledNow = this.walled.has(call.model) || (this.wallAfterFirst.has(call.model) && priorCallsToModel >= 1)
    if (this.budgetDeadKeys.has(key)) return budget400() // before the bucket check: a dead key stays dead
    if (this.budget422Keys.has(key)) return budget422() // ditto, the 2026-11-13 shape
    if (this.noDeployments.has(call.model)) return noDeployments429()
    if (this.rateLimitedKeys.has(key) || walledNow) return text429()
    const now = this.o.now()
    const recent = (this.admissions.get(key) ?? []).filter((t) => t > now - this.o.windowMs)
    if (this.o.bucket > 0 && recent.length >= this.o.bucket) {
      this.admissions.set(key, recent) // rejected requests do not count
      return bucket429()
    }
    recent.push(now)
    this.admissions.set(key, recent)

    const status = this.errorModels.get(call.model)
    if (status) return Response.json({ error: { message: `fake ${status}`, code: status } }, { status })
    const limit = this.contextLimitChars.get(call.model)
    if (limit !== undefined && JSON.stringify(body.messages).length > limit) {
      return Response.json(
        { error: { message: `This model's maximum context length is ${limit} tokens.`, type: "BadRequestError", code: 400 } },
        { status: 400 },
      )
    }
    if (this.delayMs) await Bun.sleep(this.delayMs)

    const starved = this.reasoningOnly.has(call.model) && body.reasoning_effort !== "none"
    const usage = {
      prompt_tokens: 10, completion_tokens: 2, total_tokens: 12,
      ...(this.cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: this.cachedTokens, cache_write_tokens: 0 } } : {}),
    }
    if (!call.stream) {
      return Response.json({
        id: "chatcmpl-fake",
        object: "chat.completion",
        model: call.model,
        choices: [
          {
            index: 0,
            message: starved ? { role: "assistant", content: "", reasoning_content: "thinking" } : { role: "assistant", content: "Hello" },
            finish_reason: starved ? "length" : "stop",
          },
        ],
        usage,
      })
    }

    const enc = new TextEncoder()
    const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)
    const includeUsage = body.stream_options?.include_usage === true
    const delay = this.streamChunkDelayMs
    const failAfter = this.failStreamAfterBytes
    const server = this.server
    const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", model: call.model }
    const stream = new ReadableStream<Uint8Array>({
      async start(ctl) {
        if (failAfter > 0) {
          // Some bytes, then the connection is torn down mid-generation. The bytes
          // are flushed before the teardown so the client sees them first.
          const first = chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })
          ctl.enqueue(first.length >= failAfter ? first.subarray(0, failAfter) : first)
          if (first.length < failAfter) ctl.enqueue(enc.encode("x".repeat(failAfter - first.length)))
          await Bun.sleep(50)
          server.stop(true)
          return
        }
        ctl.enqueue(chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }))
        for (const piece of ["Hel", "lo"]) {
          if (delay) await Bun.sleep(delay)
          if (call.aborted) return
          ctl.enqueue(chunk({ ...base, choices: [{ index: 0, delta: { content: piece } }] }))
        }
        ctl.enqueue(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }))
        // UFR's usage chunk keeps one choice with an empty delta (seen 2026-09-28)
        if (includeUsage) ctl.enqueue(chunk({ ...base, choices: [{ index: 0, delta: {} }], usage }))
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
        ctl.close()
      },
      cancel() {
        call.aborted = true // the client (our router) went away mid-stream
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  }
}
