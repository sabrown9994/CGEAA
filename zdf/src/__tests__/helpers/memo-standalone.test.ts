import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAtLeast = vi.hoisted(() => vi.fn());
const mockVersion = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({
  apiGet: vi.fn(), apiPost: vi.fn(), apiPut: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn(),
  setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000,
  zuoraVersionAtLeast: mockAtLeast, getZuoraVersion: mockVersion,
}));
vi.mock('../../helpers/output.js', () => ({ output: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: mockWarn } }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));

import {
  normalizeChargeLines,
  assertNoTaxOverrides,
  buildStandaloneBody,
  formatMemoSummary,
  resolveCreateMode,
} from '../../helpers/memo-standalone.js';

// FINT-17214 ticket bodies, copied verbatim from
// FinSys/Zuora/zdf-output/fint-17214/create-bodies/{04-debit-memo-child-offset-replica,PROD-05-debit-memo-child-offset-CMCG00056656}.json
const TICKET_04 = {
  accountId: '8a3681c984ae21d60184bf7c78b1326f',
  reasonCode: 'One Time Charge',
  comment: 'DM generated to offset CMCG00056656 - system generated on the wrong account due to SUB ownership change',
  autoPost: true,
  charges: [
    { serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 },
  ],
  autoPay: false,
};
const TICKET_PROD_05 = { ...TICKET_04, autoPost: false };

const PRPC = '8a3684e48a649c0e018a696c084f1e09';

beforeEach(() => {
  vi.clearAllMocks();
  mockAtLeast.mockReturnValue(false);
  mockVersion.mockReturnValue(undefined);
});

describe('normalizeChargeLines', () => {
  it('default version: new shape (productRatePlanChargeId+amount) is emitted as chargeId+memoItemAmount', () => {
    const out = normalizeChargeLines([{ productRatePlanChargeId: PRPC, amount: 86.67, serviceStartDate: '2026-11-30' }]);
    expect(out).toEqual([{ chargeId: PRPC, memoItemAmount: 86.67, serviceStartDate: '2026-11-30' }]);
    // "No header" is decided by the active version being unset (task 13 F3), not by the >= 330 test.
    expect(mockVersion).toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('default version: old shape passes through unchanged', () => {
    const out = normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 10, serviceEndDate: '2026-11-30' }]);
    expect(out).toEqual([{ chargeId: PRPC, memoItemAmount: 10, serviceEndDate: '2026-11-30' }]);
  });

  it('330.0: old shape (chargeId+memoItemAmount) is emitted as productRatePlanChargeId+amount', () => {
    mockAtLeast.mockReturnValue(true);
    mockVersion.mockReturnValue('330.0');
    const out = normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 86.67, comment: 'x' }]);
    expect(out).toEqual([{ productRatePlanChargeId: PRPC, amount: 86.67, comment: 'x' }]);
  });

  it('330.0: new shape passes through unchanged', () => {
    mockAtLeast.mockReturnValue(true);
    mockVersion.mockReturnValue('330.0');
    const out = normalizeChargeLines([{ productRatePlanChargeId: PRPC, amount: 5 }]);
    expect(out).toEqual([{ productRatePlanChargeId: PRPC, amount: 5 }]);
  });

  it('unverified version (set, < 330): lines are sent exactly as written, one warning (task 13 F3)', () => {
    mockVersion.mockReturnValue('257.0');
    const lines = [{ chargeId: PRPC, memoItemAmount: 1, x: 1 }, { productRatePlanChargeId: PRPC, amount: 2 }];
    expect(normalizeChargeLines(lines)).toEqual(lines);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      '--zuora-version 257.0: charge field names for this version are not verified; sending your charge lines as written ' +
      '(verified: no header → chargeId+memoItemAmount; 330.0 → productRatePlanChargeId+amount)'
    );
  });

  it('unverified version still validates (mixed shape, missing id, bad amount) and does not warn on refusal', () => {
    mockVersion.mockReturnValue('329.0');
    expect(() => normalizeChargeLines([{ chargeId: PRPC, amount: 1 }])).toThrow(/charges\[0\] mixes/);
    expect(() => normalizeChargeLines([{ amount: 1 }])).toThrow(/charges\[0\] has no charge identifier/);
    expect(() => normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 0 }])).toThrow(/charges\[0\] amount/);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('verified modes (unset / 330) never warn', () => {
    normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 1 }]);
    mockAtLeast.mockReturnValue(true);
    mockVersion.mockReturnValue('330.0');
    normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 1 }]);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('never mutates the input lines', () => {
    const input = [{ productRatePlanChargeId: PRPC, amount: 1 }];
    const snapshot = JSON.parse(JSON.stringify(input));
    normalizeChargeLines(input);
    expect(input).toEqual(snapshot);
  });

  it('rejects a line carrying BOTH shapes\' keys, naming the line index', () => {
    expect(() => normalizeChargeLines([
      { chargeId: PRPC, memoItemAmount: 1 },
      { chargeId: PRPC, productRatePlanChargeId: PRPC, amount: 1 },
    ])).toThrow(/charges\[1\]/);
    expect(() => normalizeChargeLines([{ chargeId: PRPC, memoItemAmount: 1, amount: 1 }])).toThrow(/charges\[0\]/);
    expect(() => normalizeChargeLines([{ productRatePlanChargeId: PRPC, memoItemAmount: 1 }])).toThrow(/charges\[0\]/);
  });

  it('rejects a line with neither identifier, naming the line index', () => {
    expect(() => normalizeChargeLines([{ amount: 1 }])).toThrow(/charges\[0\].*(chargeId|productRatePlanChargeId)/);
    expect(() => normalizeChargeLines([{ chargeId: '  ', memoItemAmount: 1 }])).toThrow(/charges\[0\]/);
  });

  it.each([
    ['missing', undefined],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['string', '86.67'],
    ['negative', -1],
    ['zero', 0],
    ['null', null],
  ])('rejects a %s amount, naming the line index', (_label, amount) => {
    const line: Record<string, unknown> = { chargeId: PRPC };
    if (amount !== undefined) line['memoItemAmount'] = amount;
    expect(() => normalizeChargeLines([line])).toThrow(/charges\[0\].*amount/);
  });

  it('rejects a non-object line', () => {
    expect(() => normalizeChargeLines([null as unknown as Record<string, unknown>])).toThrow(/charges\[0\]/);
  });
});

describe('assertNoTaxOverrides', () => {
  const MSG_TOP = 'Charge-based debit memos are always tax-calculated by the tax engine; remove taxItems/taxAutoCalculation from the body';

  it('passes a body with no tax fields', () => {
    expect(() => assertNoTaxOverrides('debit-memo', TICKET_04)).not.toThrow();
  });

  it('rejects top-level taxItems with the exact message', () => {
    expect(() => assertNoTaxOverrides('debit-memo', { ...TICKET_04, taxItems: [] })).toThrow(MSG_TOP);
  });

  it('rejects top-level taxAutoCalculation:false (presence, not truthiness)', () => {
    expect(() => assertNoTaxOverrides('debit-memo', { ...TICKET_04, taxAutoCalculation: false })).toThrow(MSG_TOP);
  });

  it('rejects nested charges[i].taxItems and names the line', () => {
    const body = { charges: [{ chargeId: PRPC, memoItemAmount: 1 }, { chargeId: PRPC, memoItemAmount: 1, taxItems: [{ taxAmount: 0.4 }] }] };
    expect(() => assertNoTaxOverrides('debit-memo', body)).toThrow(`${MSG_TOP} (charges[1].taxItems)`);
  });

  it('rejects nested charges[i].taxAutoCalculation:false', () => {
    const body = { charges: [{ chargeId: PRPC, memoItemAmount: 1, taxAutoCalculation: false }] };
    expect(() => assertNoTaxOverrides('debit-memo', body)).toThrow(`${MSG_TOP} (charges[0].taxAutoCalculation)`);
  });

  it('rejects tax keys at ANY depth and reports the path (items[0].taxItems, deep objects)', () => {
    expect(() => assertNoTaxOverrides('debit-memo', { items: [{ invoiceItemId: 'ii', taxItems: [] }] })).toThrow(`${MSG_TOP} (items[0].taxItems)`);
    expect(() => assertNoTaxOverrides('debit-memo', { charges: [{ extra: { deeper: [{ taxAutoCalculation: true }] } }] }))
      .toThrow(`${MSG_TOP} (charges[0].extra.deeper[0].taxAutoCalculation)`);
    expect(() => assertNoTaxOverrides('debit-memo', { taxItems: [] })).toThrow(`${MSG_TOP} (taxItems)`);
  });

  it('does not walk _zdf or custom (__c) fields', () => {
    expect(() => assertNoTaxOverrides('debit-memo', { _zdf: { sandbox: { taxItems: 1 } }, Note__c: { taxItems: 1 } })).not.toThrow();
  });

  it('uses "credit memos" for the credit-memo kind', () => {
    expect(() => assertNoTaxOverrides('credit-memo', { taxItems: [] })).toThrow(
      'Charge-based credit memos are always tax-calculated by the tax engine; remove taxItems/taxAutoCalculation from the body'
    );
  });

  it('keys are case-sensitive exact matches (TaxItems is not treated as taxItems)', () => {
    expect(() => assertNoTaxOverrides('debit-memo', { TaxItems: [] })).not.toThrow();
  });
});

describe('buildStandaloneBody', () => {
  it('FINT-17214 PROD-05 body → chargeId/memoItemAmount, autoPay:false, autoPost:false, reasonCode/comment passed through', () => {
    const out = buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: '8a3681c984ae21d60184bf7c78b1326f' });
    expect(out).toEqual({
      accountId: '8a3681c984ae21d60184bf7c78b1326f',
      reasonCode: 'One Time Charge',
      comment: 'DM generated to offset CMCG00056656 - system generated on the wrong account due to SUB ownership change',
      autoPost: false,
      autoPay: false,
      charges: [{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 }],
    });
  });

  it('FINT-17214 04 body (autoPost:true) now THROWS without --post', () => {
    expect(() => buildStandaloneBody('debit-memo', TICKET_04, { account: '8a3681c984ae21d60184bf7c78b1326f' }))
      .toThrow('body sets autoPost:true; pass --post to confirm posting immediately (default is Draft so tax can be reviewed first)');
  });

  it('FINT-17214 04 body passes with --post (flag confirms the body value)', () => {
    const out = buildStandaloneBody('debit-memo', TICKET_04, { account: '8a3681c984ae21d60184bf7c78b1326f', post: true });
    expect(out['autoPost']).toBe(true);
    expect(out['autoPay']).toBe(false);
  });

  it('defaults autoPost and autoPay to false when absent from the body and no flags', () => {
    const out = buildStandaloneBody('debit-memo', { charges: [{ chargeId: PRPC, memoItemAmount: 1 }] }, { account: 'A0001' });
    expect(out['autoPost']).toBe(false);
    expect(out['autoPay']).toBe(false);
    expect(out['accountNumber']).toBe('A0001');
    expect(out).not.toHaveProperty('accountId');
  });

  it('--post / --auto-pay override a body false', () => {
    const out = buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: '8a3681c984ae21d60184bf7c78b1326f', post: true, autoPay: true });
    expect(out['autoPost']).toBe(true);
    expect(out['autoPay']).toBe(true);
  });

  it('body autoPay:true THROWS without --auto-pay; passes with it', () => {
    expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, autoPay: true }, { account: '8a3681c984ae21d60184bf7c78b1326f' }))
      .toThrow(/body sets autoPay:true; pass --auto-pay to confirm/);
    const out = buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, autoPay: true }, { account: '8a3681c984ae21d60184bf7c78b1326f', autoPay: true });
    expect(out['autoPay']).toBe(true);
  });

  it('result is autoPost false unless --post and autoPay false unless --auto-pay (body false / absent)', () => {
    const { autoPost: _p, autoPay: _a, ...bare } = TICKET_PROD_05;
    for (const b of [TICKET_PROD_05, bare]) {
      const out = buildStandaloneBody('debit-memo', b, { account: '8a3681c984ae21d60184bf7c78b1326f' });
      expect(out['autoPost']).toBe(false);
      expect(out['autoPay']).toBe(false);
    }
  });

  it.each(['items', 'invoiceItems', 'debitMemoItems', 'creditMemoItems'])('rejects invoice-path item array "%s"', (k) => {
    expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, [k]: [] }, { account: '8a3681c984ae21d60184bf7c78b1326f' }))
      .toThrow(new RegExp(`${k} belongs to the invoice-scoped create \\(--invoice\\)`));
  });

  it.each(['id', 'number', 'memoNumber', 'status', 'invoiceId', 'totalAmount', 'taxAmount', 'balance', 'createdDate', 'updatedDate'])(
    'rejects read-only field "%s"', (k) => {
      expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, [k]: 'x' }, { account: '8a3681c984ae21d60184bf7c78b1326f' }))
        .toThrow(new RegExp(`${k} is a read-only field`));
    });

  it('a valid body with a __c custom field still passes (and is sent through)', () => {
    const out = buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, Ticket__c: 'FINT-17214', status__c: 'x' }, { account: '8a3681c984ae21d60184bf7c78b1326f' });
    expect(out['Ticket__c']).toBe('FINT-17214');
    expect(out['status__c']).toBe('x');
  });

  it('credit memos never get an autoPay added (but autoPost defaults to false)', () => {
    const out = buildStandaloneBody('credit-memo', { charges: [{ chargeId: PRPC, memoItemAmount: 1 }] }, { account: 'A0001' });
    expect(out).not.toHaveProperty('autoPay');
    expect(out['autoPost']).toBe(false);
  });

  it('strips _zdf from the outbound body and does not mutate the input', () => {
    const raw = { ...TICKET_PROD_05, _zdf: { sandbox: { id: 'x', key: 'DM-1' } } };
    const snapshot = JSON.parse(JSON.stringify(raw));
    const out = buildStandaloneBody('debit-memo', raw, { account: '8a3681c984ae21d60184bf7c78b1326f' });
    expect(out).not.toHaveProperty('_zdf');
    expect(raw).toEqual(snapshot);
  });

  it('32-hex --account → accountId (case-insensitive hex match with body accountId)', () => {
    const out = buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: '8A3681C984AE21D60184BF7C78B1326F' });
    expect(out).not.toHaveProperty('accountNumber');
    expect(out['accountId']).toBe('8A3681C984AE21D60184BF7C78B1326F');
  });

  it('same-field-type conflict (accountId vs 32-hex flag) → throws', () => {
    expect(() => buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: 'ffffffffffffffffffffffffffffffff' }))
      .toThrow(/accountId.*conflicts/);
  });

  it('same-field-type conflict (accountNumber vs number flag) → throws', () => {
    expect(() => buildStandaloneBody('debit-memo', { accountNumber: 'A0002', charges: [{ chargeId: PRPC, memoItemAmount: 1 }] }, { account: 'A0001' }))
      .toThrow(/accountNumber.*conflicts/);
  });

  it('different field types: the flag wins and the body account field is removed (exactly one sent)', () => {
    const out = buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: 'ACG00004692' });
    expect(out['accountNumber']).toBe('ACG00004692');
    expect(out).not.toHaveProperty('accountId');
  });

  it('body carrying BOTH account fields: a matching-type equal value is kept, the other removed', () => {
    const out = buildStandaloneBody('debit-memo', { accountId: '8a3681c984ae21d60184bf7c78b1326f', accountNumber: 'ACG00004692', charges: [{ chargeId: PRPC, memoItemAmount: 1 }] }, { account: 'ACG00004692' });
    expect(out['accountNumber']).toBe('ACG00004692');
    expect(out).not.toHaveProperty('accountId');
  });

  it('rejects a non-boolean body autoPost/autoPay (e.g. the string "true")', () => {
    expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, autoPost: 'true' }, { account: 'ACG00004692' })).toThrow(/autoPost must be true or false/);
    expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, autoPay: 'false' }, { account: 'ACG00004692' })).toThrow(/autoPay must be true or false/);
  });

  it('rejects a blank --account', () => {
    expect(() => buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: '  ' })).toThrow(/--account/);
  });

  it('rejects tax overrides before anything else', () => {
    expect(() => buildStandaloneBody('debit-memo', { ...TICKET_PROD_05, taxItems: [] }, { account: 'ACG00004692' }))
      .toThrow(/always tax-calculated/);
  });

  it('requires a non-empty charges[] array', () => {
    expect(() => buildStandaloneBody('debit-memo', { accountId: '8a3681c984ae21d60184bf7c78b1326f' }, { account: '8a3681c984ae21d60184bf7c78b1326f' }))
      .toThrow(/charges/);
    expect(() => buildStandaloneBody('debit-memo', { charges: [] }, { account: 'A1' })).toThrow(/charges/);
  });

  it('rejects a non-object body', () => {
    expect(() => buildStandaloneBody('debit-memo', [] as unknown as Record<string, unknown>, { account: 'A1' })).toThrow(/JSON object/);
  });

  it('normalises charge lines for 330.0', () => {
    mockAtLeast.mockReturnValue(true);
    mockVersion.mockReturnValue('330.0');
    const out = buildStandaloneBody('debit-memo', TICKET_PROD_05, { account: '8a3681c984ae21d60184bf7c78b1326f' });
    expect(out['charges']).toEqual([{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', productRatePlanChargeId: PRPC, amount: 86.67 }]);
  });
});

describe('resolveCreateMode', () => {
  it('neither flag → error naming both', () => {
    expect(() => resolveCreateMode('debit-memo', {})).toThrow(/--invoice.*--account/);
  });
  it('both flags → error', () => {
    expect(() => resolveCreateMode('debit-memo', { invoice: 'I', account: 'A' })).toThrow(/mutually exclusive/);
  });
  it('--auto-pay / --post with --invoice → error', () => {
    expect(() => resolveCreateMode('debit-memo', { invoice: 'I', autoPay: true })).toThrow(/--auto-pay.*--account/);
    expect(() => resolveCreateMode('debit-memo', { invoice: 'I', post: true })).toThrow(/--post.*--account/);
  });
  it('--auto-pay on a credit memo → error, even with --account', () => {
    expect(() => resolveCreateMode('credit-memo', { account: 'A', autoPay: true })).toThrow(/--auto-pay.*debit memos only/);
  });
  it('returns the mode', () => {
    expect(resolveCreateMode('debit-memo', { invoice: 'I' })).toBe('invoice');
    expect(resolveCreateMode('debit-memo', { account: 'A', autoPay: true, post: true })).toBe('account');
    expect(resolveCreateMode('credit-memo', { account: 'A', post: true })).toBe('account');
  });
});

describe('formatMemoSummary', () => {
  it('prints number, id, status, total (totalAmount), tax total and each tax line', () => {
    const lines = formatMemoSummary('debit-memo',
      { id: 'dm-id', number: 'DM00001', status: 'Draft', totalAmount: 87.19, amount: 99, taxAmount: 0.52 },
      [
        { name: 'STATE TAX', jurisdiction: 'MASSACHUSETTS', taxRate: 0.0046, taxAmount: 0.4, taxDate: '2026-11-25' },
        { Name: 'CITY TAX', Jurisdiction: 'BOSTON', TaxRate: 0.0014, TaxAmount: 0.12, TaxDate: '2026-11-25' },
      ]);
    const text = lines.join('\n');
    expect(text).toContain('DM00001');
    expect(text).toContain('dm-id');
    expect(text).toContain('Draft');
    expect(text).toContain('87.19');
    expect(text).not.toContain('99');
    expect(text).toContain('0.52');
    expect(text).toMatch(/STATE TAX.*MASSACHUSETTS.*0\.0046.*0\.4.*2026-11-25/);
    expect(text).toMatch(/CITY TAX.*BOSTON.*0\.0014.*0\.12.*2026-11-25/);
  });

  it('falls back to amount when totalAmount is absent, and to memoNumber', () => {
    const text = formatMemoSummary('credit-memo', { id: 'cm', memoNumber: 'CM9', status: 'Posted', amount: 12.5, taxAmount: 0 }, []).join('\n');
    expect(text).toContain('CM9');
    expect(text).toContain('12.5');
    expect(text).toMatch(/Tax lines: none/);
  });

  it('says tax lines are unavailable when they could not be fetched', () => {
    const text = formatMemoSummary('debit-memo', { id: 'x', status: 'Draft' }, undefined).join('\n');
    expect(text).toMatch(/unavailable/);
  });
});
