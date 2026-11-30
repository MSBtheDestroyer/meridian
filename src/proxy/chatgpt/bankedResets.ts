/**
 * A ChatGPT seat's banked resets on the provider-neutral quota routes: listed
 * on /v1/usage/quota/all in the shape a Claude profile's `bankedResets` has,
 * and spent through `POST /v1/usage/quota/reset` (chatgpt SPEC, "Banked
 * resets are listed for every seat").
 *
 * NOTE: agent-specific. Nothing here talks to chatgpt.com. The listing reads
 * the credits the usage read already fetched, and a redemption is the
 * owner's redeemer's (resetRedeem.ts), so the quota route, the seat's card and
 * auto-redeem share one ledger, one idempotency key per credit and one
 * redemption per seat. This module names each credit for the route, decides
 * whether a route request may reach the redeemer, and turns the redeemer's
 * answer into the route's.
 */
import { resetCreditKey, type ResetRedeemResult } from "./resetRedeem"
import { FIVE_HOUR_WINDOW, SEVEN_DAY_WINDOW, profileWindowType } from "./profiles"
import type { CodexAccountUsage } from "../codex/usage"
import type { CodexResetCredits } from "../codex/types"
import type { QuotaResetOutcome, QuotaResetResult } from "../quotaReset"

/** A credit clears the seat's 5-hour and weekly windows. */
const CREDIT_CLEARS: readonly string[] = [FIVE_HOUR_WINDOW, SEVEN_DAY_WINDOW]
const GRANT_ID = /^credit_([0-9a-f]{16})$/

export interface ChatGptBankedResetGrant {
  id: string
  resetsLeft: 1
  expiresAt: number | null
  /** When the credit was granted: it is usable from then on. */
  startsAt: number | null
  paused: false
  /** The seat-wide `applicable_available_count` > 0; null when the payload stated none. */
  usableNow: boolean | null
  kind: "full"
  providerType: string | null
  clears: string[]
  givesBackWeekly: null
  description: string | null
  /** The seat's current reading of each window in `clears`, 0..100. */
  percentUsed: Record<string, number>
}

export interface ChatGptBankedResets {
  eligible: boolean
  ineligibleReason: string | null
  nextGrantId: string | null
  grants: ChatGptBankedResetGrant[]
  /** Credits the seat holds that cannot be listed as grants: the list was unreadable, or an entry had no id. */
  unreadableGrants: number
}

/**
 * The grant id a seat's credit is listed and redeemed under: the redeemer's
 * own key for it, so the route, the plan and the decisions name a credit
 * alike. Vendor credit ids do not fit the route's grant-id format.
 */
export function chatGptGrantId(seat: string, creditId: string): string {
  return `credit_${resetCreditKey(seat, creditId)}`
}

/** The seat's windows a credit clears, as the seat reports them. */
export function chatGptCreditClears(windowTypes: readonly string[]): string[] {
  return [...new Set(windowTypes.filter(type => CREDIT_CLEARS.includes(type)))]
}

/**
 * A seat's credits in the shape of a Claude profile's `bankedResets`. Null when
 * nothing is known about them. A list that could not be read keeps the count
 * the usage payload states as unreadable grants rather than claiming none.
 *
 * `redeemable` is false where another program owns the seat's sign-in: the
 * credits are still listed, but this Meridian does not spend them.
 */
export function chatGptBankedResets(
  seat: string,
  resets: CodexResetCredits | null | undefined,
  windows: readonly { type: string; utilization: number | null }[],
  redeemable: boolean,
): ChatGptBankedResets | null {
  if (!resets) return null
  const eligibility = redeemable
    ? { eligible: true, ineligibleReason: null }
    : { eligible: false, ineligibleReason: "external_owner" }
  if (resets.credits === null) {
    const held = resets.availableCount
    if (held === null || !Number.isSafeInteger(held) || held < 0) return null
    return { ...eligibility, nextGrantId: null, grants: [], unreadableGrants: held }
  }

  const clears = chatGptCreditClears(windows.map(window => window.type))
  const percentUsed: Record<string, number> = {}
  for (const window of windows) {
    if (clears.includes(window.type) && window.utilization !== null) percentUsed[window.type] = Math.round(window.utilization * 10_000) / 100
  }
  const usableNow = resets.applicableAvailableCount === null ? null : resets.applicableAvailableCount > 0

  const grants: ChatGptBankedResetGrant[] = []
  let unlisted = 0
  for (const credit of resets.credits) {
    if (!credit.id) {
      unlisted++
      continue
    }
    const id = chatGptGrantId(seat, credit.id)
    if (grants.some(grant => grant.id === id)) continue
    grants.push({
      id,
      resetsLeft: 1,
      expiresAt: credit.expiresAt,
      startsAt: credit.grantedAt ?? null,
      paused: false,
      usableNow,
      kind: "full",
      providerType: credit.resetType ?? null,
      clears,
      givesBackWeekly: null,
      description: credit.title ?? null,
      percentUsed,
    })
  }
  const stated = resets.listedCount ?? resets.credits.length
  return {
    ...eligibility,
    // Credits are listed soonest expiry first, the order the redeemer spends them in.
    nextGrantId: grants[0]?.id ?? null,
    grants,
    unreadableGrants: unlisted + Math.max(0, stated - resets.credits.length),
  }
}

export type ChatGptResetFailureCode =
  | "unavailable" | "identity_mismatch" | "not_owned" | "reset_in_progress" | "reset_indeterminate" | "reset_spent_without_reset"

export type ChatGptResetResult = QuotaResetResult<ChatGptResetFailureCode>

/**
 * What a route request may hand the redeemer: the credit, the seat's count and
 * the windows a reset clears to answer with, or why nothing is sent.
 */
export type SeatResetPlan =
  | { send: true; creditKey: string; held: number | null; clears: string[] }
  | { send: false; result: ChatGptResetResult }

/**
 * Whether `grantId` may be redeemed now, judged from the seat's latest usage
 * reading. Nothing is sent unless that reading confirmed the seat's account
 * and user (chatgpt.com answers a mismatched account header with the token's
 * own account), or while the seat states no credit applies now: a reset spent
 * on a seat that is not limited can clear nothing (resetRedeem.ts,
 * `spent_without_reset`).
 */
export function planSeatReset(
  grantId: string,
  reading: Pick<CodexAccountUsage, "identityConfirmed" | "resetCredits" | "windows"> | undefined,
): SeatResetPlan {
  if (!reading) return { send: false, result: fail(503, "unavailable", "Meridian has no current usage reading of this seat", false) }
  const held = reading.resetCredits ? reading.resetCredits.listedCount ?? reading.resetCredits.availableCount : null
  const creditKey = GRANT_ID.exec(grantId)?.[1]
  if (!creditKey) return { send: false, result: answered("unavailable", "credit_not_available", held, []) }
  if (reading.identityConfirmed !== true) return { send: false, result: fail(502, "identity_mismatch", "chatgpt.com did not confirm the seat's identity", false) }
  if (reading.resetCredits?.applicableAvailableCount === 0) return { send: false, result: answered("not_limited", null, held, []) }
  return { send: true, creditKey, held, clears: chatGptCreditClears(reading.windows.map(window => profileWindowType(window.limitWindowSeconds))) }
}

/**
 * The route's answer to what the redeemer reported. A refusal spent nothing;
 * an outcome the redeemer cannot vouch for is indeterminate and never retried.
 */
export function seatResetResult(result: ResetRedeemResult, seat: { held: number | null; clears: string[] }): ChatGptResetResult {
  switch (result.kind) {
    case "redeemed": return answered("reset", null, result.remaining, seat.clears)
    case "no_credit": return answered("unavailable", "credit_not_available", result.available, [])
    case "superseded": return answered("unavailable", "superseded", seat.held, [])
    case "unavailable": return fail(503, "unavailable", result.error, false)
    case "in_progress": return fail(409, "reset_in_progress", "Another redemption on this seat is still running", false)
    case "not_owned": return fail(409, "not_owned", "This Meridian does not hold the seats' ChatGPT login right now", false)
    case "failed":
      if (result.outcome === "not_applicable") return answered("not_limited", null, seat.held, [])
      if (result.outcome === "refused") return answered("unavailable", null, seat.held, [])
      if (result.outcome === "spent_without_reset") return fail(502, "reset_spent_without_reset", result.error, true)
      return fail(502, "reset_indeterminate", result.error, true)
  }
}

/** The answer when the redeemer threw: it may have written its ledger and sent the consume. */
export function seatResetThrew(): ChatGptResetResult {
  return fail(502, "reset_indeterminate", "Meridian could not record the redemption; check the seat's resets before trying again", true)
}

function fail(status: 409 | 502 | 503, code: ChatGptResetFailureCode, message: string, sent: boolean): ChatGptResetResult {
  return { ok: false, status, code, message, indeterminate: sent, dispatched: sent }
}

function answered(result: QuotaResetOutcome["result"], reason: string | null, resetsLeft: number | null, cleared: string[]): ChatGptResetResult {
  return { ok: true, outcome: { result, reason, resetsLeft, cleared, weeklyResetsAt: null, cooldownUntil: null } }
}
