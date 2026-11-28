import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// LIVE-FINDINGS F1 / F12 (task-13 intQA run, 2026-11-25): `list credit-memos|debit-memos`.
// Fixtures are copied (secret-free, trimmed) from the live intQA responses:
//   - memos store the bill-run NUMBER in `sourceId` (CMCG00055562 → "BR-00005236");
//   - GET /v1/bill-runs/{number} fails (HTTP 200 success:false 50000040), GET /v1/bill-runs/{id} works;
//   - credit-memo `?sourceId=<number>` is honoured server-side (an id returns 0 rows);
//   - debit-memo `?sourceId=` is rejected with HTTP 200 success:false 50000020, and debit memos
//     carry no sourceId / bill-run link at all;
//   - list keys are lowercase (`creditmemos`, `debitmemos`).

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: vi.fn(), apiPut: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn().mockResolvedValue([]) };
});

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';
import { setMaxItems, FETCH_ALL_ITEMS_MAX } from '../../helpers/dependency-graph.js';

const ACCT_NUM = 'ZDFDM-20261125-CHILD';
const ACCT_ID = '8a8aa0a4a212aa7201a2149af5b235b8';
const BR_ID = '8a8aa1d2a212aa7101a214a4df73737a';
const BR_NUM = 'BR-00005236';

const ACCOUNT = { basicInfo: { id: ACCT_ID, accountNumber: ACCT_NUM }, success: true };
const BILL_RUN = { success: true, id: BR_ID, billRunNumber: BR_NUM, status: 'Completed', invoiceDate: '2026-11-25', targetDate: '2026-11-30' };
const BILL_RUN_BY_NUMBER = {
  success: false, processId: 'F78BB4E5B076A86E',
  reasons: [{ code: 50000040, message: `Not Found By id :${BR_NUM}.` }],
  requestId: 'e225d2be-bfdc-47a8-9328-f67fdc6ef4ec',
};
const CM_FROM_RUN = { id: '8a8aa0e3a212ac3801a214a4e7b15899', number: 'CMCG00055562', status: 'Draft', source: 'BillRun', sourceType: 'Subscription', sourceId: BR_NUM, amount: 1300, taxAmount: 0, unappliedAmount: 1300 };
const CM_ADHOC = { id: '8a8aa1c3a212aa7e01a2149f48562c71', number: 'CMCG00055561', status: 'Posted', source: 'AdhocFromPrpc', sourceType: 'Standalone', sourceId: null, amount: 86.67, taxAmount: 0, unappliedAmount: 0 };
const DM_SOURCE_REJECTED = {
  success: false, processId: '9BACB5C3853425B9',
  reasons: [{ code: 50000020, message: 'Cannot resolve parameter : sourceId' }],
  requestId: '3ed0b262-1ea6-4737-8ba8-d917672fa2a7',
};

/** Routes like intQA: credit-memo sourceId filter honoured only for the number; bill-run GET by id only. */
function routeIntQA(opts: { serverIgnoresSourceId?: boolean } = {}) {
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/accounts/${ACCT_NUM}`) return ACCOUNT;
    if (url === `/v1/bill-runs/${BR_ID}`) return BILL_RUN;
    if (url.startsWith('/v1/bill-runs/')) return BILL_RUN_BY_NUMBER;
    if (url.startsWith('/v1/credit-memos?')) {
      const sid = new URLSearchParams(url.split('?')[1]).get('sourceId');
      if (sid === null || opts.serverIgnoresSourceId) return { creditmemos: [CM_FROM_RUN, CM_ADHOC], success: true };
      return { creditmemos: sid === BR_NUM ? [CM_FROM_RUN] : [], success: true };
    }
    if (url.startsWith('/v1/debit-memos?')) {
      if (url.includes('sourceId=')) return DM_SOURCE_REJECTED;
      return { debitmemos: [], success: true };
    }
    throw new Error(`unexpected GET ${url}`);
  });
}

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;
let logSpy: Spy;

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
const rows = () => logSpy.mock.calls.map((c) => String(c[0])).slice(1).map((r) => r.split('\t')[0]);
const errText = () => mockOutput.error.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
const getUrls = () => mockApiGet.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setMaxItems(FETCH_ALL_ITEMS_MAX);
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { exitSpy.mockRestore(); logSpy.mockRestore(); });

describe('F1 list credit-memos --source-id (live intQA shapes)', () => {
  it('a bill-run NUMBER is used directly: no GET /v1/bill-runs/{number}, sourceId=<number> sent, the run\'s memo listed', async () => {
    routeIntQA();
    expect(await run('list', 'credit-memos', '--account', ACCT_NUM, '--source-id', BR_NUM)).toBe(0);
    expect(getUrls().some((u) => u.startsWith('/v1/bill-runs/'))).toBe(false);
    const list = getUrls().find((u) => u.startsWith('/v1/credit-memos?'))!;
    expect(new URLSearchParams(list.split('?')[1]).get('sourceId')).toBe(BR_NUM);
    expect(new URLSearchParams(list.split('?')[1]).get('accountId')).toBe(ACCT_ID);
    expect(rows()).toEqual(['CMCG00055562']);
  });

  it('a 32-hex bill-run id is resolved via GET /v1/bill-runs/{id} to its NUMBER, which is what gets matched', async () => {
    routeIntQA();
    expect(await run('list', 'credit-memos', '--account', ACCT_NUM, '--source-id', BR_ID)).toBe(0);
    expect(getUrls()).toContain(`/v1/bill-runs/${BR_ID}`);
    const list = getUrls().find((u) => u.startsWith('/v1/credit-memos?'))!;
    expect(new URLSearchParams(list.split('?')[1]).get('sourceId')).toBe(BR_NUM);
    expect(rows()).toEqual(['CMCG00055562']);
  });

  it('keeps the client-side POSITIVE match on the number even if the server ignored the filter', async () => {
    routeIntQA({ serverIgnoresSourceId: true });
    expect(await run('list', 'credit-memos', '--account', ACCT_NUM, '--source-id', BR_NUM)).toBe(0);
    expect(rows()).toEqual(['CMCG00055562']);
  });

  it('an id that does not resolve to a bill-run number is an error before any list request', async () => {
    const unknownId = 'ffffffffffffffffffffffffffffffff';
    routeIntQA();
    expect(await run('list', 'credit-memos', '--account', ACCT_NUM, '--source-id', unknownId)).toBe(1);
    expect(errText()).toMatch(new RegExp(`Could not resolve bill run "${unknownId}" to a bill-run number`));
    expect(getUrls().some((u) => u.startsWith('/v1/credit-memos'))).toBe(false);
  });
});

describe('F1 list debit-memos --source-id (no debit-memo → bill-run link on this tenant)', () => {
  it.each([BR_NUM, BR_ID])('--source-id %s fails fast with a clear message and makes no request at all', async (sid) => {
    routeIntQA();
    expect(await run('list', 'debit-memos', '--account', ACCT_NUM, '--source-id', sid)).toBe(1);
    expect(errText()).toContain('Zuora does not link debit memos to bill runs on this tenant; filter with --account and --date instead');
    expect(mockApiGet).not.toHaveBeenCalled();
  });
});

describe('F1 list helper surfaces an HTTP-200 success:false as an error (never "0 memo(s)")', () => {
  it('the live 50000020 rejection body exits 1 with its code and message, and no success line', async () => {
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/accounts/') ? ACCOUNT : DM_SOURCE_REJECTED));
    expect(await run('list', 'debit-memos', '--account', ACCT_NUM)).toBe(1);
    expect(errText()).toMatch(/\/v1\/debit-memos/);
    expect(errText()).toMatch(/50000020: Cannot resolve parameter : sourceId/);
    expect(mockOutput.success).not.toHaveBeenCalled();
  });
});

describe('F12 --status is case-insensitive', () => {
  it.each(['posted', 'POSTED', 'Posted'])('--status %s matches "Posted"', async (s) => {
    routeIntQA();
    expect(await run('list', 'credit-memos', '--account', ACCT_NUM, '--status', s)).toBe(0);
    expect(rows()).toEqual(['CMCG00055561']);
  });
});
