/**
 * Probe the context limit of every model UFR serves, reusing probe.ts's
 * oversized-request trick: one request above a model's known context makes
 * the server name the exact limit ("maximum context length is N tokens").
 *
 * Cost profile matters here: a REJECTED request is refused before any tokens
 * are priced (measured 2026-10-05: 740 ms, x-process-time 0), so probing a
 * model whose recorded context is still right costs nothing. Money is only spent when a probe rung
 * is ACCEPTED (context grew since the last measurement) or a paid model is
 * probed on an accepted rung — which is why paid models are skipped unless
 * asked for.
 */

import type { ModelsFile } from "../shared/models-file"
import type { UfrModel } from "./catalog"
import { fillerForTokens, parseLimitFromBody } from "./probe"

/** No UFR model is known to exceed this; probing higher only risks an accepted (paid) rung. */
export const PROBE_CEILING = 1_600_000

/**
 * Sub-1% deltas are noise, not context changes: some backends name the
 * input-only limit (context minus reserved output tokens), so the same model
 * can answer 262,144 locally and 261,144 from CI (observed 2026-10-05).
 * Without a tolerance the weekly run would flip-flop such values forever.
 */
export const PROBE_TOLERANCE = 0.01

export const withinTolerance = (probed: number, known: number): boolean =>
  Math.abs(probed - known) / known < PROBE_TOLERANCE

export type ProbeHow =
  | "error-named" // the server named the exact limit — the trustworthy result
  | "accepted-floor" // every rung up to `probed` was accepted — `probed` is a lower bound only
  | "rejected-unnamed" // rejected, but the body named no limit
  | "http-error" // something other than 400/413/429 — not a context answer
  | "skipped-paid" // external model, probing costs money
  | "skipped-hidden" // on models.json's exclude list (not user-facing)
  | "skipped-alias" // an alias in models.json — its target is probed under its own id

export type ProbeRow = {
  id: string
  tier: "free" | "paid"
  known: number | null // value in models.json, null = no entry
  probed: number | null
  how: ProbeHow
  detail?: string
}

/**
 * One model call. Through the gateway's relay (POST /v1/_relay) this gets the
 * central key rotation and soft rate limiting for free — the call waits for a
 * key slot instead of being told to back off, and UFR's status and body come
 * back verbatim (a context probe needs the 400 body that names the limit).
 */
export type ProbeCallResult = { status: number; body: string; retryAfterMs?: number }
export type ProbeCall = (body: Record<string, unknown>) => Promise<ProbeCallResult>

export type ProbeAllDeps = {
  call: ProbeCall
  /** UFR's model list — the caller's job to fetch (gateway catalog or direct). */
  ufr: UfrModel[]
  file: ModelsFile // known values + exclude list
  includePaid?: boolean
  /** Pause between models for direct callers that pace themselves. The gateway
   *  relay paces on its own — pass 0 there and the key pool decides. */
  paceMs?: number
  log: (m: string) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Rungs for one model. Known context → just above it (cheapest reject, minimal
 *  server tokenization). Unknown → one oversized rung: a rejection is free and
 *  names the exact limit, and acceptance only happens for contexts above 1.5M,
 *  which no UFR model has — so a ladder would only ever spend money on accepted
 *  rungs without adding information. */
export function sizesFor(known: number | null): number[] {
  if (known !== null) {
    const out = [known + 64]
    for (let s = 2 * known + 64; s <= PROBE_CEILING && out.length < 3; s *= 2) out.push(s)
    return out
  }
  return [1_500_000]
}

async function probeOne(o: ProbeAllDeps, id: string, known: number | null): Promise<ProbeRow> {
  const doSleep = o.sleep ?? sleep
  const floor = { value: 0 }
  let last = { status: 0, body: "" }
  for (const size of sizesFor(known)) {
    for (let tries = 0; ; tries++) {
      let res: ProbeCallResult
      try {
        res = await o.call({
          model: id,
          max_tokens: 1,
          messages: [{ role: "user", content: fillerForTokens(size) + "\n\nReply with exactly: OK" }],
        })
      } catch (e) {
        return { id, tier: "free", known, probed: floor.value || null,
          how: floor.value ? "accepted-floor" : "http-error", detail: `transport: ${(e as Error).message}` }
      }
      if (res.status >= 200 && res.status < 300) {
        const j = parseJson(res.body) as { usage?: { prompt_tokens?: number } } | null
        floor.value = j?.usage?.prompt_tokens ?? size
        break // accepted — try the next rung
      }
      if (res.status === 429 && tries < 2) {
        // 429 through the relay means walled, pool-capped or budget: all rare.
        // Respect the gateway's retry-after when it names one (capped so a
        // 30-minute ladder doesn't stall a whole probe run).
        const wait = Math.min(res.retryAfterMs ?? 20_000, 120_000)
        o.log(`  ${id}: 429 at ${size} tokens — backing off ${Math.round(wait / 1000)} s`)
        await doSleep(wait)
        continue // not a context answer — retry the same rung
      }
      last = { status: res.status, body: res.body }
      if (res.status === 400 || res.status === 413) {
        const named = parseLimitFromBody(res.body)
        if (named) return { id, tier: "free", known, probed: named, how: "error-named" }
        return { id, tier: "free", known, probed: floor.value || null,
          how: floor.value ? "accepted-floor" : "rejected-unnamed", detail: res.body.slice(0, 200) }
      }
      return { id, tier: "free", known, probed: floor.value || null,
        how: floor.value ? "accepted-floor" : "http-error", detail: `HTTP ${res.status}: ${res.body.slice(0, 200)}` }
    }
  }
  return { id, tier: "free", known, probed: floor.value || null, how: "accepted-floor",
    detail: last.status ? `last: HTTP ${last.status}` : undefined }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function probeAllContexts(o: ProbeAllDeps): Promise<ProbeRow[]> {
  const excluded = new Set(o.file.exclude)
  const rows: ProbeRow[] = []
  for (const m of o.ufr) {
    if (excluded.has(m.id)) {
      rows.push({ id: m.id, tier: m.tier, known: o.file.models[m.id]?.context ?? null, probed: null, how: "skipped-hidden" })
      continue
    }
    if (m.id in o.file.aliases) {
      rows.push({ id: m.id, tier: m.tier, known: null, probed: null, how: "skipped-alias" })
      continue
    }
    if (m.tier === "paid" && !o.includePaid) {
      rows.push({ id: m.id, tier: "paid", known: o.file.models[m.id]?.context ?? null, probed: null, how: "skipped-paid" })
      continue
    }
    rows.push(await probeOne(o, m.id, o.file.models[m.id]?.context ?? null))
    if ((o.paceMs ?? 0) > 0) await (o.sleep ?? sleep)(o.paceMs!) // direct mode only: the relay paces itself
  }
  return rows
}

/** Human-readable report; `status` flags what a models.json update would change. */
export function formatProbeReport(rows: ProbeRow[]): string {
  const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length))
  const lines = [
    pad("model", 38) + pad("context", 12) + pad("how", 17) + pad("models.json", 12) + "status",
    "-".repeat(94),
  ]
  let mismatches = 0
  for (const r of rows) {
    const context = r.probed === null ? "—" : r.probed.toLocaleString("en-US")
    const status =
      r.how === "error-named" && r.probed !== null
        ? r.known === null
          ? "NEW — needs models.json entry"
          : withinTolerance(r.probed, r.known)
            ? r.probed === r.known ? "ok" : `ok (±${Math.abs(r.probed - r.known).toLocaleString("en-US")})`
            : `MISMATCH (was ${r.known.toLocaleString("en-US")})`
        : r.how
    if (status.startsWith("NEW") || status.startsWith("MISMATCH")) mismatches++
    lines.push(pad(r.id, 38) + pad(context, 12) + pad(r.how, 17) + pad(r.known === null ? "—" : r.known.toLocaleString("en-US"), 12) + status)
  }
  lines.push("-".repeat(94))
  lines.push(`${rows.length} models, ${mismatches} needing a models.json update`)
  return lines.join("\n")
}

/**
 * Applies error-named results to a ModelsFile copy. Only `error-named` is
 * exact; accepted floors are bounds and must not overwrite curated values.
 * Existing notes are kept — a context measurement is appended, a previous
 * context-probe note is replaced.
 */
export function applyProbeResults(
  file: ModelsFile,
  rows: ProbeRow[],
  date: string,
): { file: ModelsFile; changed: { id: string; from: number | null; to: number }[] } {
  const out: ModelsFile = JSON.parse(JSON.stringify(file))
  out.updated = date
  const changed: { id: string; from: number | null; to: number }[] = []
  for (const r of rows) {
    if (r.how !== "error-named" || r.probed === null) continue
    const e = (out.models[r.id] ??= {})
    const from = e.context ?? null
    if (from === r.probed || (from !== null && withinTolerance(r.probed, from))) continue
    e.context = r.probed
    const probeNote = `context ${r.probed} probed live ${date} (probe-all-contexts)`
    e.note = e.note?.includes("probed live") ? probeNote : e.note ? `${e.note} | ${probeNote}` : probeNote
    changed.push({ id: r.id, from, to: r.probed })
  }
  return { file: out, changed }
}
