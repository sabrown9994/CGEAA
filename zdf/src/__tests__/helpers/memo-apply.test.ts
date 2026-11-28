import { describe, it, expect } from 'vitest';
import { toCents, fmtMoney, parseAmount, planApplication, planUnapplication } from '../../helpers/memo-apply.js';

const cm = (unappliedAmount: number, status = 'Posted') => ({ number: 'CMCG00055306', status, unappliedAmount });
const dm = (balance: number, status = 'Posted') => ({ kind: 'debit-memo' as const, number: 'DMCG00005277', status, balance });
const inv = (balance: number, status = 'Posted') => ({ kind: 'invoice' as const, number: 'INVCG01597313', status, balance });

describe('toCents / fmtMoney', () => {
  it('rounds to integer cents', () => {
    expect(toCents(86.67)).toBe(8667);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(2600)).toBe(260000);
    expect(toCents(0)).toBe(0);
  });
  it('formats with two decimals from cents', () => {
    expect(fmtMoney(0.30000000000000004)).toBe('0.30');
    expect(fmtMoney(2513.33)).toBe('2513.33');
    expect(fmtMoney(0)).toBe('0.00');
  });
});

describe('parseAmount', () => {
  it.each([['86.67', 86.67], ['100', 100], ['0.5', 0.5], ['0.01', 0.01]])('accepts %s', (raw, n) => {
    expect(parseAmount(raw)).toBe(n);
  });
  it.each(['86.675', 'abc', '-1', '0', '0.00', '1e3', '', ' 1', 'Infinity', 'NaN', '.5', '1.'])('rejects %j', (raw) => {
    expect(() => parseAmount(raw)).toThrow(/--amount/);
  });
});

describe('planApplication', () => {
  it('fixture: CM 86.67 -> DM 87.19 defaults to 86.67 exactly', () => {
    expect(planApplication(cm(86.67), dm(87.19))).toEqual({ amount: 86.67 });
  });
  it('fixture: CM 86.67 -> invoice open 2600 defaults to 86.67', () => {
    expect(planApplication(cm(86.67), inv(2600))).toEqual({ amount: 86.67 });
  });
  it('default caps to the target open balance (0.52) when it is the lesser', () => {
    expect(planApplication(cm(86.67), inv(0.52))).toEqual({ amount: 0.52 });
  });
  it('explicit amount within both limits is used as-is', () => {
    expect(planApplication(cm(86.67), inv(2600), 50.1)).toEqual({ amount: 50.1 });
  });
  it('explicit amount equal to both limits is allowed (exact, float-noise balances)', () => {
    expect(planApplication(cm(0.1 + 0.2), inv(0.30000000000000004), 0.3)).toEqual({ amount: 0.3 });
  });
  it('default amount is derived from cents (no float noise)', () => {
    const r = planApplication(cm(0.1 + 0.2), inv(5));
    expect(r.amount).toBe(0.3);
  });
  it('refuses --amount 100 from an 86.67 CM, naming both figures', () => {
    expect(() => planApplication(cm(86.67), inv(0.52), 100)).toThrow(
      'Cannot apply 100.00: credit memo CMCG00055306 has 86.67 unapplied and invoice INVCG01597313 has 0.52 open'
    );
  });
  it('refuses an amount above the target open balance (names the open balance)', () => {
    expect(() => planApplication(cm(86.67), inv(0.52), 86.67)).toThrow(
      'Cannot apply 86.67: credit memo CMCG00055306 has 86.67 unapplied and invoice INVCG01597313 has 0.52 open'
    );
  });
  it('refuses an amount above the CM unapplied for a debit-memo target', () => {
    expect(() => planApplication(cm(86.67), dm(87.19), 87.19)).toThrow(
      'Cannot apply 87.19: credit memo CMCG00055306 has 86.67 unapplied and debit memo DMCG00005277 has 87.19 open'
    );
  });
  it('refuses one cent over (no float tolerance)', () => {
    expect(() => planApplication(cm(86.67), dm(87.19), 86.68)).toThrow(/Cannot apply 86\.68/);
  });
  it.each([0, -1, NaN, Infinity])('refuses requested amount %s', (n) => {
    expect(() => planApplication(cm(86.67), dm(87.19), n)).toThrow(/greater than 0|amount/i);
  });
  it('refuses a requested amount with more than 2 decimals', () => {
    expect(() => planApplication(cm(86.67), dm(87.19), 1.005)).toThrow(/2 decimal/);
  });
  it('default = 0 -> nothing to apply, naming both balances', () => {
    expect(() => planApplication(cm(0), inv(0.52))).toThrow(
      'Nothing to apply: credit memo CMCG00055306 has 0.00 unapplied and invoice INVCG01597313 has 0.52 open'
    );
    expect(() => planApplication(cm(86.67), inv(0))).toThrow(/Nothing to apply: .*86\.67 unapplied.*0\.00 open/);
  });
  it('negative balances -> nothing to apply', () => {
    expect(() => planApplication(cm(86.67), inv(-5))).toThrow(/Nothing to apply/);
  });
  it.each(['Draft', 'Canceled', 'Error'])('refuses a %s credit memo, naming the status', (status) => {
    expect(() => planApplication(cm(86.67, status), inv(2600))).toThrow(
      `credit memo CMCG00055306 is ${status}; only Posted documents can be applied`
    );
  });
  it.each(['Draft', 'Canceled'])('refuses a %s target, naming the status', (status) => {
    expect(() => planApplication(cm(86.67), dm(87.19, status))).toThrow(
      `debit memo DMCG00005277 is ${status}; only Posted documents can be applied`
    );
    expect(() => planApplication(cm(86.67), inv(2600, status), 1)).toThrow(`invoice INVCG01597313 is ${status}`);
  });
});

describe('planUnapplication', () => {
  it('returns the amount from cents', () => {
    expect(planUnapplication(86.67)).toEqual({ amount: 86.67 });
  });
  it.each([undefined, 0, -1, NaN])('requires an amount > 0 (%s)', (n) => {
    expect(() => planUnapplication(n as number | undefined)).toThrow(/--amount/);
  });
});
