// Profit banking (BUILD_SPEC.md Section 11.8): when lifetime realized net
// PnL minus everything already banked reaches the threshold, the excess is
// appended to the bank ledger and the owner is nudged to move it off the
// exchange. Deliberately an accounting entry, never a transfer — API keys
// have withdrawals disabled (Section 7) and always will.

/**
 * Amount to bank now: the full excess over what is already banked, but only
 * once it reaches the threshold (0 = nothing to bank yet). Losses after a
 * banked high-water mark produce a negative excess and bank nothing — the
 * ledger is monotonic, banked money never flows back into trading.
 */
export function bankableAmount(
  lifetimeNetQuote: number,
  bankedQuote: number,
  thresholdQuote: number,
): number {
  const excess = lifetimeNetQuote - bankedQuote;
  // 1e-9 tolerance: PnL sums carry float noise and the threshold must not be
  // missed by a nano-cent (23.4 - 13.4 = 9.999999999999998).
  return excess >= thresholdQuote - 1e-9 ? excess : 0;
}
