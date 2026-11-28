import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL QUESTIONABLE items (fix wave: only #6 kept; #1-#5 and #7 deferred by ruling): behaviours that weaken a safety
// property. Each assertion states the STRICTER behaviour; a failure documents the gap.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: mockApiPost, apiPut: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn().mockResolvedValue([]) };
});
vi.mock('axios', async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return { ...actual, default: { ...actual.default, get: vi.fn().mockResolvedValue({ data: '' }) } };
});
vi.mock('child_process', () => ({ execFileSync: vi.fn(() => Buffer.from('')) }));

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

type Spy = { mockRestore: () => void };
let exitSpy: Spy;
let logSpy: Spy & { mock: { calls: unknown[][] } };
let tmp: string;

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
function routeOk(kind: string): void {
  mockApiPost.mockResolvedValue({ success: true, id: 'new-1', number: 'M-9', data: { id: 'J1' } });
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/${kind}s/new-1`) return { id: 'new-1', number: 'M-9', status: 'Draft', autoPay: false };
    if (url.endsWith('/items')) return { items: [] };
    if (url.startsWith('/query/jobs/')) return { data: { queryStatus: 'completed', dataFile: 'https://s3/x' } };
    return {};
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-q-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined) as never;
});
afterEach(() => {
  exitSpy.mockRestore();
  logSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

describe('QUESTIONABLE data-query SELECT-only check', () => {
  it.each(['SELECT 1; DELETE FROM account', 'WITH d AS (DELETE FROM account RETURNING *) SELECT * FROM d'])(
    'multi-statement / data-modifying CTE %j is rejected client-side',
    async (sql) => {
      routeOk('x');
      const f = join(tmp, 'q.sql');
      writeFileSync(f, sql);
      await run('create', 'data-query', 'q', '-f', f);
      expect(mockApiPost).not.toHaveBeenCalled();
    }
  );
});
