import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL candidate defects in `create bill-run` reporting (AC-5.1) — the bill run EXECUTES REAL
// BILLING, so once the POST succeeded every later failure must not look like "the command failed,
// re-run it" (a CI retry would bill again).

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
const errText = () => mockOutput.error.mock.calls.map((c) => String(c[0])).join('\n');
const bodyFile = (b: unknown) => { const p = join(tmp, 'br.json'); writeFileSync(p, JSON.stringify(b)); return p; };

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  mockApiQuery.mockResolvedValue([]);
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-br-'));
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => {
  vi.useRealTimers();
  exitSpy.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

describe('ADVERSARIAL DEFECT candidates — create bill-run after billing executed', () => {
  it('a document-lookup failure AFTER a completed bill run does not exit non-zero without "do not re-run" guidance', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/bill-runs/') ? { status: 'Completed', billRunNumber: 'BR-1' } : {}));
    mockApiQuery.mockRejectedValue({ statusCode: 500, message: 'ZOQL busy', errors: [] });
    const code = await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }));
    // Either succeed with a warning, or fail with an explicit "the bill run completed — do not re-run" hint.
    const safe = code === 0 || /(do not|don't) re-?run|was created|completed/i.test(errText());
    expect(safe).toBe(true);
  });

  it('a malformed (non-array) list value is reported readably, not as a raw JS TypeError', async () => {
    // (The debit-memo lookup was removed — task 13 F2 — so the malformed value is on the credit-memo list.)
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/credit-memos') ? { creditMemos: { id: 'x' } } : {}));
    const e = await listBillRunDocuments('br-id', 'BR-1').then(() => null, (err: Error) => err);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).not.toMatch(/is not iterable/);
  });
});

describe('ADVERSARIAL QUESTIONABLE — bill-run reporting', () => {
  it('credit memos are attributed to the run only on a POSITIVE sourceId match (as debit memos are)', async () => {
    mockApiGet.mockImplementation(async (url: string) =>
      url.startsWith('/v1/credit-memos')
        ? { creditMemos: [{ id: 'c1', memoNumber: 'CM1', sourceId: 'BR-1' }, { id: 'c2', memoNumber: 'CM-OTHER', sourceId: 'BR-2' }, { id: 'c3', memoNumber: 'CM-MANUAL' }] }
        : { debitMemos: [] });
    const docs = await listBillRunDocuments('br-id', 'BR-1');
    expect(docs.creditMemos.map((d) => d.number)).toEqual(['CM1']);
  });

  it('a bill run whose status is a case variant of Error ("ERROR") fails the command like "Error" does', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'br-id' });
    mockApiGet.mockImplementation(async (url: string) => (url.startsWith('/v1/bill-runs/') ? { status: 'ERROR', billRunNumber: 'BR-1', errorMessage: 'boom' } : {}));
    expect(await run('create', 'bill-run', 'n', '-f', bodyFile({ targetDate: '2026-11-30' }))).toBe(1);
  });
});
