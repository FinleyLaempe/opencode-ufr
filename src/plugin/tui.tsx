/**
 * @jsxImportSource @opentui/solid
 *
 * TUI contribution: live gateway throughput in opencode's sidebar. Loaded by
 * opencode's CLI because package.json exports "./tui" — the server plugin
 * (index.ts) needs no changes for this to load.
 *
 * Polls GET /v1/_status every second and appends lines to the right panel:
 * the pool's remaining daily budget, then one compact line per pool key (alias, $ spent today or the real spend from
 * UFR's budget error, daily budget in USD, why it is blocked) above the
 * rates line: requests per minute and live tokens per second (a running
 * stream counts while it streams — see meter.ts).
 * Status polls don't reset the daemon's idle timer (see server.ts),
 * so leaving the panel open never keeps the gateway alive.
 */
import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { daemonRequest } from "../shared/daemon-client"
import { resolvePaths, type Paths } from "../shared/paths"

/** The rates block of GET /v1/_status (see StatusJson in daemon.ts). */
type Rates = {
  windowMs: number
  /** Requests finished in the 60 s window. */
  requests: number
  /** Missing on daemons older than 0.2.15. */
  reqPerMin?: number
  reqPerSec: number
  /** Live: a running stream's output counts as it streams (short window). */
  tokensInPerSec: number
  tokensOutPerSec: number
}

/** Per-key line of GET /v1/_status (KeySnapshot in keypool.ts). */
type KeyStatus = {
  alias: string
  used: number
  cap: number
  blockedForMs: number
  blockedBy: "budget" | "rate" | null
  invalid: boolean
  /** Real spend/limit parsed from UFR's ExceededBudget error; present only
   *  while a budget block with parsed data is active (see keypool.ts). */
  budgetSpend?: number
  budgetLimit?: number
}

/** The budget block of GET /v1/_status (BudgetStatus in budget.ts); absent on older daemons. */
type Budget = {
  perKeyUsd: number
  /** ISO of the next 02:00 local. */
  resetAt: string
  keys: unknown[]
  remainingUsd: number
  warning: boolean
}

/** GET /v1/_status — only the fields the sidebar consumes. */
type Status = {
  rates?: Rates
  budget?: Budget
  keys?: KeyStatus[]
  spendToday?: Record<string, number>
  dailyBudgetUsd?: number
}

const POLL_MS = 1_000

/** 6743 → "6.7k" — prompt traffic through opencode dwarfs output. */
function fmtTokens(v: number): string {
  return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v)
}

/** 0.4166 → "$0.42" — money is always shown with 2 decimals. */
function fmtMoney(v: number): string {
  return `$${v.toFixed(2)}`
}

/**
 * One compact line per pool key: `k1 $0.42/$5.00`, with the reason appended when
 * the key is unusable — `budget` (daily cap hit, resets at 02:00 local),
 * `rate` (bucket 429 cool-down) or `invalid` (transient 401). A key blocked by
 * the real ExceededBudget error shows UFR's parsed numbers instead of today's
 * estimate: `k1 $5.31/$5.00 budget` — spend data is the more actionable info,
 * so it wins over the `invalid` suffix (which is then just appended). A key with
 * no entry in spendToday renders as $0.00; healthy keys render too, the user
 * asked to see every key.
 */
function keyLine(k: KeyStatus, s: Status): string {
  // Parsed budget numbers come straight from UFR's error body; the fallback is
  // today's local spend estimate against the configured daily budget.
  const spend = k.budgetSpend ?? s.spendToday?.[k.alias] ?? 0
  const limit = k.budgetLimit ?? s.dailyBudgetUsd ?? 0
  let line = `${k.alias} ${fmtMoney(spend)}/${fmtMoney(limit)}`
  if (k.budgetSpend !== undefined) line += " budget"
  else if (k.invalid) line += " invalid"
  else if (k.blockedBy === "budget") line += " budget"
  else if (k.blockedBy === "rate") line += " rate"
  // Spend data outranks the transient-invalid suffix, but invalid stays visible.
  if (k.budgetSpend !== undefined && k.invalid) line += " invalid"
  return line
}

/** `UFR $3.12 left of $15.00 · resets 02:00` — the daily budget is per key, the pool has them all. */
function budgetLine(b: Budget): string {
  const reset = new Date(b.resetAt)
  const hhmm = `${String(reset.getHours()).padStart(2, "0")}:${String(reset.getMinutes()).padStart(2, "0")}`
  return `UFR ${fmtMoney(b.remainingUsd)} left of ${fmtMoney(b.perKeyUsd * b.keys.length)} · resets ${hhmm}`
}

/** Red once nothing is left, yellow from the daemon's warning threshold on. */
function budgetColor(b: Budget): string | undefined {
  if (b.perKeyUsd > 0 && b.remainingUsd <= 0) return "red"
  return b.warning ? "yellow" : undefined
}

/** Budget-exhausted keys render red; everything else keeps the default color. */
function keyColor(k: KeyStatus): string | undefined {
  return k.blockedBy === "budget" ? "red" : undefined
}

function RatesLine(props: { paths: Paths }) {
  const [status, setStatus] = createSignal<Status | null>(null)
  let busy = false
  const poll = async () => {
    if (busy) return
    busy = true
    try {
      const res = await daemonRequest(props.paths, (u, i) => fetch(u, i), "/v1/_status")
      if (!res?.ok) {
        setStatus(null) // daemon down, restarting or new token — the lines hide
        return
      }
      setStatus((await res.json()) as Status)
    } finally {
      busy = false
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  onMount(() => {
    void poll()
    timer = setInterval(() => void poll(), POLL_MS)
  })
  onCleanup(() => clearInterval(timer))
  const label = () => {
    const r = status()?.rates
    if (!r) return null
    // Older daemons serve no reqPerMin; their 60 s window count is the same number.
    const reqPerMin = r.reqPerMin ?? r.requests
    return `UFR ${reqPerMin} req/min · ${fmtTokens(r.tokensOutPerSec)} tok/s out · ${fmtTokens(r.tokensInPerSec)} tok/s in`
  }
  return (
    <Show when={status()}>
      <Show when={status()!.budget}>
        <text fg={budgetColor(status()!.budget!)}>{budgetLine(status()!.budget!)}</text>
      </Show>
      <For each={status()!.keys ?? []}>
        {(k) => (
          <text fg={keyColor(k)}>{keyLine(k, status()!)}</text>
        )}
      </For>
      <text>{label()}</text>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-ufr.stats",
  setup(context) {
    const paths = resolvePaths()
    return context.ui.slot({
      append: "sidebar.content",
      render: () => <RatesLine paths={paths} />,
    })
  },
})
