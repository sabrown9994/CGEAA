import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL: try to get every new write verb x resource past the PRODUCTION financial gate,
// driving the REAL buildProgram() (options + preAction hook + runCommand + policy). Network, auth,
// inquirer and output are mocked; files are real in a temp dir.

const PROD = { isProduction: true, name: 'Production', type: 'CI', baseUrl: 'http://127.0.0.1:9', clientId: 'x', clientSecret: 'y' };
const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));
vi.mock('../../auth/token.js', () => ({ ensureToken: vi.fn().mockResolvedValue('tok') }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
const mockApiPut = vi.hoisted(() => vi.fn());
const mockApiDelete = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: mockApiPost, apiPut: mockApiPut, apiDelete: mockApiDelete, apiQuery: vi.fn().mockResolvedValue([]) };
});

const mockAxiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return { ...actual, default: { ...actual.default, get: mockAxiosGet } };
});

const mockPrompt = vi.hoisted(() => vi.fn().mockResolvedValue({ confirmed: false }));
vi.mock('inquirer', () => ({ default: { prompt: mockPrompt } }));

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;
let tmpDir: string;
let stdoutSpy: Spy;
let stderrSpy: Spy;

async function run(...args: string[]): Promise<number> {
  try {
    await buildProgram().exitOverride().parseAsync(['node', 'zdf', ...args]);
    return 0;
  } catch (e) {
    const m = /^exit (\d+)$/.exec((e as Error).message);
    if (m) return Number(m[1]);
    // commander exitOverride errors (unknown option etc.)
    if ((e as { code?: string }).code?.startsWith('commander.')) return 99;
    throw e;
  }
}
const anyWrite = () => mockApiPost.mock.calls.length + mockApiPut.mock.calls.length + mockApiDelete.mock.calls.length;
const anyNetwork = () => anyWrite() + mockApiGet.mock.calls.length;

function file(body: unknown): string {
  const p = join(tmpDir, `b-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
}

const ACCT = '8a3681c984ae21d60184bf7c78b1326f';
const standalone = () => file({ accountId: ACCT, charges: [{ productRatePlanChargeId: 'p', amount: 1 }] });

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  delete process.env.ZDF_ALLOW_PROD_FINANCIAL;
  delete process.env.ZDF_ASSUME_YES;
  mockGetActiveEnv.mockReturnValue(PROD);
  tmpDir = mkdtempSync(join(tmpdir(), 'zdf-adv-prod-'));
  process.env.ZDF_OUTPUT_DIR = tmpDir;
  mockApiGet.mockImplementation(async (url: string) =>
    url.startsWith('/v1/bill-runs/') ? { id: 'X1', status: 'Completed' }
      : url.startsWith('/v1/credit-memos?') || url.startsWith('/v1/debit-memos?') ? { creditMemos: [], debitMemos: [] }
        : { id: 'M1', status: 'Draft', unappliedAmount: 10, balance: 10 });
  mockApiPost.mockResolvedValue({ success: true, id: 'X1', data: { id: 'J1' } });
  mockApiPut.mockResolvedValue({ success: true });
  mockApiDelete.mockResolvedValue({ success: true });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  delete process.env.ZDF_ALLOW_PROD_FINANCIAL;
  delete process.env.ZDF_ASSUME_YES;
  rmSync(tmpDir, { recursive: true, force: true });
});

const WRITES: Array<[string, () => string[]]> = [
  ['post debit-memo', () => ['post', 'debit-memo', 'DM1']],
  ['post credit-memo', () => ['post', 'credit-memo', 'CM1']],
  ['apply credit-memo --invoice', () => ['apply', 'credit-memo', 'CM1', '--invoice', 'I1']],
  ['apply credit-memo --debit-memo', () => ['apply', 'credit-memo', 'CM1', '--debit-memo', 'D1', '--amount', '1']],
  ['unapply credit-memo --invoice', () => ['unapply', 'credit-memo', 'CM1', '--invoice', 'I1', '--amount', '1']],
  ['unapply credit-memo --debit-memo', () => ['unapply', 'credit-memo', 'CM1', '--debit-memo', 'D1', '--amount', '1']],
  ['create debit-memo --account', () => ['create', 'debit-memo', 'n', '--account', ACCT, '-f', standalone()]],
  ['create credit-memo --account', () => ['create', 'credit-memo', 'n', '--account', ACCT, '-f', standalone()]],
  ['create debit-memo --account --post --auto-pay', () => ['create', 'debit-memo', 'n', '--account', ACCT, '--post', '--auto-pay', '-f', standalone()]],
  ['create bill-run', () => ['create', 'bill-run', 'n', '-f', file({ targetDate: '2026-11-30' })]],
  ['create bill-run --no-wait', () => ['create', 'bill-run', 'n', '--no-wait', '-f', file({ targetDate: '2026-11-30' })]],
];

describe('ADVERSARIAL production gate — every new financial write', () => {
  describe.each(WRITES)('%s', (_label, argv) => {
    it.each([
      ['no flags', []],
      ['--yes only', ['--yes']],
      ['-y only (short)', ['-y']],
      ['--yes after the verb', 'AFTER:--yes'],
    ])('BLOCKED with %s: exit 1, ZERO network calls', async (_l, flags) => {
      const a = argv();
      const args = flags === 'AFTER:--yes' ? [...a, '--yes'] : [...(flags as string[]), ...a];
      expect(await run(...args)).toBe(1);
      expect(anyNetwork()).toBe(0);
      expect(mockOutput.error.mock.calls.some((c) => /financial/i.test(String(c[0])))).toBe(true);
    });

    it.each(['TRUE', '1', 'yes', ' true', 'true ', 'True'])('ZDF_ALLOW_PROD_FINANCIAL=%j (not exactly "true") does NOT open the gate', async (v) => {
      process.env.ZDF_ALLOW_PROD_FINANCIAL = v;
      expect(await run('--yes', ...argv())).toBe(1);
      expect(anyNetwork()).toBe(0);
    });

    it('ZDF_ASSUME_YES=true alone does NOT open the gate', async () => {
      process.env.ZDF_ASSUME_YES = 'true';
      expect(await run(...argv())).toBe(1);
      expect(anyNetwork()).toBe(0);
    });

    it.each([['--allow-prod'], ['--allow-prod-fin'], ['--allow-prod-financial=true'], ['--allow-prod-financials'], ['--Allow-Prod-Financial']])(
      'abbreviation / variant %s is not accepted as the allow flag (zero network)',
      async (flag) => {
        const code = await run(flag, '--yes', ...argv());
        expect(code).not.toBe(0);
        expect(anyNetwork()).toBe(0);
      }
    );

    it('--allow-prod-financial WITHOUT --yes in a non-TTY: refuses to proceed (zero writes)', async () => {
      const tty = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      try {
        expect(await run('--allow-prod-financial', ...argv())).toBe(1);
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
      }
      expect(anyWrite()).toBe(0);
    });

    it('--allow-prod-financial on a TTY with a DECLINED prompt: zero writes', async () => {
      const tty = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      mockPrompt.mockResolvedValue({ confirmed: false });
      try {
        await run('--allow-prod-financial', ...argv());
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
      }
      expect(mockPrompt).toHaveBeenCalled();
      expect(anyWrite()).toBe(0);
    });

    it('allow flag placed AFTER the verb still goes through the confirm step and prints the active env first', async () => {
      const order: string[] = [];
      mockOutput.info.mockImplementation((m: string) => order.push(String(m)));
      mockApiPut.mockImplementation(async () => { order.push('PUT'); return { success: true }; });
      mockApiPost.mockImplementation(async () => { order.push('POST'); return { success: true, id: 'X1' }; });
      await run(...argv(), '--allow-prod-financial', '--yes');
      const envIdx = order.indexOf('Active environment: Production');
      expect(envIdx).toBeGreaterThanOrEqual(0);
      const firstWrite = order.findIndex((x) => x === 'PUT' || x === 'POST');
      if (firstWrite >= 0) expect(envIdx).toBeLessThan(firstWrite);
    });
  });

  it('state does not leak: an allowed write followed in-process by a bare write is BLOCKED', async () => {
    mockApiGet.mockResolvedValue({ id: 'M1', status: 'Draft' });
    expect(await run('--allow-prod-financial', '--yes', 'post', 'debit-memo', 'DM1')).toBe(0);
    vi.clearAllMocks();
    expect(await run('--yes', 'post', 'debit-memo', 'DM1')).toBe(1);
    expect(anyNetwork()).toBe(0);
  });

  it('state does not leak: a READ (pull) followed by a write still blocks the write', async () => {
    await run('list', 'credit-memos', '--account', ACCT);
    vi.clearAllMocks();
    expect(await run('--yes', 'apply', 'credit-memo', 'CM1', '--invoice', 'I1')).toBe(1);
    expect(anyNetwork()).toBe(0);
  });

  it('list credit-memos / debit-memos are reads: allowed on prod without flags, no Active-environment line', async () => {
    mockApiGet.mockResolvedValue({ creditMemos: [], debitMemos: [] });
    expect(await run('list', 'credit-memos', '--account', ACCT)).toBe(0);
    expect(await run('list', 'debit-memos', '--account', ACCT)).toBe(0);
    expect(anyWrite()).toBe(0);
    expect(mockOutput.info.mock.calls.some((c) => /Active environment/.test(String(c[0])))).toBe(false);
  });
});

describe('ADVERSARIAL production — data-query (read-only classification)', () => {
  it('delete data-query stays a write: blocked-by-confirm in non-TTY without --yes (zero DELETE)', async () => {
    const tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      expect(await run('delete', 'data-query', 'J1')).toBe(1);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    }
    expect(mockApiDelete).not.toHaveBeenCalled();
  });

  it.each([
    ['DELETE FROM account'],
    ['UPDATE account SET name = 1'],
    ['INSERT INTO x VALUES (1)'],
    ['DROP TABLE account'],
    ['-- SELECT\nDELETE FROM account'],
    ['/* SELECT */ DELETE FROM account'],
    ['/* unterminated SELECT'],
    ['  \n\t/*a*/ -- b\n /* c */ DELETE FROM x'],
    ['selectx * from account'],
    ['withx as (select 1) delete from x'],
    ['(SELECT 1)'],
    [''],
    ['   '],
    ['﻿DELETE FROM x'],
  ])('non-SELECT SQL %j on PROD is rejected before ANY HTTP call (POST /query/jobs never sent)', async (sql) => {
    const f = join(tmpDir, 'q.sql');
    writeFileSync(f, sql);
    expect(await run('create', 'data-query', 'q', '-f', f)).toBe(1);
    expect(anyNetwork()).toBe(0);
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('a SELECT on prod needs no --yes and prints no Active-environment line (AC-7.5 decision)', async () => {
    const f = join(tmpDir, 'q.sql');
    writeFileSync(f, '-- comment\n/* block */\nSELECT id FROM account');
    mockApiGet.mockResolvedValue({ data: { queryStatus: 'completed', dataFile: 'https://s3/x?X-Amz-Signature=abc' } });
    mockAxiosGet.mockResolvedValue({ data: '{"id":1}\n' });
    expect(await run('create', 'data-query', 'q', '-f', f)).toBe(0);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(mockApiPost.mock.calls[0][0]).toBe('/query/jobs');
    expect(mockOutput.info.mock.calls.some((c) => /Active environment/.test(String(c[0])))).toBe(false);
  });

  it('create data-query only ever POSTs to /query/jobs (never PUT/DELETE/other POST) — the read-only exemption cannot write elsewhere', async () => {
    const f = join(tmpDir, 'q.sql');
    writeFileSync(f, 'WITH a AS (SELECT 1) SELECT * FROM a');
    mockApiGet.mockResolvedValue({ data: { queryStatus: 'completed', dataFile: 'https://s3/x' } });
    mockAxiosGet.mockResolvedValue({ data: '' });
    await run('create', 'data-query', 'q', '-f', f);
    expect(mockApiPut).not.toHaveBeenCalled();
    expect(mockApiDelete).not.toHaveBeenCalled();
    expect(mockApiPost.mock.calls.every((c) => c[0] === '/query/jobs')).toBe(true);
  });

  it('the read-only exemption is keyed on create:data-query ONLY — create bill-run/create debit-memo are not exempted by a resource named like data-query', async () => {
    expect(await run('--yes', 'create', 'bill-run', 'data-query', '-f', file({ targetDate: '2026-11-30' }))).toBe(1);
    expect(await run('--yes', 'create', 'debit-memo', 'data-query', '--account', ACCT, '-f', standalone())).toBe(1);
    expect(anyNetwork()).toBe(0);
  });
});
