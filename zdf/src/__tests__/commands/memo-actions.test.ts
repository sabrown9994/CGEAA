import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const mockGet = vi.hoisted(() => vi.fn());
const mockPut = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPut: mockPut, apiPost: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn(), setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));
vi.mock('../../helpers/dependency-graph.js', () => ({
  setNoDependency: vi.fn(), setMaxTraversalNodes: vi.fn(), setMaxItems: vi.fn(), MAX_TRAVERSAL_NODES: 500, FETCH_ALL_ITEMS_MAX: 5000,
}));
vi.mock('../../helpers/production-guard.js', () => ({ confirmProduction: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));
const mockInfo = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const mockError = vi.hoisted(() => vi.fn());
const mockSuccess = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({ output: { success: mockSuccess, info: mockInfo, warn: mockWarn, error: mockError } }));

import { register, resolveMemo } from '../../commands/memo-actions.js';

class ProcessExit extends Error { constructor(public code: number) { super(`exit ${code}`); } }
vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new ProcessExit(c ?? 0); }) as never);

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
}
async function run(argv: string[]): Promise<number> {
  try { await makeProgram().parseAsync(['node', 'zdf', ...argv]); return 0; }
  catch (e) { if (e instanceof ProcessExit) return e.code; throw e; }
}
const allOut = () => [...mockInfo.mock.calls, ...mockWarn.mock.calls, ...mockSuccess.mock.calls].map(c => String(c[0])).join('\n');
const errOut = () => mockError.mock.calls.map(c => String(c[0])).join('\n');

const draft = { id: 'ID1', debitMemoNumber: 'DM-1', status: 'Draft', amount: 100, taxAmount: 8, balance: 0 };

beforeEach(() => { vi.clearAllMocks(); });

describe('resolveMemo', () => {
  it('GETs by encoded key and returns the record', async () => {
    mockGet.mockResolvedValue(draft);
    expect(await resolveMemo('debit-memo', 'DM 1')).toEqual(draft);
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/DM%201');
  });
  it('throws not found when the body has no id', async () => {
    mockGet.mockResolvedValue({});
    await expect(resolveMemo('credit-memo', 'X')).rejects.toThrow('credit-memo X not found');
  });
  it('throws on rejected read', async () => {
    mockGet.mockResolvedValue({ success: false, reasons: [{ code: 1, message: 'bad' }] });
    await expect(resolveMemo('debit-memo', 'X')).rejects.toThrow(/rejected/);
  });
});

describe('post debit-memo', () => {
  it('Draft -> exactly one PUT to /post with {} and prints before/after', async () => {
    mockGet.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, status: 'Posted', balance: 108 });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'ID1'])).toBe(0);
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/ID1/post', {});
    const out = allOut();
    expect(out).toContain('Posted');
    expect(out).toContain('108');
    expect(out).toMatch(/cannot be unposted or deleted/);
  });
  it('uses the memo real id when a number is given', async () => {
    mockGet.mockResolvedValue(draft);
    mockPut.mockResolvedValue({ success: true });
    await run(['post', 'debit-memo', 'DM-1']);
    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/ID1/post', {});
  });
  it('Posted -> error, no PUT', async () => {
    mockGet.mockResolvedValue({ ...draft, status: 'Posted' });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('debit-memo DM-1 is already Posted; nothing changed');
  });
  it('Canceled -> error naming status, no PUT', async () => {
    mockGet.mockResolvedValue({ ...draft, status: 'Canceled' });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('already Canceled');
  });
  it('PUT success:false surfaces the error', async () => {
    mockGet.mockResolvedValue(draft);
    mockPut.mockResolvedValue({ success: false, reasons: [{ code: 5, message: 'nope' }] });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).toContain('nope');
  });
  it('post-read failure after successful post: warns, exit 0', async () => {
    mockGet.mockResolvedValueOnce(draft).mockRejectedValueOnce(new Error('boom'));
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(0);
    expect(mockWarn.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/memo was posted; could not re-read it: .*boom/);
  });
});

describe('post credit-memo', () => {
  it('posts and prints unappliedAmount', async () => {
    const cm = { id: 'C1', creditMemoNumber: 'CM-1', status: 'Draft', amount: 50, taxAmount: 4, balance: 0, unappliedAmount: 0 };
    mockGet.mockResolvedValueOnce(cm).mockResolvedValueOnce({ ...cm, status: 'Posted', unappliedAmount: 54 });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'credit-memo', 'CM-1'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/C1/post', {});
    expect(allOut()).toMatch(/unappliedAmount[^\n]*54/);
  });
});

describe('post output — live intQA shapes (task 13 F6)', () => {
  // Trimmed live GET /v1/{kind}s/{key} records: the number field is `number`; credit memos carry
  // `unappliedAmount` and NO `balance`; debit memos carry `balance`.
  const CM_DRAFT = { success: true, id: '8a8aa1c3a212aa7e01a2149f48562c71', number: 'CMCG00055561', status: 'Draft', amount: 86.67, taxAmount: 0, unappliedAmount: 86.67, source: 'AdhocFromPrpc', sourceId: null };
  const DM_DRAFT = { success: true, id: '8a8aa198a212aa7501a2149cddf3782b', number: 'DMCG00005274', status: 'Draft', amount: 86.67, taxAmount: 0, balance: 86.67, autoPay: false };

  it('post credit-memo <id>: names the memo by number, prints unappliedAmount, never "balance=undefined"', async () => {
    mockGet.mockResolvedValueOnce(CM_DRAFT).mockResolvedValueOnce({ ...CM_DRAFT, status: 'Posted' });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'credit-memo', CM_DRAFT.id])).toBe(0);
    expect(mockInfo).toHaveBeenCalledWith('About to post — credit-memo CMCG00055561: status=Draft, amount=86.67, taxAmount=0');
    expect(mockSuccess).toHaveBeenCalledWith('Posted — credit-memo CMCG00055561: status=Posted, amount=86.67, taxAmount=0, unappliedAmount=86.67');
    expect(allOut()).not.toContain('undefined');
    expect(allOut()).not.toContain('balance=');
  });

  it('post debit-memo <number>: prints balance, named by number', async () => {
    mockGet.mockResolvedValueOnce(DM_DRAFT).mockResolvedValueOnce({ ...DM_DRAFT, status: 'Posted' });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'DMCG00005274'])).toBe(0);
    expect(mockSuccess).toHaveBeenCalledWith('Posted — debit-memo DMCG00005274: status=Posted, amount=86.67, taxAmount=0, balance=86.67');
  });

  it('already Posted, given the id: the refusal names the memo number', async () => {
    mockGet.mockResolvedValue({ ...CM_DRAFT, status: 'Posted' });
    expect(await run(['post', 'credit-memo', CM_DRAFT.id])).toBe(1);
    expect(errOut()).toContain('credit-memo CMCG00055561 is already Posted; nothing changed');
  });

  it('a missing field prints n/a, never the literal undefined', async () => {
    const { taxAmount: _t, ...noTax } = DM_DRAFT;
    mockGet.mockResolvedValueOnce(noTax).mockResolvedValueOnce({ ...noTax, status: 'Posted', balance: undefined });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'DMCG00005274'])).toBe(0);
    expect(mockSuccess).toHaveBeenCalledWith('Posted — debit-memo DMCG00005274: status=Posted, amount=86.67, taxAmount=n/a, balance=n/a');
    expect(allOut()).not.toContain('undefined');
  });
});

// ---------------------------------------------------------------------------
// apply / unapply credit-memo (AC-3)
// ---------------------------------------------------------------------------

const CM = { id: 'CMID', number: 'CMCG00055306', status: 'Posted', unappliedAmount: 86.67 };
const DM = { id: 'DMID', number: 'DMCG00005277', status: 'Posted', balance: 87.19 };
const INV = { id: 'INVID', invoiceNumber: 'INVCG01597313', status: 'Posted', balance: 2600 };

/** Route GETs by path suffix: `before` routes until a PUT has happened, then `after` routes take precedence. */
function routeGets(before: Record<string, unknown>, after: Record<string, unknown> = {}) {
  mockGet.mockImplementation(async (path: string) => {
    const afterKey = mockPut.mock.calls.length > 0 ? Object.keys(after).find(k => path.endsWith(k)) : undefined;
    if (afterKey) return after[afterKey];
    const k = Object.keys(before).find(key => path.endsWith(key));
    if (!k) return { success: false, reasons: [{ code: 404, message: `no route ${path}` }] };
    return before[k];
  });
}
const putBody = () => mockPut.mock.calls[0][1] as Record<string, Array<Record<string, unknown>>>;

describe('apply credit-memo', () => {
  it('fixture: CM 86.67 -> DM 87.19: PUT amount exactly 86.67; post-state CM 0.00, DM 0.52', async () => {
    routeGets(
      { '/v1/credit-memos/CMCG00055306': CM, '/v1/debit-memos/DMCG00005277': DM, '/v1/credit-memos/CMID': CM, '/v1/debit-memos/DMID': DM },
      { '/v1/credit-memos/CMID': { ...CM, unappliedAmount: 0 }, '/v1/debit-memos/DMID': { ...DM, balance: 0.52 } },
    );
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['apply', 'credit-memo', 'CMCG00055306', '--debit-memo', 'DMCG00005277'])).toBe(0);
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut.mock.calls[0][0]).toBe('/v1/credit-memos/CMID/apply');
    expect(putBody()).toEqual({ debitMemos: [{ debitMemoId: 'DMID', amount: 86.67 }] });
    expect(putBody().debitMemos[0].amount).toBe(86.67);
    const out = allOut();
    expect(out).toContain('Credit memo CMCG00055306: unapplied 86.67 | Debit memo DMCG00005277: open balance 87.19');
    expect(out).toContain('Credit memo CMCG00055306: unapplied 0.00 | Debit memo DMCG00005277: open balance 0.52');
  });

  it('prints the before-state BEFORE the PUT', async () => {
    routeGets({ '/v1/credit-memos/CM-K': CM, '/v1/debit-memos/DM-K': DM, '/v1/credit-memos/CMID': CM, '/v1/debit-memos/DMID': DM });
    let printedBeforePut = false;
    mockPut.mockImplementation(async () => {
      printedBeforePut = allOut().includes('unapplied 86.67 | Debit memo DMCG00005277: open balance 87.19');
      return { success: true };
    });
    expect(await run(['apply', 'credit-memo', 'CM-K', '--debit-memo', 'DM-K'])).toBe(0);
    expect(printedBeforePut).toBe(true);
  });

  it('fixture: CM 86.67 -> invoice open 2600: PUT amount 86.67; post-state invoice 2513.33', async () => {
    routeGets(
      { '/v1/credit-memos/CMCG00055308': { ...CM, number: 'CMCG00055308' }, '/v1/invoices/INVCG01597313': INV, '/v1/credit-memos/CMID': CM, '/v1/invoices/INVID': INV },
      { '/v1/credit-memos/CMID': { ...CM, number: 'CMCG00055308', unappliedAmount: 0 }, '/v1/invoices/INVID': { ...INV, balance: 2513.33 } },
    );
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['apply', 'credit-memo', 'CMCG00055308', '--invoice', 'INVCG01597313'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/CMID/apply', { invoices: [{ invoiceId: 'INVID', amount: 86.67 }] });
    const out = allOut();
    expect(out).toContain('Credit memo CMCG00055308: unapplied 86.67 | Invoice INVCG01597313: open balance 2600.00');
    expect(out).toContain('Credit memo CMCG00055308: unapplied 0.00 | Invoice INVCG01597313: open balance 2513.33');
  });

  it('fixture: --amount 100 from an 86.67 CM -> exit 1, ZERO PUT, message names both figures', async () => {
    routeGets({ '/v1/credit-memos/CMCG00055306': CM, '/v1/invoices/INVCG01597313': INV });
    expect(await run(['apply', 'credit-memo', 'CMCG00055306', '--invoice', 'INVCG01597313', '--amount', '100'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('Cannot apply 100.00: credit memo CMCG00055306 has 86.67 unapplied and invoice INVCG01597313 has 2600.00 open');
    expect(allOut()).toContain('Credit memo CMCG00055306: unapplied 86.67 | Invoice INVCG01597313: open balance 2600.00');
  });

  it('fixture: invoice open 0.52, no --amount -> applies exactly 0.52 and names the open balance', async () => {
    const paid = { ...INV, balance: 0.52 };
    routeGets({ '/v1/credit-memos/CMCG00055308': CM, '/v1/invoices/INVCG01597313': paid, '/v1/credit-memos/CMID': CM, '/v1/invoices/INVID': paid });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['apply', 'credit-memo', 'CMCG00055308', '--invoice', 'INVCG01597313'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/CMID/apply', { invoices: [{ invoiceId: 'INVID', amount: 0.52 }] });
    const out = allOut();
    expect(out).toContain('Invoice INVCG01597313: open balance 0.52');
    expect(out).toMatch(/applying 0\.52.*open balance 0\.52/i);
  });

  it('explicit --amount above the invoice open balance (0.52) is REFUSED, not capped', async () => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/invoices/INV': { ...INV, balance: 0.52 } });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV', '--amount', '86.67'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('has 0.52 open');
  });

  it('float-noise balances are handled via cents', async () => {
    const cm = { ...CM, unappliedAmount: 0.1 + 0.2 };
    const inv = { ...INV, balance: 0.30000000000000004 };
    routeGets({ '/v1/credit-memos/CM': cm, '/v1/invoices/INV': inv, '/v1/credit-memos/CMID': cm, '/v1/invoices/INVID': inv });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV', '--amount', '0.3'])).toBe(0);
    expect(putBody().invoices[0].amount).toBe(0.3);
    expect(allOut()).toContain('unapplied 0.30 | Invoice INVCG01597313: open balance 0.30');
  });

  it.each(['Draft', 'Canceled'])('%s credit memo -> refused, zero PUT', async (status) => {
    routeGets({ '/v1/credit-memos/CM': { ...CM, status }, '/v1/invoices/INV': INV });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain(`credit memo CMCG00055306 is ${status}`);
  });

  it.each(['Draft', 'Canceled'])('%s target -> refused, zero PUT', async (status) => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/debit-memos/DM': { ...DM, status } });
    expect(await run(['apply', 'credit-memo', 'CM', '--debit-memo', 'DM', '--amount', '1'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain(`debit memo DMCG00005277 is ${status}`);
  });

  it('nothing to apply (CM unapplied 0) -> refused naming both balances', async () => {
    routeGets({ '/v1/credit-memos/CM': { ...CM, unappliedAmount: 0 }, '/v1/invoices/INV': INV });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/Nothing to apply: .*0\.00 unapplied.*2600\.00 open/);
  });

  it.each([
    ['CM unappliedAmount missing', { '/v1/credit-memos/CM': { ...CM, unappliedAmount: undefined }, '/v1/invoices/INV': INV }, /unapplied amount/i],
    ['CM unappliedAmount non-numeric', { '/v1/credit-memos/CM': { ...CM, unappliedAmount: 'lots' }, '/v1/invoices/INV': INV }, /unapplied amount/i],
    ['invoice balance missing', { '/v1/credit-memos/CM': CM, '/v1/invoices/INV': { ...INV, balance: undefined } }, /balance/i],
    ['invoice balance null', { '/v1/credit-memos/CM': CM, '/v1/invoices/INV': { ...INV, balance: null } }, /balance/i],
  ])('%s -> throws, zero PUT', async (_n, routes, re) => {
    routeGets(routes as Record<string, unknown>);
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(re);
  });

  it('invoice not found (success:false) -> exit 1, zero PUT', async () => {
    routeGets({ '/v1/credit-memos/CM': CM });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'NOPE'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/rejected the invoice fetch/);
  });

  it('invoice body with no id -> not found, zero PUT', async () => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/invoices/INV': { balance: 5 } });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('invoice INV not found');
  });

  it('URL-encodes the invoice key', async () => {
    routeGets({ '/v1/credit-memos/CM': CM });
    await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV 1/2']);
    expect(mockGet).toHaveBeenCalledWith('/v1/invoices/INV%201%2F2');
  });

  it.each([
    [['--invoice', 'I', '--debit-memo', 'D']],
    [[]],
  ])('target flags %j (neither/both) -> exit 1 before any network call', async (flags) => {
    expect(await run(['apply', 'credit-memo', 'CM', ...flags])).toBe(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/exactly one of --invoice or --debit-memo/);
  });

  it.each(['86.675', 'abc', '-1', '0', '1e3'])('--amount %s -> exit 1 before any network call', async (amt) => {
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'I', `--amount=${amt}`])).toBe(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/--amount/);
  });

  it('PUT success:false -> exit 1 with reason', async () => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/invoices/INV': INV });
    mockPut.mockResolvedValue({ success: false, reasons: [{ code: 7, message: 'denied' }] });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(errOut()).toContain('denied');
  });

  it('re-read failure after a successful PUT -> warns, exit 0', async () => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/invoices/INV': INV });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['apply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(0);
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/application succeeded; could not re-read/);
  });
});

describe('unapply credit-memo', () => {
  it('requires --amount: exit 1 before any network call', async () => {
    expect(await run(['unapply', 'credit-memo', 'CM', '--invoice', 'INV'])).toBe(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/--amount/);
  });

  it.each(['0', '-1', '86.675'])('--amount %s rejected before any network call', async (amt) => {
    expect(await run(['unapply', 'credit-memo', 'CM', '--debit-memo', 'D', `--amount=${amt}`])).toBe(1);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('requires exactly one target flag', async () => {
    expect(await run(['unapply', 'credit-memo', 'CM', '--amount', '1'])).toBe(1);
    expect(mockGet).not.toHaveBeenCalled();
    expect(errOut()).toMatch(/exactly one of --invoice or --debit-memo/);
  });

  it('invoice: PUT /unapply with invoices body; before/after printed', async () => {
    const cm0 = { ...CM, unappliedAmount: 0 };
    const inv0 = { ...INV, balance: 2513.33 };
    routeGets(
      { '/v1/credit-memos/CM': cm0, '/v1/invoices/INV': inv0, '/v1/credit-memos/CMID': cm0, '/v1/invoices/INVID': inv0 },
      { '/v1/credit-memos/CMID': { ...CM, unappliedAmount: 86.67 }, '/v1/invoices/INVID': { ...INV, balance: 2600 } },
    );
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['unapply', 'credit-memo', 'CM', '--invoice', 'INV', '--amount', '86.67'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/CMID/unapply', { invoices: [{ invoiceId: 'INVID', amount: 86.67 }] });
    const out = allOut();
    expect(out).toContain('Credit memo CMCG00055306: unapplied 0.00 | Invoice INVCG01597313: open balance 2513.33');
    expect(out).toContain('Credit memo CMCG00055306: unapplied 86.67 | Invoice INVCG01597313: open balance 2600.00');
  });

  it('debit memo: PUT /unapply with debitMemos body (no balance pre-check)', async () => {
    routeGets({ '/v1/credit-memos/CM': { ...CM, unappliedAmount: 0 }, '/v1/debit-memos/DM': { ...DM, balance: 0.52 } });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['unapply', 'credit-memo', 'CM', '--debit-memo', 'DM', '--amount', '86.67'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/CMID/unapply', { debitMemos: [{ debitMemoId: 'DMID', amount: 86.67 }] });
  });

  it('PUT success:false -> exit 1', async () => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/debit-memos/DM': DM });
    mockPut.mockResolvedValue({ success: false, reasons: [{ code: 9, message: 'not applied' }] });
    expect(await run(['unapply', 'credit-memo', 'CM', '--debit-memo', 'DM', '--amount', '1'])).toBe(1);
    expect(errOut()).toContain('not applied');
  });
});

// ---------------------------------------------------------------------------
// Possibly-committed PUT hint (non-idempotent writes): transport / 5xx errors
// carry a re-check hint; definite refusals (4xx, success:false) do not.
// ---------------------------------------------------------------------------

const HINT = /may have been recorded by Zuora even though no definitive response was received/;
const networkErr = () => Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
const http5xx = { statusCode: 503, message: 'Service Unavailable', errors: [] };
const http4xx = { statusCode: 400, message: 'Invalid amount for application', errors: [{ code: '53100020', message: 'Invalid amount for application' }] };
const rejected200 = { success: false, reasons: [{ code: 53100320, message: 'amount exceeds balance' }] };

describe.each([
  ['apply', ['--invoice', 'INV', '--amount', '10']],
  ['unapply', ['--invoice', 'INV', '--amount', '10']],
])('%s credit-memo: PUT failure classification', (verb, flags) => {
  beforeEach(() => {
    routeGets({ '/v1/credit-memos/CM': CM, '/v1/invoices/INV': INV });
  });
  const argv = () => [verb, 'credit-memo', 'CM', ...flags];

  it('network error with no response -> hint naming the documents and before-figures, original reason kept, exit 1', async () => {
    mockPut.mockRejectedValue(networkErr());
    expect(await run(argv())).toBe(1);
    const err = errOut();
    expect(err).toContain('timeout of 30000ms exceeded');
    expect(err).toMatch(HINT);
    expect(err).toContain(`The ${verb} request may have been recorded`);
    expect(err).toContain('Before retrying, re-check credit memo CMCG00055306 unapplied amount and invoice INVCG01597313 open balance');
    expect(err).toContain('86.67');
    expect(err).toContain('2600.00');
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it('HTTP 5xx -> hint, exit 1', async () => {
    mockPut.mockRejectedValue(http5xx);
    expect(await run(argv())).toBe(1);
    expect(errOut()).toMatch(HINT);
    expect(errOut()).toContain('Service Unavailable');
  });

  it('HTTP 4xx with a Zuora error body -> definite refusal, no hint, exit 1', async () => {
    mockPut.mockRejectedValue(http4xx);
    expect(await run(argv())).toBe(1);
    expect(errOut()).toContain('Invalid amount for application');
    expect(errOut()).not.toMatch(HINT);
  });

  it('success:false 200 -> rejection, no hint, exit 1', async () => {
    mockPut.mockResolvedValue(rejected200);
    expect(await run(argv())).toBe(1);
    expect(errOut()).toContain('amount exceeds balance');
    expect(errOut()).not.toMatch(HINT);
  });

  it('HTTP 408 (a proxy timeout; the backend may have committed) -> hint like a transport failure, exit 1 (questionable #9)', async () => {
    mockPut.mockRejectedValue({ statusCode: 408, message: 'Request Timeout', errors: [] });
    expect(await run(argv())).toBe(1);
    expect(errOut()).toMatch(HINT);
    expect(errOut()).toContain('Request Timeout');
  });

  it('HTTP 409 stays a definite refusal (no hint)', async () => {
    mockPut.mockRejectedValue({ statusCode: 409, message: 'Conflict', errors: [] });
    expect(await run(argv())).toBe(1);
    expect(errOut()).toContain('Conflict');
    expect(errOut()).not.toMatch(HINT);
  });
});

describe('post: PUT failure classification', () => {
  beforeEach(() => { mockGet.mockResolvedValue(draft); });
  const POST_HINT = 'The post request may have been recorded by Zuora even though no definitive response was received. Re-check debit-memo DM-1 status before retrying (a Posted memo cannot be unposted).';

  it('network error with no response -> post hint, original reason kept, exit 1', async () => {
    mockPut.mockRejectedValue(networkErr());
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).toContain('timeout of 30000ms exceeded');
    expect(errOut()).toContain(POST_HINT);
  });
  it('HTTP 5xx -> post hint, exit 1', async () => {
    mockPut.mockRejectedValue(http5xx);
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).toContain(POST_HINT);
  });
  it('HTTP 4xx -> no hint, exit 1', async () => {
    mockPut.mockRejectedValue(http4xx);
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).toContain('Invalid amount for application');
    expect(errOut()).not.toMatch(HINT);
  });
  it('success:false 200 -> no hint, exit 1', async () => {
    mockPut.mockResolvedValue(rejected200);
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).not.toMatch(HINT);
  });
});
