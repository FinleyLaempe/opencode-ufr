import { startOfUfrDay } from "../shared/time"
import type { KeySnapshot } from "./keypool"

export type KeyBudget = {
  alias: string
  spentUsd: number
  remainingUsd: number
  /** UFR itself refused the key as over its daily budget: it counts as fully spent. */
  blocked: boolean
}

/**
 * The pool's daily $ budget as /v1/_status reports it. Always an estimate:
 * UFR shows no spend, and keys are also spent outside the gateway (measured
 * 2026-12-19: the portal showed keys full at a $1 local estimate), so a key
 * UFR blocked outranks the local tally.
 */
export type BudgetStatus = {
  perKeyUsd: number
  /** The next 02:00 local, as ISO. */
  resetAt: string
  keys: KeyBudget[]
  spentUsd: number
  remainingUsd: number
  usedFraction: number
  warning: boolean
  estimate: true
}

/** Used fractions that log a warning, once per UFR day each. Ascending. */
const WARN_AT = [0.8, 0.95] as const

export function nextUfrReset(ms: number): number {
  const d = new Date(startOfUfrDay(ms))
  d.setDate(d.getDate() + 1)
  return d.getTime()
}

export function budgetStatus(i: {
  keys: readonly Pick<KeySnapshot, "alias" | "blockedBy">[]
  spendToday: Readonly<Record<string, number>>
  perKeyUsd: number
  now: number
}): BudgetStatus {
  const keys = i.keys.map((k): KeyBudget => {
    const blocked = k.blockedBy === "budget"
    const spentUsd = blocked ? Math.max(i.spendToday[k.alias] ?? 0, i.perKeyUsd) : (i.spendToday[k.alias] ?? 0)
    return { alias: k.alias, spentUsd, remainingUsd: blocked ? 0 : Math.max(0, i.perKeyUsd - spentUsd), blocked }
  })
  const spentUsd = keys.reduce((sum, k) => sum + k.spentUsd, 0)
  const remainingUsd = keys.reduce((sum, k) => sum + k.remainingUsd, 0)
  const totalUsd = i.perKeyUsd * keys.length
  const usedFraction = totalUsd > 0 ? Math.min(1, (totalUsd - remainingUsd) / totalUsd) : 0
  return {
    perKeyUsd: i.perKeyUsd,
    resetAt: new Date(nextUfrReset(i.now)).toISOString(),
    keys,
    spentUsd,
    remainingUsd,
    usedFraction,
    warning: usedFraction >= WARN_AT[0],
    estimate: true,
  }
}

/** Remembers which warning thresholds were already logged in the current UFR day. */
export class BudgetAlerts {
  private day = -1
  private readonly fired = new Set<number>()

  /** The highest threshold newly crossed in the UFR day starting at `dayStart`, or null. */
  crossed(usedFraction: number, dayStart: number): number | null {
    if (dayStart !== this.day) {
      this.day = dayStart
      this.fired.clear()
    }
    const fresh = WARN_AT.filter((t) => usedFraction >= t && !this.fired.has(t))
    for (const t of fresh) this.fired.add(t)
    return fresh.at(-1) ?? null
  }
}

const usd = (v: number) => `$${v.toFixed(2)}`

export function budgetWarning(b: BudgetStatus, threshold: number): string {
  const perKey = b.keys.map((k) => `${k.alias} ${usd(k.spentUsd)}/${usd(b.perKeyUsd)}${k.blocked ? " blocked" : ""}`).join(", ")
  return `budget ${Math.round(threshold * 100)}% used: ${usd(b.remainingUsd)} left, resets ${b.resetAt} (${perKey}; estimate)`
}
