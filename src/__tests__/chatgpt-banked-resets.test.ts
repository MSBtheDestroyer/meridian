/**
 * A ChatGPT seat's banked resets on the quota routes: listed as Claude-shaped
 * `bankedResets`, and the route's side of a redemption - whether a request may
 * reach the redeemer, and what its outcome answers. The redemption itself is
 * resetRedeem.ts's (chatgpt-reset-redeem.test.ts); the route end to end is in
 * chatgpt-gateway.test.ts. Nothing here reaches the network.
 */
import { describe, expect, test } from "bun:test"
import { chatGptBankedResets, chatGptGrantId, planSeatReset, seatResetResult, seatResetThrew } from "../proxy/chatgpt/bankedResets"
import { resetCreditKey, type ResetRedeemResult } from "../proxy/chatgpt/resetRedeem"
import type { CodexResetCredit, CodexResetCredits } from "../proxy/codex/types"

const NOW = Date.now()
const SEAT = "user-ABC__ws-1"
const GRANT_ID = /^[a-z0-9_-]{1,40}$/

function credit(id: string | undefined, expiresAt: number | null, extra: Partial<CodexResetCredit> = {}): CodexResetCredit {
  return { ...(id ? { id } : {}), status: "available", expiresAt, grantedAt: NOW - 86_400_000, resetType: "codex_rate_limits", title: "Rate limit reset", ...extra }
}

function resets(extra: Partial<CodexResetCredits>): CodexResetCredits {
  return { availableCount: null, applicableAvailableCount: null, listedCount: null, credits: null, error: null, ...extra }
}

const WINDOWS = [{ type: "five_hour", utilization: 0.42 }, { type: "seven_day", utilization: 1 }, { type: "30d", utilization: 0.1 }]

describe("a seat's credits as bankedResets", () => {
  test("lists each credit under the redeemer's key for it, in the Claude grant shape", () => {
    const banked = chatGptBankedResets(SEAT, resets({
      availableCount: 2, applicableAvailableCount: 2, listedCount: 2,
      credits: [credit("RateLimitResetCredit_a", NOW + 3_000), credit("RateLimitResetCredit_b", NOW + 9_000)],
    }), WINDOWS, true)
    expect(banked).toEqual({
      eligible: true,
      ineligibleReason: null,
      nextGrantId: chatGptGrantId(SEAT, "RateLimitResetCredit_a"),
      grants: ["RateLimitResetCredit_a", "RateLimitResetCredit_b"].map((id, index) => ({
        id: chatGptGrantId(SEAT, id),
        resetsLeft: 1,
        expiresAt: NOW + (index === 0 ? 3_000 : 9_000),
        startsAt: NOW - 86_400_000,
        paused: false,
        usableNow: true,
        kind: "full",
        providerType: "codex_rate_limits",
        clears: ["five_hour", "seven_day"],
        givesBackWeekly: null,
        description: "Rate limit reset",
        percentUsed: { five_hour: 42, seven_day: 100 },
      })),
      unreadableGrants: 0,
    })
    for (const grant of banked!.grants) expect(grant.id).toMatch(GRANT_ID)
    expect(chatGptGrantId(SEAT, "RateLimitResetCredit_a")).toBe(`credit_${resetCreditKey(SEAT, "RateLimitResetCredit_a")}`)
    expect(chatGptGrantId(SEAT, "RateLimitResetCredit_a")).not.toBe(chatGptGrantId(SEAT, "RateLimitResetCredit_b"))
    expect(chatGptGrantId(SEAT, "RateLimitResetCredit_a")).not.toBe(chatGptGrantId("user-XYZ__ws-2", "RateLimitResetCredit_a"))
  })

  test("leaves out display details the list did not give", () => {
    const banked = chatGptBankedResets(SEAT, resets({ listedCount: 1, credits: [{ id: "c1", status: "available", expiresAt: null }] }), [], true)
    expect(banked!.grants[0]).toMatchObject({ startsAt: null, providerType: null, description: null })
  })

  test("usableNow follows the seat's applicable count, and is unknown without one", () => {
    const listed = (applicableAvailableCount: number | null) => chatGptBankedResets(SEAT, resets({
      applicableAvailableCount, listedCount: 1, credits: [credit("c1", null)],
    }), [], true)!.grants[0]!.usableNow
    expect([listed(0), listed(1), listed(null)]).toEqual([false, true, null])
  })

  test("clears only the windows the seat reports", () => {
    const weeklyOnly = chatGptBankedResets(SEAT, resets({ listedCount: 1, credits: [credit("c1", null)] }), [{ type: "seven_day", utilization: null }], true)
    expect(weeklyOnly!.grants[0]).toMatchObject({ clears: ["seven_day"], percentUsed: {} })
  })

  test("counts what it cannot list instead of guessing: an id-less credit, credits beyond the list, an unreadable list", () => {
    expect(chatGptBankedResets(SEAT, resets({ listedCount: 3, credits: [credit(undefined, NOW), credit("c1", NOW + 1)] }), [], true))
      .toMatchObject({ grants: [{ id: chatGptGrantId(SEAT, "c1") }], unreadableGrants: 2 })
    expect(chatGptBankedResets(SEAT, resets({ availableCount: 4, error: "upstream_error" }), [], true))
      .toEqual({ eligible: true, ineligibleReason: null, nextGrantId: null, grants: [], unreadableGrants: 4 })
    expect(chatGptBankedResets(SEAT, resets({ error: "upstream_error" }), [], true)).toBeNull()
    expect(chatGptBankedResets(SEAT, null, [], true)).toBeNull()
  })

  test("a seat another program owns is listed but not redeemable", () => {
    expect(chatGptBankedResets(SEAT, resets({ listedCount: 1, credits: [credit("c1", null)] }), [], false))
      .toMatchObject({ eligible: false, ineligibleReason: "external_owner", grants: [{ id: chatGptGrantId(SEAT, "c1") }] })
  })
})

describe("whether a route request reaches the redeemer", () => {
  const grantId = chatGptGrantId(SEAT, "RateLimitResetCredit_a")
  const window = (limitWindowSeconds: number) => ({ type: "", utilization: 1, resetsAt: NOW + 3_600_000, limitWindowSeconds })
  const reading = (extra: { identityConfirmed?: boolean; applicable?: number | null; windows?: number[] } = {}) => ({
    identityConfirmed: extra.identityConfirmed ?? true,
    resetCredits: resets({ availableCount: 2, listedCount: 2, applicableAvailableCount: extra.applicable === undefined ? 2 : extra.applicable, credits: [] }),
    windows: (extra.windows ?? [18_000, 604_800, 2_592_000]).map(window),
  })

  test("a confirmed seat a credit applies to sends the grant's credit key, clearing the windows its usage read reports", () => {
    expect(planSeatReset(grantId, reading())).toEqual({ send: true, creditKey: resetCreditKey(SEAT, "RateLimitResetCredit_a"), held: 2, clears: ["five_hour", "seven_day"] })
    expect(planSeatReset(grantId, reading({ applicable: null, windows: [604_800] }))).toMatchObject({ send: true, clears: ["seven_day"] })
  })

  test("sends nothing without a reading, for a grant id that names no credit, an unconfirmed identity, or a seat that is not limited", () => {
    expect(planSeatReset(grantId, undefined)).toEqual({ send: false, result: { ok: false, status: 503, code: "unavailable", message: expect.any(String), indeterminate: false, dispatched: false } })
    expect(planSeatReset("credit_not-a-key", reading())).toMatchObject({ send: false, result: { ok: true, outcome: { result: "unavailable", reason: "credit_not_available", resetsLeft: 2 } } })
    expect(planSeatReset(grantId, reading({ identityConfirmed: false }))).toMatchObject({ send: false, result: { ok: false, status: 502, code: "identity_mismatch", dispatched: false } })
    expect(planSeatReset(grantId, reading({ applicable: 0 }))).toMatchObject({ send: false, result: { ok: true, outcome: { result: "not_limited", resetsLeft: 2, cleared: [] } } })
  })
})

describe("what the route answers for a redemption", () => {
  const seat = { held: 2, clears: ["five_hour", "seven_day"] }
  const failed = (outcome: Extract<ResetRedeemResult, { kind: "failed" }>["outcome"], indeterminate: boolean): ResetRedeemResult =>
    ({ kind: "failed", creditKey: "0123456789abcdef", expiresAt: null, error: `ChatGPT said ${outcome}`, indeterminate, outcome })
  const answer = (result: ResetRedeemResult) => seatResetResult(result, seat)

  test("a reset clears the seat's windows and reports what the credit list still holds", () => {
    expect(answer({ kind: "redeemed", creditKey: "0123456789abcdef", expiresAt: null, windowsReset: ["secondary"], redeemedAt: NOW, remaining: 1 }))
      .toEqual({ ok: true, outcome: { result: "reset", reason: null, resetsLeft: 1, cleared: ["five_hour", "seven_day"], weeklyResetsAt: null, cooldownUntil: null } })
  })

  test("a refusal spent nothing and is the provider's answer, never a retryable failure", () => {
    expect(answer(failed("not_applicable", false))).toMatchObject({ ok: true, outcome: { result: "not_limited", resetsLeft: 2, cleared: [] } })
    expect(answer(failed("refused", false))).toMatchObject({ ok: true, outcome: { result: "unavailable", reason: null, resetsLeft: 2 } })
    expect(answer({ kind: "no_credit", available: 3 })).toMatchObject({ ok: true, outcome: { result: "unavailable", reason: "credit_not_available", resetsLeft: 3 } })
  })

  test("an outcome the redeemer cannot vouch for is indeterminate and replayed, never re-sent", () => {
    for (const outcome of ["indeterminate", "unconfirmed"] as const) {
      expect(answer(failed(outcome, true))).toEqual({ ok: false, status: 502, code: "reset_indeterminate", message: `ChatGPT said ${outcome}`, indeterminate: true, dispatched: true })
    }
    expect(answer(failed("spent_without_reset", false))).toMatchObject({ ok: false, status: 502, code: "reset_spent_without_reset", indeterminate: true, dispatched: true })
    expect(seatResetThrew()).toMatchObject({ ok: false, code: "reset_indeterminate", indeterminate: true, dispatched: true })
  })

  test("nothing sent is not remembered: another redemption running, the lease lost, or the seat unusable", () => {
    expect(answer({ kind: "in_progress" })).toMatchObject({ ok: false, status: 409, code: "reset_in_progress", dispatched: false })
    expect(answer({ kind: "not_owned" })).toMatchObject({ ok: false, status: 409, code: "not_owned", dispatched: false })
    expect(answer({ kind: "unavailable", error: "no token" })).toEqual({ ok: false, status: 503, code: "unavailable", message: "no token", indeterminate: false, dispatched: false })
  })
})
