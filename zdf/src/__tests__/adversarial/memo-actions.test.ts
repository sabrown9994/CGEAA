import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ADVERSARIAL: post / apply / unapply driven through the REAL buildProgram() + runCommand +
// memo-actions + memo-apply. Only the network verbs, auth and output are mocked (non-production env).

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPut = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPut: mockApiPut, apiPost: mockApiPost, apiDelete: vi.fn(), apiQuery: vi.fn().mockResolvedValue([]) };
});

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';
import { parseAmount, planApplication, planUnapplication, toCents, fmtMoney } from '../../helpers/memo-apply.js';

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;

async function run(...args: string[]): Promise<number> {
  try {
    await buildProgram().parseAsync(['node', 'zdf', ...args]);
    return 0;
  } catch (e) {
    const m = /^exit (\d+)$/.exec((e as Error).message);
    if (m) return Number(m[1]);
    throw e;
  }
}
const errText = () => mockOutput.error.mock.calls.map((c) => String(c[0])).join('\n');
const allText = () =>
  [mockOutput.error, mockOutput.warn, mockOutput.info, mockOutput.success].flatMap((m) => m.mock.calls.map((c) => String(c[0]))).join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => exitSpy.mockRestore());

// ---------------------------------------------------------------------------------------------
describe('ADVERSARIAL post', () => {
  describe.each(['debit-memo', 'credit-memo'])('post %s', (kind) => {
    it.each(['Posted', 'Canceled', 'Error', 'PendingForTax', 'draft', 'DRAFT', undefined, null, ''])(
      'status %j is refused with zero PUT (only the exact "Draft" posts)',
      async (status) => {
        mockApiGet.mockResolvedValue({ id: 'M1', number: 'X', status });
        expect(await run('post', kind, 'X')).toBe(1);
        expect(mockApiPut).not.toHaveBeenCalled();
      }
    );

    it('double post: second run sees Posted and does not PUT again', async () => {
      let status = 'Draft';
      mockApiGet.mockImplementation(async () => ({ id: 'M1', status }));
      mockApiPut.mockImplementation(async () => { status = 'Posted'; return { success: true }; });
      expect(await run('post', kind, 'M1')).toBe(0);
      expect(await run('post', kind, 'M1')).toBe(1);
      expect(mockApiPut).toHaveBeenCalledTimes(1);
      expect(errText()).toMatch(/already Posted; nothing changed/);
    });

    it.each([
      ['a body without id', { status: 'Draft' }],
      ['a list response (GET on a blank key hits the list endpoint)', { success: true, creditMemos: [{ id: 'other', status: 'Draft' }], debitMemos: [{ id: 'other', status: 'Draft' }] }],
      ['success:false', { success: false, reasons: [{ code: 1, message: 'not found' }] }],
      ['numeric id', { id: 12, status: 'Draft' }],
      ['null', null],
    ])('memo lookup returning %s → refused, zero PUT', async (_l, res) => {
      mockApiGet.mockResolvedValue(res);
      expect(await run('post', kind, 'X')).toBe(1);
      expect(mockApiPut).not.toHaveBeenCalled();
    });

    it('ids containing / ? # % are URL-encoded in the lookup (no path traversal into another endpoint)', async () => {
      mockApiGet.mockResolvedValue({ id: 'M1', status: 'Posted' });
      await run('post', kind, '../invoices/I1?x=1#%2F');
      expect(mockApiGet.mock.calls[0][0]).toBe(`/v1/${kind}s/${encodeURIComponent('../invoices/I1?x=1#%2F')}`);
      expect(String(mockApiGet.mock.calls[0][0])).not.toContain('/invoices/I1');
    });

    it('PUT uses the RESOLVED id (not the number typed by the user)', async () => {
      mockApiGet.mockResolvedValue({ id: 'real-id', status: 'Draft' });
      mockApiPut.mockResolvedValue({ success: true });
      await run('post', kind, 'DM-0001');
      expect(mockApiPut).toHaveBeenCalledWith(`/v1/${kind}s/real-id/post`, {});
    });

    it('PUT success:false → exit 1, no "may have been recorded" hint (definite refusal)', async () => {
      mockApiGet.mockResolvedValue({ id: 'M1', status: 'Draft' });
      mockApiPut.mockResolvedValue({ success: false, reasons: [{ code: 5, message: 'tax pending' }] });
      expect(await run('post', kind, 'M1')).toBe(1);
      expect(errText()).toMatch(/tax pending/);
      expect(errText()).not.toMatch(/may have been recorded/);
    });

    it.each([
      ['4xx', { statusCode: 400, message: 'bad', errors: [] }, false],
      ['429', { statusCode: 429, message: 'slow down', errors: [] }, false],
      ['5xx', { statusCode: 502, message: 'gateway', errors: [] }, true],
      ['network Error', new Error('ECONNRESET'), true],
      ['string throw', 'boom', true],
      ['undefined throw', undefined, true],
      ['circular object throw', (() => { const o: Record<string, unknown> = {}; o.self = o; return o; })(), true],
    ])('PUT failure %s → exit 1, readable, hint=%s, never [object Object]', async (_l, err, hint) => {
      mockApiGet.mockResolvedValue({ id: 'M1', status: 'Draft' });
      mockApiPut.mockRejectedValue(err);
      expect(await run('post', kind, 'M1')).toBe(1);
      expect(errText()).not.toContain('[object Object]');
      if (hint) expect(errText()).toMatch(/may have been recorded/);
      else expect(errText()).not.toMatch(/may have been recorded/);
    });

    it('re-read failure after a successful post is a warning, exit 0 (never a retry-inviting failure)', async () => {
      mockApiGet.mockResolvedValueOnce({ id: 'M1', status: 'Draft' }).mockRejectedValueOnce({ statusCode: 500, message: 'x', errors: [] });
      mockApiPut.mockResolvedValue({ success: true });
      expect(await run('post', kind, 'M1')).toBe(0);
      expect(mockApiPut).toHaveBeenCalledTimes(1);
      expect(allText()).toMatch(/memo was posted; could not re-read it/);
      expect(allText()).not.toContain('[object Object]');
    });
  });
});

// ---------------------------------------------------------------------------------------------
type Docs = { cm?: Record<string, unknown>; inv?: Record<string, unknown>; dm?: Record<string, unknown> };
function route(d: Docs): void {
  mockApiGet.mockImplementation(async (url: string) => {
    if (url.startsWith('/v1/credit-memos/')) return d.cm;
    if (url.startsWith('/v1/invoices/')) return d.inv;
    if (url.startsWith('/v1/debit-memos/')) return d.dm;
    throw new Error(`unexpected ${url}`);
  });
}
const CM = (o: Record<string, unknown> = {}) => ({ id: 'C1', number: 'CM1', status: 'Posted', unappliedAmount: 86.67, ...o });
const INV = (o: Record<string, unknown> = {}) => ({ id: 'I1', invoiceNumber: 'INV1', status: 'Posted', balance: 2600, ...o });
const DM = (o: Record<string, unknown> = {}) => ({ id: 'D1', number: 'DM1', status: 'Posted', balance: 87.19, ...o });

describe('ADVERSARIAL apply credit-memo', () => {
  it('fixture: 86.67 CM → 87.19 DM applies exactly 86.67 (not a float-noisy value)', async () => {
    route({ cm: CM(), dm: DM() });
    mockApiPut.mockResolvedValue({ success: true });
    expect(await run('apply', 'credit-memo', 'CM1', '--debit-memo', 'DM1')).toBe(0);
    expect(mockApiPut).toHaveBeenCalledWith('/v1/credit-memos/C1/apply', { debitMemos: [{ debitMemoId: 'D1', amount: 86.67 }] });
  });

  it('float noise balances: CM 0.30000000000000004 vs --amount 0.3 is allowed exactly; 0.31 refused', async () => {
    route({ cm: CM({ unappliedAmount: 0.1 + 0.2 }), inv: INV({ balance: 0.3 }) });
    mockApiPut.mockResolvedValue({ success: true });
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', '0.3')).toBe(0);
    expect((mockApiPut.mock.calls[0][1] as { invoices: { amount: number }[] }).invoices[0].amount).toBe(0.3);
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', '0.31')).toBe(1);
    expect(mockApiPut).toHaveBeenCalledTimes(1);
  });

  it('default amount with float-noise balances is a clean 2-decimal number', async () => {
    route({ cm: CM({ unappliedAmount: 86.67000000000002 }), inv: INV({ balance: 1000 }) });
    mockApiPut.mockResolvedValue({ success: true });
    await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1');
    expect((mockApiPut.mock.calls[0][1] as { invoices: { amount: number }[] }).invoices[0].amount).toBe(86.67);
  });

  it.each([
    ['--amount 100 from an 86.67 CM (AC-3.4)', CM(), INV(), '100'],
    ['--amount over the target open balance (0.52 open)', CM(), INV({ balance: 0.52 }), '0.53'],
    ['one cent over the CM', CM(), INV(), '86.68'],
  ])('REFUSES (never caps) %s: exit 1, zero PUT, message names both figures', async (_l, cm, inv, amt) => {
    route({ cm, inv });
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', amt)).toBe(1);
    expect(mockApiPut).not.toHaveBeenCalled();
    expect(errText()).toMatch(/unapplied/);
    expect(errText()).toMatch(/open/);
  });

  it.each([
    ['CM Draft', CM({ status: 'Draft' }), INV()],
    ['CM Canceled', CM({ status: 'Canceled' }), INV()],
    ['CM posted lower-case', CM({ status: 'posted' }), INV()],
    ['target Draft', CM(), INV({ status: 'Draft' })],
    ['target Canceled', CM(), INV({ status: 'Canceled' })],
    ['target status missing', CM(), INV({ status: undefined })],
    ['negative CM unapplied', CM({ unappliedAmount: -5 }), INV()],
    ['negative target balance', CM(), INV({ balance: -5 })],
    ['zero target balance (fully paid)', CM(), INV({ balance: 0 })],
    ['zero CM unapplied', CM({ unappliedAmount: 0 }), INV()],
    ['sub-cent CM unapplied 0.004', CM({ unappliedAmount: 0.004 }), INV()],
    ['unappliedAmount missing', CM({ unappliedAmount: undefined }), INV()],
    ['unappliedAmount string', CM({ unappliedAmount: '86.67' }), INV()],
    ['unappliedAmount null', CM({ unappliedAmount: null }), INV()],
    ['balance missing', CM(), INV({ balance: undefined })],
    ['balance string', CM(), INV({ balance: '2600' })],
    ['balance object', CM(), INV({ balance: { value: 1 } })],
    ['invoice not found (no id)', CM(), { success: true }],
    ['invoice success:false', CM(), { success: false, reasons: [{ code: 1, message: 'nf' }] }],
  ])('%s → refused, zero PUT', async (_l, cm, inv) => {
    route({ cm, inv });
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1')).toBe(1);
    expect(mockApiPut).not.toHaveBeenCalled();
    expect(errText()).not.toContain('[object Object]');
  });

  it('NaN / Infinity balances (as could arrive from a non-JSON mock) are refused, not treated as 0 or full', async () => {
    for (const v of [NaN, Infinity, -Infinity]) {
      route({ cm: CM({ unappliedAmount: v }), inv: INV() });
      expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1')).toBe(1);
      route({ cm: CM(), inv: INV({ balance: v }) });
      expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1')).toBe(1);
    }
    expect(mockApiPut).not.toHaveBeenCalled();
  });

  it.each(['86.670', '1e3', ' 5 ', '5.', '.5', '0x10', '٣', '+5', '-0', '-5', '0', '0.00', '0.001', 'Infinity', 'NaN', '', '5,00', '1_000', '５'])(
    '--amount %j is rejected BEFORE any network call',
    async (amt) => {
      route({ cm: CM(), inv: INV() });
      expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', amt)).toBe(1);
      expect(mockApiGet).not.toHaveBeenCalled();
      expect(mockApiPut).not.toHaveBeenCalled();
    }
  );

  it('both / neither target flags → exit 1, zero network (also with an empty-string target)', async () => {
    expect(await run('apply', 'credit-memo', 'CM1')).toBe(1);
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'I', '--debit-memo', 'D')).toBe(1);
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'I', '--debit-memo', '')).toBe(1);
    expect(mockApiGet).not.toHaveBeenCalled();
    expect(mockApiPut).not.toHaveBeenCalled();
  });

  it('target ids with / ? # % are encoded on lookup; the PUT body carries the RESOLVED target id', async () => {
    route({ cm: CM(), inv: INV({ id: 'I-resolved' }) });
    mockApiPut.mockResolvedValue({ success: true });
    await run('apply', 'credit-memo', 'a/b?c', '--invoice', '../x#%', '--amount', '1');
    const urls = mockApiGet.mock.calls.map((c) => String(c[0]));
    expect(urls).toContain(`/v1/credit-memos/${encodeURIComponent('a/b?c')}`);
    expect(urls).toContain(`/v1/invoices/${encodeURIComponent('../x#%')}`);
    expect(mockApiPut).toHaveBeenCalledWith('/v1/credit-memos/C1/apply', { invoices: [{ invoiceId: 'I-resolved', amount: 1 }] });
  });

  it.each([
    ['5xx', { statusCode: 503, message: 'busy', errors: [] }, true],
    ['network', new Error('ETIMEDOUT'), true],
    ['4xx', { statusCode: 422, message: 'exceeds', errors: [{ code: 'X', message: 'no' }] }, false],
  ])('apply PUT %s → exit 1; hint (with before-figures) only when possibly committed', async (_l, err, hint) => {
    route({ cm: CM(), inv: INV() });
    mockApiPut.mockRejectedValue(err);
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', '10')).toBe(1);
    if (hint) {
      expect(errText()).toMatch(/may have been recorded/);
      expect(errText()).toMatch(/unapplied 86\.67, open balance 2600\.00; requested 10\.00/);
    } else expect(errText()).not.toMatch(/may have been recorded/);
    expect(mockApiPut).toHaveBeenCalledTimes(1);
  });

  it('re-read failure after a successful apply only warns (exit 0)', async () => {
    let n = 0;
    mockApiGet.mockImplementation(async (url: string) => {
      n += 1;
      if (n > 2) throw 'gone';
      return url.startsWith('/v1/credit-memos/') ? CM() : INV();
    });
    mockApiPut.mockResolvedValue({ success: true });
    expect(await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1')).toBe(0);
    expect(allText()).toMatch(/application succeeded; could not re-read/);
  });

  it('prints CM unapplied and target open balance BEFORE the PUT (AC-3.2)', async () => {
    const order: string[] = [];
    route({ cm: CM(), inv: INV() });
    mockOutput.info.mockImplementation((m: string) => order.push(`info:${m}`));
    mockApiPut.mockImplementation(async () => { order.push('PUT'); return { success: true }; });
    await run('apply', 'credit-memo', 'CM1', '--invoice', 'INV1');
    const stateIdx = order.findIndex((x) => /unapplied 86\.67 \| Invoice INV1: open balance 2600\.00/.test(x));
    expect(stateIdx).toBeGreaterThanOrEqual(0);
    expect(stateIdx).toBeLessThan(order.indexOf('PUT'));
  });
});

describe('ADVERSARIAL unapply credit-memo', () => {
  it('requires --amount (rejected before any network call)', async () => {
    expect(await run('unapply', 'credit-memo', 'CM1', '--invoice', 'INV1')).toBe(1);
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('unapply more than applied: client sends exactly the requested amount once; Zuora 4xx refusal is surfaced without a retry hint', async () => {
    route({ cm: CM({ unappliedAmount: 0 }), dm: DM({ balance: 0.52 }) });
    mockApiPut.mockRejectedValue({ statusCode: 400, message: 'The amount exceeds the applied amount', errors: [] });
    expect(await run('unapply', 'credit-memo', 'CM1', '--debit-memo', 'DM1', '--amount', '999.99')).toBe(1);
    expect(mockApiPut).toHaveBeenCalledTimes(1);
    expect(mockApiPut).toHaveBeenCalledWith('/v1/credit-memos/C1/unapply', { debitMemos: [{ debitMemoId: 'D1', amount: 999.99 }] });
    expect(errText()).toMatch(/exceeds the applied amount/);
  });

  it.each(['1e3', '-1', '0', '0.001', ' 1'])('--amount %j rejected pre-network', async (a) => {
    expect(await run('unapply', 'credit-memo', 'CM1', '--invoice', 'INV1', '--amount', a)).toBe(1);
    expect(mockApiGet).not.toHaveBeenCalled();
  });
});

describe('ADVERSARIAL memo-apply pure maths', () => {
  it('parseAmount accepts only ASCII plain decimals', () => {
    expect(parseAmount('86.67')).toBe(86.67);
    expect(parseAmount('007')).toBe(7);
    expect(parseAmount('0.01')).toBe(0.01);
    for (const bad of ['٣', '５', '1e2', '1.234', '-1', '+1', ' 1', '1 ', '1.', '.1', '0', '0.0', '00.00', 'Infinity']) {
      expect(() => parseAmount(bad)).toThrow();
    }
  });

  it('every 2-decimal amount 0.01..20.00 round-trips through cents exactly (no float drift accepted or refused wrongly)', () => {
    for (let c = 1; c <= 2000; c++) {
      const s = (c / 100).toFixed(2);
      const n = parseAmount(s);
      expect(toCents(n)).toBe(c);
      const plan = planApplication(
        { number: 'C', status: 'Posted', unappliedAmount: n },
        { kind: 'invoice', number: 'I', status: 'Posted', balance: n },
        n
      );
      expect(plan.amount).toBe(c / 100);
      expect(fmtMoney(plan.amount)).toBe(s);
    }
  });

  it('planApplication with requested NaN / Infinity / negative / sub-cent throws', () => {
    const cm = { number: 'C', status: 'Posted', unappliedAmount: 100 };
    const t = { kind: 'debit-memo' as const, number: 'D', status: 'Posted', balance: 100 };
    for (const r of [NaN, Infinity, -1, 0, 0.001, 1.005, -0]) expect(() => planApplication(cm, t, r)).toThrow();
    expect(() => planUnapplication(NaN)).toThrow();
    expect(() => planUnapplication(0.005)).toThrow();
  });
});
