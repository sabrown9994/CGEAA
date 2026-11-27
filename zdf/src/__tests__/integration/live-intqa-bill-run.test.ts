import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// LIVE-FINDINGS F2 (task-13 intQA run, 2026-11-25): `create bill-run` document report.
// Live facts: debit memos carry no bill-run link (no sourceId; ZOQL DebitMemo is INVALID_TYPE;
// `GET /v1/debit-memos?sourceId=` answers HTTP 200 success:false 50000020, which the report used to
// read as "0 debit memo(s)"). Credit memos are found with `?sourceId=<bill-run NUMBER>` under the
// lowercase `creditmemos` key. Fixtures are trimmed copies of the live responses.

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
import { listBillRunDocuments } from '../../helpers/bill-run-documents.js';
import { setMaxItems, FETCH_ALL_ITEMS_MAX } from '../../helpers/dependency-graph.js';

const ACCT_ID = '8a8aa0a4a212aa7201a2149af5b235b8';
const BR_ID = '8a8aa1d2a212aa7101a214a4df73737a';
const BR_NUM = 'BR-00005236';
const BILL_RUN = {
  success: true, id: BR_ID, billRunNumber: BR_NUM, status: 'Completed', invoiceDate: '2026-11-25', targetDate: '2026-11-30',
  filters: [{ filterType: 'Subscription', accountId: ACCT_ID, condition: null, objectType: null, subscriptionId: 'f6e6082a856a212aa53214a4059111c5', filterId: null }],
  noEmailForZeroAmountInvoice: true,
};
const CM_FROM_RUN = { id: '8a8aa0e3a212ac3801a214a4e7b15899', number: 'CMCG00055562', status: 'Draft', source: 'BillRun', sourceType: 'Subscription', sourceId: BR_NUM, amount: 1300 };
const REJECTED = (param: string) => ({
  success: false, processId: '9BACB5C3853425B9',
  reasons: [{ code: 50000020, message: `Cannot resolve parameter : ${param}` }],
  requestId: '3ed0b262-1ea6-4737-8ba8-d917672fa2a7',
});

function routeIntQA(billRun: Record<string, unknown> = BILL_RUN, creditMemos: unknown[] = [CM_FROM_RUN]) {
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/bill-runs/${BR_ID}`) return billRun;
    if (url.startsWith('/v1/credit-memos?')) {
      const sid = new URLSearchParams(url.split('?')[1]).get('sourceId');
      return { creditmemos: sid === BR_NUM ? creditMemos : [], success: true };
    }
    if (url.startsWith('/v1/debit-memos?')) return REJECTED('sourceId');
    throw new Error(`unexpected GET ${url}`);
  });
}

type Spy = { mockRestore: () => void };
let exitSpy: Spy;
let tmp: string;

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
  [mockOutput.error, mockOutput.warn, mockOutput.info, mockOutput.success]
    .flatMap((m) => m.mock.calls.map((c) => c.map(String).join(' ')))
    .join('\n');
const getUrls = () => mockApiGet.mock.calls.map((c) => String(c[0]));
const bodyFile = (b: unknown) => { const p = join(tmp, `br-${Math.random().toString(36).slice(2)}.json`); writeFileSync(p, JSON.stringify(b)); return p; };

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setMaxItems(FETCH_ALL_ITEMS_MAX);
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  mockApiQuery.mockResolvedValue([]);
  mockApiPost.mockResolvedValue({ success: true, id: BR_ID });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-live-br-'));
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => {
  vi.useRealTimers();
  exitSpy.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

describe('F2 listBillRunDocuments (live intQA shapes)', () => {
  it('makes no debit-memo lookup and returns invoices + credit memos only', async () => {
    routeIntQA();
    const docs = await listBillRunDocuments(BR_ID, BR_NUM);
    expect(Object.keys(docs).sort()).toEqual(['creditMemos', 'invoices']);
    expect(docs.creditMemos).toEqual([{ id: CM_FROM_RUN.id, number: 'CMCG00055562' }]);
    expect(getUrls().some((u) => u.startsWith('/v1/debit-memos'))).toBe(false);
    expect(mockApiQuery.mock.calls.some((c) => /DebitMemo/i.test(String(c[0])))).toBe(false);
    const cm = getUrls().find((u) => u.startsWith('/v1/credit-memos?'))!;
    expect(new URLSearchParams(cm.split('?')[1]).get('sourceId')).toBe(BR_NUM);
  });

  it('a success:false credit-memo lookup throws naming the path and the reason (never "0 credit memos")', async () => {
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/credit-memos') ? REJECTED('sourceId') : {}));
    await expect(listBillRunDocuments(BR_ID, BR_NUM)).rejects.toThrow(/\/v1\/credit-memos.*50000020: Cannot resolve parameter : sourceId/);
  });
});

describe('F2 create bill-run report (live intQA shapes)', () => {
  it('prints invoice + credit-memo counts and the debit-memo "not attributable" line with the run\'s account and invoice date', async () => {
    routeIntQA();
    mockApiQuery.mockResolvedValue([{ Id: 'i1', InvoiceNumber: 'INVCG01634507' }]);
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(0);
    const t = texts();
    expect(t).toMatch(/1 invoice\(s\): INVCG01634507/);
    expect(t).toMatch(/1 credit memo\(s\): CMCG00055562/);
    expect(t).toContain(
      `debit memos: not attributable to a bill run on this tenant — list them with: list debit-memos --account ${ACCT_ID} --date 2026-11-25`
    );
    expect(t).not.toMatch(/\d+ debit memo\(s\)/);
    expect(getUrls().some((u) => u.startsWith('/v1/debit-memos'))).toBe(false);
  });

  it('zero invoices/credit memos → warning text names the debit-memo limitation and the target date', async () => {
    routeIntQA(BILL_RUN, []);
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-10-01' }))).toBe(0);
    const w = mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(w).toContain(`Bill run ${BR_NUM} generated no invoices or credit memos (debit memos cannot be attributed on this tenant)`);
    expect(w).toContain('target date 2026-10-01');
    expect(texts()).toContain('list debit-memos --account');
  });

  it('without an invoiceDate / single account on the run record, the debit-memo line uses generic placeholders', async () => {
    routeIntQA({ success: true, id: BR_ID, billRunNumber: BR_NUM, status: 'Completed', filters: [{ filterType: 'Account', accountId: 'a1' }, { filterType: 'Account', accountId: 'a2' }] });
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(0);
    expect(texts()).toContain(
      'debit memos: not attributable to a bill run on this tenant — list them with: list debit-memos --account <acct> --date <invoice date>'
    );
  });

  it('a failed lookup after billing warns "Do NOT re-run" and points debit memos to --account/--date (never --source-id)', async () => {
    routeIntQA();
    mockApiQuery.mockRejectedValue({ statusCode: 500, message: 'ZOQL busy', errors: [] });
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(0);
    const w = mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(w).toContain('Do NOT re-run `create bill-run`');
    expect(w).toContain(`list credit-memos --account <account> --source-id ${BR_NUM}`);
    expect(w).toContain(`list debit-memos --account ${ACCT_ID} --date 2026-11-25`);
    expect(w).not.toMatch(/list debit-memos[^`]*--source-id/);
  });
});
