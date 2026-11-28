import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL: list credit-memos|debit-memos, create bill-run wait/report, reasonText in traversal
// warnings. REAL buildProgram / runCommand / list-memos / bill-run-documents; network verbs, auth and
// output mocked; fake timers for polling.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
const mockApiQuery = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: mockApiPost, apiPut: vi.fn(), apiDelete: vi.fn(), apiQuery: mockApiQuery };
});

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';
import { waitForBillRun, listBillRunDocuments, isTerminalStatus } from '../../helpers/bill-run-documents.js';
import { setMaxItems, FETCH_ALL_ITEMS_MAX } from '../../helpers/dependency-graph.js';

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void; mockClear: () => void };
let exitSpy: Spy;
let logSpy: Spy;
let tmp: string;
const ACCT = '8a3681c984ae21d60184bf7c78b1326f';

async function run(...args: string[]): Promise<number> {
  vi.useFakeTimers();
  const p = buildProgram().parseAsync(['node', 'zdf', ...args]).then(() => 0, (e: Error) => {
    const m = /^exit (\d+)$/.exec(e.message);
    if (m) return Number(m[1]);
    throw e;
  });
  await vi.runAllTimersAsync();
  const code = await p;
  vi.useRealTimers();
  return code;
}
const texts = () =>
  [mockOutput.error, mockOutput.warn, mockOutput.info, mockOutput.success, logSpy as unknown as typeof mockOutput.info]
    .flatMap((m) => m.mock.calls.map((c) => c.map(String).join(' ')))
    .join('\n');
const tableRows = () => logSpy.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setMaxItems(FETCH_ALL_ITEMS_MAX);
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  mockApiQuery.mockResolvedValue([]);
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-list-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  exitSpy.mockRestore();
  logSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

describe('ADVERSARIAL list credit-memos | debit-memos', () => {
  it('requires --account; bad --date rejected before any call', async () => {
    expect(await run('list', 'credit-memos')).toBe(1);
    for (const d of ['2026-1-1', '20261130', '2026-11-30T00:00', ' 2026-11-30', "2026-11-30'"]) {
      expect(await run('list', 'debit-memos', '--account', ACCT, '--date', d)).toBe(1);
    }
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('nextPage cycle (A→B→A) stops with a warning instead of looping forever', async () => {
    mockApiGet.mockImplementation(async (url: string) =>
      url.includes('page=2')
        ? { creditMemos: [{ number: 'CM2', status: 'Posted' }], nextPage: `https://rest.test.zuora.com/v1/credit-memos?accountId=${ACCT}&pageSize=40` }
        : { creditMemos: [{ number: 'CM1', status: 'Posted' }], nextPage: 'https://rest.test.zuora.com/v1/credit-memos?page=2' });
    expect(await run('list', 'credit-memos', '--account', ACCT)).toBe(0);
    expect(mockApiGet.mock.calls.length).toBeLessThanOrEqual(3);
    expect(texts()).toMatch(/nextPage repeated/);
  });

  it('self-referencing nextPage stops', async () => {
    mockApiGet.mockImplementation(async (url: string) => ({ debitMemos: [{ number: 'X' }], nextPage: url }));
    expect(await run('list', 'debit-memos', '--account', ACCT)).toBe(0);
    expect(mockApiGet).toHaveBeenCalledTimes(1);
  });

  it('list key casing variants are all accepted (debitmemos / DEBITMEMOS)', async () => {
    for (const key of ['debitmemos', 'DEBITMEMOS', 'DebitMemos']) {
      logSpy.mockClear();
      mockApiGet.mockResolvedValue({ [key]: [{ number: 'DM-K', status: 'Posted', amount: 1, taxAmount: 0, balance: 1 }] });
      await run('list', 'debit-memos', '--account', ACCT);
      expect(tableRows().some((r) => r.startsWith('DM-K\t'))).toBe(true);
    }
  });

  it('missing list key / empty page → 0 memos, no crash', async () => {
    mockApiGet.mockResolvedValue({ success: true });
    expect(await run('list', 'credit-memos', '--account', ACCT)).toBe(0);
    expect(texts()).toMatch(/0 credit memo\(s\)/);
  });

  it('--max-items caps scanned memos with a warning', async () => {
    let n = 0;
    mockApiGet.mockImplementation(async () => ({ creditMemos: Array.from({ length: 40 }, () => ({ number: `CM${n++}` })), nextPage: `/v1/credit-memos?p=${n}` }));
    expect(await run('--max-items', '50', 'list', 'credit-memos', '--account', ACCT)).toBe(0);
    expect(tableRows().length - 1).toBe(50);
    expect(texts()).toMatch(/stopped after 50 memos/);
  });

  it('--source-id uses a BR NUMBER directly (no bill-run GET) and matches it client-side; --status is case-insensitive', async () => {
    // Live intQA (task 13 F1/F12): memos carry the bill-run NUMBER in sourceId; GET /v1/bill-runs/{number} fails.
    mockApiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/v1/bill-runs/')) throw new Error(`must not GET ${url}`);
      return { creditmemos: [
        { number: 'A', sourceId: 'BR-1', status: 'Posted' },
        { number: 'B', sourceId: 'other', status: 'Posted' },
        { number: 'C', sourceId: 'BR-1', status: 'Draft' },
        { number: 'D', sourceId: 'br-id', status: 'Posted' },
      ] };
    });
    expect(await run('list', 'credit-memos', '--account', ACCT, '--source-id', 'BR-1', '--status', 'posted')).toBe(0);
    const rows = tableRows().slice(1);
    expect(rows.map((r) => r.split('\t')[0])).toEqual(['A']);
    expect(mockApiGet.mock.calls.some((c) => String(c[0]).startsWith('/v1/bill-runs/'))).toBe(false);
  });

  it('account number is URL-encoded when resolved', async () => {
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/accounts/') ? { basicInfo: { id: ACCT } } : { creditMemos: [] }));
    await run('list', 'credit-memos', '--account', 'A/1?x#');
    expect(mockApiGet.mock.calls[0][0]).toBe(`/v1/accounts/${encodeURIComponent('A/1?x#')}`);
  });
});

describe('ADVERSARIAL waitForBillRun / listBillRunDocuments', () => {
  it('tolerates 3 consecutive poll failures, the 4th throws a readable "was created … check its status" error', async () => {
    vi.useFakeTimers();
    mockApiGet.mockRejectedValue({ statusCode: 503, message: 'busy', errors: [] });
    const p = waitForBillRun('br1', { intervalMs: 10, timeoutMs: 100000, retryDelayMs: 1 }).then(() => null, (e: Error) => e);
    await vi.runAllTimersAsync();
    const e = await p;
    vi.useRealTimers();
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toMatch(/after 4 consecutive poll failures: HTTP 503: busy/);
    expect((e as Error).message).toMatch(/was created/);
    expect(mockApiGet).toHaveBeenCalledTimes(4);
  });

  it('a failure streak broken by a success resets the counter', async () => {
    vi.useFakeTimers();
    const seq = ['f', 'f', 'f', 'ok', 'f', 'f', 'f', 'done'];
    let i = 0;
    mockApiGet.mockImplementation(async () => {
      const s = seq[i++];
      if (s === 'f') throw new Error('x');
      return { status: s === 'done' ? 'Completed' : 'Processing' };
    });
    const p = waitForBillRun('br1', { intervalMs: 10, timeoutMs: 100000, retryDelayMs: 1 });
    await vi.runAllTimersAsync();
    expect((await p)['status']).toBe('Completed');
    vi.useRealTimers();
  });

  it('timeout returns the last record with a warning (never hangs)', async () => {
    vi.useFakeTimers();
    mockApiGet.mockResolvedValue({ status: 'Processing', billRunNumber: 'BR-9' });
    const p = waitForBillRun('br1', { intervalMs: 1000, timeoutMs: 5000 });
    await vi.runAllTimersAsync();
    expect((await p)['status']).toBe('Processing');
    vi.useRealTimers();
    expect(mockOutput.warn.mock.calls.some((c) => /Timed out after 5000ms/.test(String(c[0])))).toBe(true);
    expect(mockApiGet.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('terminal status matching is case-insensitive; null/undefined/objects are non-terminal', () => {
    for (const s of ['Completed', 'COMPLETED', 'posted', 'Error', 'Canceled', 'cancelled']) expect(isTerminalStatus(s)).toBe(true);
    for (const s of [undefined, null, '', 'Pending', { status: 'Completed' }, ['Completed ']]) expect(isTerminalStatus(s)).toBe(false);
  });

  it('debit memos are never looked up (no bill-run link on this tenant, task 13 F2), even if the endpoint would return rows', async () => {
    mockApiGet.mockImplementation(async (url: string) =>
      url.startsWith('/v1/debit-memos')
        ? { debitmemos: [{ id: 'd1', number: 'DM1', sourceId: 'BR-1' }] }
        : { creditmemos: [] });
    const docs = await listBillRunDocuments('br-id', 'BR-1');
    expect(docs).not.toHaveProperty('debitMemos');
    expect(mockApiGet.mock.calls.some((c) => String(c[0]).startsWith('/v1/debit-memos'))).toBe(false);
    expect(mockApiQuery.mock.calls.some((c) => /DebitMemo/i.test(String(c[0])))).toBe(false);
  });

  it('pagination: cycle stops, and page cap (10) marks the lookup truncated', async () => {
    mockApiGet.mockImplementation(async (url: string) => ({ creditMemos: [{ id: url, memoNumber: 'x', sourceId: 'BR-1' }], debitMemos: [], nextPage: `${url}&n=1` }));
    const docs = await listBillRunDocuments('br-id', 'BR-1');
    expect(docs.creditMemos.length).toBe(10);
    expect(mockOutput.warn.mock.calls.some((c) => /truncated/.test(String(c[0])))).toBe(true);
  });

  it('ZOQL bill-run id is the one Zuora returned; invoice numbers from either casing', async () => {
    mockApiQuery.mockResolvedValue([{ Id: 'i1', InvoiceNumber: 'INV1' }, { id: 'i2', invoiceNumber: 'INV2' }]);
    mockApiGet.mockResolvedValue({});
    const docs = await listBillRunDocuments('br-id', 'BR-1');
    expect(mockApiQuery.mock.calls[0][0]).toBe("SELECT Id, InvoiceNumber FROM Invoice WHERE BillRunId = 'br-id'");
    expect(docs.invoices).toEqual([{ id: 'i1', number: 'INV1' }, { id: 'i2', number: 'INV2' }]);
  });
});

describe('ADVERSARIAL create bill-run (command)', () => {
  const bodyFile = (b: unknown) => { const p = join(tmp, `br-${Math.random().toString(36).slice(2)}.json`); writeFileSync(p, JSON.stringify(b)); return p; };

  it('Error status → exit 1 with readable error text (object errorMessage never [object Object])', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiGet.mockResolvedValue({ status: 'Error', billRunNumber: 'BR-1', errorMessage: { code: 'E', detail: 'no accounts' } });
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(1);
    expect(texts()).toMatch(/Bill run BR-1 failed: .*no accounts/);
    expect(texts()).not.toContain('[object Object]');
  });

  it('zero documents → warning with the target date', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/bill-runs/') ? { status: 'Completed', billRunNumber: 'BR-1' } : {}));
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2020-01-01' }))).toBe(0);
    expect(texts()).toMatch(/Bill run BR-1 generated no invoices or credit memos \(debit memos cannot be attributed on this tenant\); target date 2020-01-01/);
  });

  it('--no-wait makes exactly one POST and no polling', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    expect(await run('create', 'bill-run', 'n', '--no-wait', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(0);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('counts and numbers are printed; no [object Object] even when a memo number is missing', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiQuery.mockResolvedValue([{ Id: 'i1', InvoiceNumber: 'INV1' }]);
    mockApiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/v1/bill-runs/')) return { status: 'Completed', billRunNumber: 'BR-1' };
      if (url.startsWith('/v1/credit-memos')) return { creditMemos: [{ id: 'c1', memoNumber: 'CM1', sourceId: 'BR-1' }, { id: 'c2', sourceId: 'BR-1' }] };
      throw new Error(`unexpected GET ${url}`); // no debit-memo lookup (task 13 F2)
    });
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(0);
    expect(texts()).toMatch(/1 invoice\(s\): INV1/);
    expect(texts()).toMatch(/2 credit memo\(s\): CM1, c2/);
    expect(texts()).toMatch(/debit memos: not attributable to a bill run on this tenant — list them with: list debit-memos --account <acct> --date <invoice date>/);
    expect(texts()).not.toMatch(/\d+ debit memo\(s\)/);
    expect(texts()).not.toContain('[object Object]');
  });
});
