// Pure money arithmetic for `apply` / `unapply credit-memo` (AC-3). All comparisons are done in
// INTEGER CENTS so float noise in Zuora balances (e.g. 0.30000000000000004) can never let an
// over-application through or refuse an exact one. Amounts handed back are derived from cents
// (`cents / 100`), so 8667 -> 86.67, never 86.67000000000001.

export type TargetKind = 'invoice' | 'debit-memo';

export type CreditMemoState = { number: string; status: string; unappliedAmount: number };
export type TargetState = { kind: TargetKind; number: string; status: string; balance: number };

/** Currency units -> integer cents. */
export function toCents(n: number): number {
  return Math.round(n * 100);
}

const fromCents = (c: number): number => c / 100;

/** Two-decimal display of a currency amount, rounded via cents. */
export function fmtMoney(n: number): string {
  return fromCents(toCents(n)).toFixed(2);
}

const targetLabel = (kind: TargetKind): string => (kind === 'invoice' ? 'invoice' : 'debit memo');

const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;

/**
 * Parse a `--amount` flag: a plain decimal > 0 with at most 2 decimals. Rejects exponent
 * notation, signs, whitespace, Infinity/NaN and sub-cent precision rather than rounding.
 */
export function parseAmount(raw: string): number {
  if (!AMOUNT_RE.test(raw)) {
    throw new Error(`--amount must be a number greater than 0 with at most 2 decimals (got "${raw}")`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || toCents(n) <= 0) {
    throw new Error(`--amount must be a number greater than 0 with at most 2 decimals (got "${raw}")`);
  }
  return n;
}

/** Validate a requested amount (> 0, finite, <= 2 decimals) and return it in cents. */
function requestedCents(requested: number): number {
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(`--amount must be greater than 0 (got ${requested})`);
  }
  const cents = toCents(requested);
  if (Math.abs(requested * 100 - cents) > 1e-6) {
    throw new Error(`--amount must have at most 2 decimal places (got ${requested})`);
  }
  if (cents <= 0) throw new Error(`--amount must be greater than 0 (got ${requested})`);
  return cents;
}

/**
 * Decide how much of a credit memo to apply to a target. Both documents must be Posted.
 * With `requested`, it is applied exactly or REFUSED (never capped) when it exceeds either the
 * CM's unapplied amount or the target's open balance. Without it, the default is the lesser of
 * the two; a default of 0 means there is nothing to apply (refused).
 */
export function planApplication(cm: CreditMemoState, target: TargetState, requested?: number): { amount: number } {
  const tLabel = targetLabel(target.kind);
  if (cm.status !== 'Posted') {
    throw new Error(`Cannot apply: credit memo ${cm.number} is ${cm.status}; only Posted documents can be applied`);
  }
  if (target.status !== 'Posted') {
    throw new Error(`Cannot apply: ${tLabel} ${target.number} is ${target.status}; only Posted documents can be applied`);
  }
  const cmCents = toCents(cm.unappliedAmount);
  const tCents = toCents(target.balance);
  const figures =
    `credit memo ${cm.number} has ${fmtMoney(cm.unappliedAmount)} unapplied and ` +
    `${tLabel} ${target.number} has ${fmtMoney(target.balance)} open`;

  if (requested === undefined) {
    const cents = Math.min(cmCents, tCents);
    if (cents <= 0) throw new Error(`Nothing to apply: ${figures}`);
    return { amount: fromCents(cents) };
  }

  const cents = requestedCents(requested);
  if (cents > cmCents || cents > tCents) {
    throw new Error(`Cannot apply ${fromCents(cents).toFixed(2)}: ${figures}`);
  }
  return { amount: fromCents(cents) };
}

/** Validate an unapply amount (required, > 0, <= 2 decimals). Zuora enforces the applied amount. */
export function planUnapplication(requested: number | undefined): { amount: number } {
  if (requested === undefined) throw new Error('unapply requires --amount <n>');
  return { amount: fromCents(requestedCents(requested)) };
}
