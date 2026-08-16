export interface BaseBalanceCheck {
  actual: number;
  expected: number;
  tolerance: number;
  /** Exact agreement. Import demands this: adopting orders is a deliberate act,
   *  and a difference there means the operator must declare an adjustment. */
  matches: boolean;
  /**
   * The account holds AT LEAST what the ledger claims the bot owns.
   *
   * This is the right test before arming a protective SELL, and `matches` is
   * not: `expected` counts bot-owned base only, while the balance is the whole
   * asset. Any account that holds the base for its own reasons — the normal
   * case — would fail exact equality forever, so an automatic repair keyed on
   * `matches` would quarantine on every restart after a halt. A surplus cannot
   * stop the SELL from filling; a shortfall means the base is gone, and that
   * must refuse.
   */
  sufficient: boolean;
  /** Positive when the account holds more base than the bot's ledger claims. */
  surplus: number;
}

/** One account/ledger comparison shared by import and reconcile. */
export function checkAccountBaseBalance(
  rawActual: string,
  expected: number,
  stepSize: string,
): BaseBalanceCheck {
  const actual = Number(rawActual);
  if (!Number.isFinite(actual) || actual < 0) throw new Error("invalid account base balance");
  if (!Number.isFinite(expected) || expected < 0) throw new Error("invalid expected ledger base balance");
  const tolerance = Math.max(1e-12, Number(stepSize) / 1_000_000);
  return {
    actual,
    expected,
    tolerance,
    matches: Math.abs(expected - actual) <= tolerance,
    sufficient: actual >= expected - tolerance,
    surplus: Math.max(0, actual - expected),
  };
}
