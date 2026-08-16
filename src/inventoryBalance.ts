export interface BaseBalanceCheck {
  actual: number;
  expected: number;
  tolerance: number;
  matches: boolean;
}

/** One strict account/ledger comparison shared by import and reconcile. */
export function checkAccountBaseBalance(
  rawActual: string,
  expected: number,
  stepSize: string,
): BaseBalanceCheck {
  const actual = Number(rawActual);
  if (!Number.isFinite(actual) || actual < 0) throw new Error("invalid account base balance");
  if (!Number.isFinite(expected) || expected < 0) throw new Error("invalid expected ledger base balance");
  const tolerance = Math.max(1e-12, Number(stepSize) / 1_000_000);
  return { actual, expected, tolerance, matches: Math.abs(expected - actual) <= tolerance };
}
