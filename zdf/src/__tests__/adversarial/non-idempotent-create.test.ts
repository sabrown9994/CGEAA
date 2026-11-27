import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// FINAL-REVIEW FIX WAVE (item 1): the two NON-IDEMPOTENT POSTs — standalone `create debit-memo|
// credit-memo --account` and `create bill-run` — must classify a failure exactly like post/apply/
// unapply: a 4xx other than 408 is a definite refusal (no hint); a 5xx / gateway 504 / 408 /
// transport error may follow a committed write, so the original reason is kept and a "check before
// re-running" hint is added. Drives the real buildProgram(); only network verbs, env and output are mocked.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: mockApiPost, apiPut: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn().mockResolvedValue([]) };
});

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { setZuoraVersion } from '../../api/client.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

const ACCT = '8a3681c984ae21d60184bf7c78b1326f';
let tmp: string;
type Spy = { mockRestore: () => void };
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
const successText = () => mockOutput.success.mock.calls.map((c) => String(c[0])).join('\n');
const bodyFile = (b: unknown) => { const p = join(tmp, `b-${Math.random().toString(36).slice(2)}.json`); writeFileSync(p, JSON.stringify(b, null, 2)); return p; };
const memoBody = () => ({
  accountId: ACCT,
  reasonCode: 'Correcting invoice error',
  charges: [{ productRatePlanChargeId: 'prpc-1', amount: 86.67, serviceStartDate: '2026-11-30' }],
});

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setZuoraVersion(undefined);
  delete process.env.ZDF_ZUORA_VERSION;
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-nonidem-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

// Possibly-committed failures: [label, thrown value, text of the original reason that must survive].
const UNKNOWN_OUTCOME: Array<[string, unknown, string]> = [
  ['gateway 504', { statusCode: 504, message: 'Gateway Timeout', errors: [] }, 'Gateway Timeout'],
  ['408', { statusCode: 408, message: 'Request Timeout', errors: [] }, 'Request Timeout'],
  ['network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'socket hang up'],
  ['5xx', { statusCode: 500, message: 'Internal Server Error', errors: [] }, 'Internal Server Error'],
];
const REFUSAL_400 = { statusCode: 400, message: 'Invalid charge', errors: [{ code: '53100020', message: 'Invalid charge' }] };
const REJECTED_200 = { success: false, reasons: [{ code: 53100320, message: 'account is closed' }] };

describe.each(['debit-memo', 'credit-memo'] as const)('create %s --account: possibly-committed POST failures', (kind) => {
  const MEMO_HINT = /The memo may have been created even though no definitive response was received\. Before retrying, check/;
  const list = kind === 'debit-memo' ? 'debit-memos' : 'credit-memos';

  it.each(UNKNOWN_OUTCOME)('%s → exit 1, original reason kept, "may have been created" hint, no _zdf written', async (_l, thrown, reason) => {
    mockApiPost.mockRejectedValue(thrown);
    const f = bodyFile(memoBody());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(errText()).toContain(reason);
    expect(errText()).toMatch(MEMO_HINT);
    expect(errText()).toMatch(new RegExp(`\`list ${list} --account ${ACCT} --date \\d{4}-\\d{2}-\\d{2}\``));
    expect(errText()).toContain('re-running `create` can create a duplicate (a Posted memo cannot be removed)');
    expect(JSON.parse(readFileSync(f, 'utf-8'))['_zdf']).toBeUndefined();
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('a 400 with a Zuora error body is a definite refusal: no hint, exit 1, no _zdf', async () => {
    mockApiPost.mockRejectedValue(REFUSAL_400);
    const f = bodyFile(memoBody());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(errText()).toContain('Invalid charge');
    expect(errText()).not.toMatch(MEMO_HINT);
    expect(JSON.parse(readFileSync(f, 'utf-8'))['_zdf']).toBeUndefined();
  });

  it('a success:false 200 is a definite refusal: no hint, exit 1', async () => {
    mockApiPost.mockResolvedValue(REJECTED_200);
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', bodyFile(memoBody()))).toBe(1);
    expect(errText()).toContain('account is closed');
    expect(errText()).not.toMatch(MEMO_HINT);
  });
});

describe('create bill-run: possibly-committed POST failures and post-POST safety', () => {
  const BR_HINT = 'The bill run may have executed even though no definitive response was received — do NOT re-run `create bill-run`; check bill runs in Zuora first.';
  const brBody = () => bodyFile({ targetDate: '2026-11-30' });

  it.each(UNKNOWN_OUTCOME)('%s → exit 1, original reason kept, "do NOT re-run" hint, no polling', async (_l, thrown, reason) => {
    mockApiPost.mockRejectedValue(thrown);
    expect(await run('create', 'bill-run', 'n', '-f', brBody())).toBe(1);
    expect(errText()).toContain(reason);
    expect(errText()).toContain(BR_HINT);
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('a 400 with a Zuora error body is a definite refusal: no hint', async () => {
    mockApiPost.mockRejectedValue({ statusCode: 400, message: 'targetDate is required', errors: [] });
    expect(await run('create', 'bill-run', 'n', '-f', brBody())).toBe(1);
    expect(errText()).toContain('targetDate is required');
    expect(errText()).not.toContain('may have executed');
  });

  it('a success:false 200 is a definite refusal: no hint', async () => {
    mockApiPost.mockResolvedValue({ success: false, reasons: [{ code: 1, message: 'no accounts in scope' }] });
    expect(await run('create', 'bill-run', 'n', '-f', brBody())).toBe(1);
    expect(errText()).toContain('no accounts in scope');
    expect(errText()).not.toContain('may have executed');
  });

  it('a success response with no id never polls /v1/bill-runs/undefined; it says the run may have executed, do NOT re-run', async () => {
    mockApiPost.mockResolvedValue({ success: true });
    expect(await run('create', 'bill-run', 'n', '-f', brBody())).toBe(1);
    expect(mockApiGet).not.toHaveBeenCalled();
    expect(errText()).toMatch(/returned no id\. The bill run may have executed — do NOT re-run `create bill-run`/);
  });

  it('lost contact while polling (4 failed polls) → exit 1 whose error forbids a re-run', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiGet.mockRejectedValue({ statusCode: 503, message: 'busy', errors: [] });
    vi.useFakeTimers();
    try {
      const p = run('create', 'bill-run', 'n', '-f', brBody());
      await vi.runAllTimersAsync();
      expect(await p).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(successText()).toContain('Bill run created. Zuora ID: br-id');
    expect(errText()).toMatch(/Lost contact with bill run br-id .*Do NOT re-run `create bill-run`\./s);
  });

  it('a filesystem error renaming the default file only warns; the Zuora id is printed first', async () => {
    // Default-file flow (no -f): the bill-run file exists, but a directory already occupies the rename target.
    const dir = join(tmp, 'bill-runs');
    mkdirSync(join(dir, 'br-id.json'), { recursive: true });
    writeFileSync(join(dir, 'n.json'), JSON.stringify({ targetDate: '2026-11-30' }));
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    expect(await run('create', 'bill-run', 'n', '--no-wait')).toBe(0);
    expect(successText()).toContain('Bill run created. Zuora ID: br-id');
    const warns = mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warns).toMatch(/Bill run br-id was created, but renaming the local bill-run file "n" failed/);
    expect(existsSync(join(dir, 'n.json'))).toBe(true);
  });
});
