import { describe, expect, test } from "bun:test"
import { BudgetAlerts, budgetStatus, nextUfrReset } from "../../src/daemon/budget"
import type { KeySnapshot } from "../../src/daemon/keypool"
import { startOfUfrDay } from "../../src/shared/time"

const key = (alias: string, blockedBy: KeySnapshot["blockedBy"] = null) => ({ alias, blockedBy })
const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime()

describe("budgetStatus", () => {
  test("sums the per-key estimates; warns from 80 % used", () => {
    const calm = budgetStatus({ keys: [key("a"), key("b")], spendToday: { a: 1, b: 2 }, perKeyUsd: 5, now: NOW })
    expect(calm).toMatchObject({ perKeyUsd: 5, spentUsd: 3, remainingUsd: 7, usedFraction: 0.3, warning: false, estimate: true })
    expect(calm.keys).toEqual([
      { alias: "a", spentUsd: 1, remainingUsd: 4, blocked: false },
      { alias: "b", spentUsd: 2, remainingUsd: 3, blocked: false },
    ])
    const hot = budgetStatus({ keys: [key("a"), key("b")], spendToday: { a: 4.5, b: 3.5 }, perKeyUsd: 5, now: NOW })
    expect(hot).toMatchObject({ remainingUsd: 2, usedFraction: 0.8, warning: true })
  })

  test("a key UFR blocked over budget counts as fully spent whatever the local tally says", () => {
    const b = budgetStatus({ keys: [key("a", "budget"), key("b", "rate")], spendToday: { a: 1 }, perKeyUsd: 5, now: NOW })
    expect(b.keys[0]).toEqual({ alias: "a", spentUsd: 5, remainingUsd: 0, blocked: true })
    expect(b.keys[1]).toEqual({ alias: "b", spentUsd: 0, remainingUsd: 5, blocked: false }) // a bucket block is no spend
    expect(b).toMatchObject({ spentUsd: 5, remainingUsd: 5, usedFraction: 0.5 })
  })

  test("spend past the budget never reports negative remaining", () => {
    const b = budgetStatus({ keys: [key("a")], spendToday: { a: 7 }, perKeyUsd: 5, now: NOW })
    expect(b).toMatchObject({ remainingUsd: 0, usedFraction: 1, warning: true })
  })

  test("resets at the next 02:00 local", () => {
    const b = budgetStatus({ keys: [key("a")], spendToday: {}, perKeyUsd: 5, now: NOW })
    expect(b.resetAt).toBe(new Date(2026, 11, 19, 2, 0, 0).toISOString())
    const small = new Date(2026, 11, 18, 1, 0, 0).getTime() // still the previous UFR day
    expect(nextUfrReset(small)).toBe(new Date(2026, 11, 18, 2, 0, 0).getTime())
  })
})

describe("BudgetAlerts", () => {
  test("each threshold fires once per UFR day, again after the 02:00 reset", () => {
    const alerts = new BudgetAlerts()
    const day = startOfUfrDay(NOW)
    expect(alerts.crossed(0.5, day)).toBeNull()
    expect(alerts.crossed(0.8, day)).toBe(0.8)
    expect(alerts.crossed(0.9, day)).toBeNull()
    expect(alerts.crossed(0.96, day)).toBe(0.95)
    expect(alerts.crossed(1, day)).toBeNull()
    expect(alerts.crossed(0.85, day + 86_400_000)).toBe(0.8)
  })

  test("a jump past both thresholds reports the higher one once", () => {
    const alerts = new BudgetAlerts()
    expect(alerts.crossed(0.97, 1)).toBe(0.95)
    expect(alerts.crossed(0.97, 1)).toBeNull()
  })
})
