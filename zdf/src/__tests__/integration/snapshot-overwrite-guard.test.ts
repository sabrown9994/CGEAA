import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// REAL-FILESYSTEM test for the AC-6 pull overwrite guard + global --output-dir / --force (FINT-17214
// G6). Drives the REAL buildProgram() (global options, preAction hook, runCommand wiring) and the REAL
// dependency-graph / file-io / env-map code; only the network (api/client.js), the active-env
// selector (auth/config.js) and the output sink are mocked.
//
// Scenario: a PRODUCTION snapshot of debit memo DM-1 sits on disk (own id = _zdf.Production.id, no
// _zdf.StagingUAT). The same memo number exists in StagingUAT under a different id. Pulling it from
// StagingUAT would rewrite debit-memos/DM-1.json with StagingUAT content — the guard must refuse by
// default.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiQuery = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({
  apiGet: mockApiGet,
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  apiQuery: mockApiQuery,
  setDebug: vi.fn(), setZuoraVersion: vi.fn(),
  zuoraVersionAtLeast: vi.fn(() => false),
  getZuoraVersion: vi.fn(() => undefined),
  setMaxRows: vi.fn(),
  APIQUERY_MAX_ROWS: 5000,
}));

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { writeResourceFile, setOutputDirOverride } from '../../helpers/file-io.js';
import { resolveAndSync, getDependencyFailures, setForceOverwrite } from '../../helpers/dependency-graph.js';

const PROD_SNAPSHOT = {
  id: 'prod-dm-1',
  number: 'DM-1',
  accountId: 'prod-acc-1',
  amount: 100,
  debitMemoItems: [],
  _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' } },
};

let tmpDir: string;
type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;

function routeStagingDebitMemo(): void {
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === '/v1/debit-memos/stg-dm-1') return { success: true, id: 'stg-dm-1', number: 'DM-1', accountId: 'stg-acc-1', amount: 5 };
    if (url === '/v1/debit-memos/stg-dm-1/items') return { items: [] };
    throw Object.assign(new Error(`unexpected GET ${url}`), { statusCode: 500 });
  });
}

const run = (...args: string[]) => buildProgram().parseAsync(['node', 'zdf', ...args]);
const fileAt = (dir: string, ...p: string[]) => JSON.parse(readFileSync(join(dir, ...p), 'utf-8')) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'StagingUAT' });
  mockApiQuery.mockResolvedValue([]);
  tmpDir = mkdtempSync(join(tmpdir(), 'zdf-overwrite-guard-'));
  process.env.ZDF_OUTPUT_DIR = tmpDir;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  setOutputDirOverride(undefined);
  setForceOverwrite(false);
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('pull overwrite guard (AC-6)', () => {
  it('REFUSES by default: a Production snapshot is not overwritten by a StagingUAT pull of the same memo number (exit 1, exact message, file untouched)', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    const before = readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8');
    routeStagingDebitMemo();

    await expect(run('pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');

    const path = join(tmpDir, 'debit-memos', 'DM-1.json');
    expect(mockOutput.error).toHaveBeenCalledWith(
      `${path} holds Production data; pulling from StagingUAT would overwrite it. Use --output-dir <path> or --force.`
    );
    expect(readFileSync(path, 'utf-8')).toBe(before);
    expect(mockOutput.success).not.toHaveBeenCalled();
  });

  it('allows a same-env re-pull (existing file already has _zdf[active]) unchanged', async () => {
    writeResourceFile('debit-memo', 'stg-dm-1', {
      id: 'stg-dm-1', number: 'DM-1', amount: 1,
      _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } },
    });
    routeStagingDebitMemo();

    await run('pull', 'debit-memo', 'stg-dm-1');

    const rec = fileAt(tmpDir, 'debit-memos', 'DM-1.json');
    expect(rec['amount']).toBe(5);
    expect(rec['_zdf']).toEqual({ Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } });
    expect(mockOutput.error).not.toHaveBeenCalled();
  });

  it('allows the pull when a cross-tenant push already re-fetched the file from the target (own id = active env id, active entry present)', async () => {
    writeResourceFile('debit-memo', 'stg-dm-1', {
      id: 'stg-dm-1', number: 'DM-1',
      _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } },
    });
    mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'Production' });
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/debit-memos/prod-dm-1') return { success: true, id: 'prod-dm-1', number: 'DM-1' };
      if (url === '/v1/debit-memos/prod-dm-1/items') return { items: [] };
      throw new Error(`unexpected GET ${url}`);
    });

    await run('pull', 'debit-memo', 'prod-dm-1');
    expect(fileAt(tmpDir, 'debit-memos', 'DM-1.json')['id']).toBe('prod-dm-1');
  });

  // Fix round 1: a `_zdf[active]` entry only disables the guard when it maps THIS incoming record.
  const MAPPED_SNAPSHOT = {
    ...PROD_SNAPSHOT,
    _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-9', key: 'DM-STG-9' } },
  };

  it('REFUSES after --map-to linked the snapshot to a StagingUAT replica (stg-9) and an UNRELATED StagingUAT memo also numbered DM-1 (stg-dm-1) is pulled — file byte-identical', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', MAPPED_SNAPSHOT);
    const path = join(tmpDir, 'debit-memos', 'DM-1.json');
    const before = readFileSync(path, 'utf-8');
    routeStagingDebitMemo();

    await expect(run('pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');

    expect(mockOutput.error).toHaveBeenCalledWith(
      `${path} holds Production data; pulling from StagingUAT would overwrite it. Use --output-dir <path> or --force.`
    );
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('the post---map-to collision is allowed with --force, with the warning', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', MAPPED_SNAPSHOT);
    const path = join(tmpDir, 'debit-memos', 'DM-1.json');
    routeStagingDebitMemo();

    await run('--force', 'pull', 'debit-memo', 'stg-dm-1');

    expect(fileAt(tmpDir, 'debit-memos', 'DM-1.json')['id']).toBe('stg-dm-1');
    expect(mockOutput.warn).toHaveBeenCalledWith(expect.stringContaining(`${path} previously held Production data`));
    expect(mockOutput.error).not.toHaveBeenCalled();
  });

  it('an EMPTY _zdf[active] object does not disable the guard', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', { ...PROD_SNAPSHOT, _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: {} } });
    const before = readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8');
    routeStagingDebitMemo();

    await expect(run('pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');
    expect(readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8')).toBe(before);
  });

  it('pulling the --map-to replica ITSELF (incoming id = _zdf[active].id) is allowed — the file maps this record', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', MAPPED_SNAPSHOT);
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/debit-memos/stg-9') return { success: true, id: 'stg-9', number: 'DM-1' };
      if (url === '/v1/debit-memos/stg-9/items') return { items: [] };
      throw new Error(`unexpected GET ${url}`);
    });

    await run('pull', 'debit-memo', 'stg-9');
    expect(mockOutput.error).not.toHaveBeenCalled();
    expect(fileAt(tmpDir, 'debit-memos', 'DM-1.json')['_zdf']).toEqual({
      Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-9', key: 'DM-1' },
    });
  });

  it('does NOT block a file with no _zdf map (hand-made / pre-existing)', async () => {
    writeResourceFile('debit-memo', 'whatever', { id: 'prod-dm-1', number: 'DM-1', note: 'hand-made' });
    routeStagingDebitMemo();

    await run('pull', 'debit-memo', 'stg-dm-1');
    expect(fileAt(tmpDir, 'debit-memos', 'DM-1.json')['id']).toBe('stg-dm-1');
  });

  it('--force overwrites, warns that the file previously held Production data, and keeps the Production map entry', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    routeStagingDebitMemo();

    await run('--force', 'pull', 'debit-memo', 'stg-dm-1');

    const path = join(tmpDir, 'debit-memos', 'DM-1.json');
    const rec = fileAt(tmpDir, 'debit-memos', 'DM-1.json');
    expect(rec['id']).toBe('stg-dm-1');
    expect(rec['_zdf']).toEqual({ Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } });
    expect(mockOutput.warn).toHaveBeenCalledWith(expect.stringContaining(`${path} previously held Production data`));
    expect(mockOutput.error).not.toHaveBeenCalled();
  });

  it('--force does not leak into the next invocation in the same process', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    routeStagingDebitMemo();
    // First run: forced, but against a DIFFERENT memo file so DM-1 stays a prod snapshot.
    mockApiGet.mockImplementationOnce(async () => ({ success: true, id: 'stg-dm-2', number: 'DM-2' }))
      .mockImplementationOnce(async () => ({ items: [] }));
    await run('--force', 'pull', 'debit-memo', 'stg-dm-2');

    await expect(run('pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');
    expect(fileAt(tmpDir, 'debit-memos', 'DM-1.json')['id']).toBe('prod-dm-1');
  });

  it('--output-dir redirects the pull: the StagingUAT copy lands in the other dir and the Production snapshot is intact', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    const before = readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8');
    const alt = mkdtempSync(join(tmpdir(), 'zdf-overwrite-guard-alt-'));
    try {
      routeStagingDebitMemo();
      await run('--output-dir', alt, 'pull', 'debit-memo', 'stg-dm-1');

      expect(fileAt(alt, 'debit-memos', 'DM-1.json')['id']).toBe('stg-dm-1');
      expect(readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8')).toBe(before);
      expect(mockOutput.success).toHaveBeenCalledWith(expect.stringContaining(join(alt, 'debit-memos', 'DM-1.json')));

      // The override is per-invocation: the next run (no flag) is back on ZDF_OUTPUT_DIR — and is refused.
      await expect(run('pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');
    } finally {
      rmSync(alt, { recursive: true, force: true });
    }
  });

  it('rejects a blank --output-dir (would otherwise write relative to the cwd)', async () => {
    await expect(run('--output-dir', '  ', 'pull', 'debit-memo', 'stg-dm-1')).rejects.toThrow('exit 1');
    expect(mockOutput.error).toHaveBeenCalledWith(expect.stringContaining('--output-dir'));
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('a traversal CHILD refusal is recorded as a dependency failure and the primary pull still succeeds', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    const before = readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8');
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/stg-acc-1') return { success: true, basicInfo: { id: 'stg-acc-1', accountNumber: 'A-1' } };
      if (url.startsWith('/v1/orders/subscriptionOwner/')) return { orders: [] };
      if (url.startsWith('/v1/subscriptions/accounts/')) return { subscriptions: [] };
      if (url.startsWith('/v1/transactions/invoices/accounts/')) return { invoices: [] };
      if (url.startsWith('/v1/credit-memos?accountId=')) return { creditmemos: [] };
      if (url.startsWith('/v1/debit-memos?accountId=')) return { debitmemos: [{ id: 'stg-dm-1' }] };
      if (url === '/v1/debit-memos/stg-dm-1') return { success: true, id: 'stg-dm-1', number: 'DM-1' };
      if (url === '/v1/debit-memos/stg-dm-1/items') return { items: [] };
      throw new Error(`unexpected GET ${url}`);
    });

    await run('pull', 'account', 'stg-acc-1');

    expect(fileAt(tmpDir, 'accounts', 'A-1.json')['_zdf']).toEqual({ StagingUAT: { id: 'stg-acc-1', key: 'A-1' } });
    expect(readFileSync(join(tmpDir, 'debit-memos', 'DM-1.json'), 'utf-8')).toBe(before);
    expect(getDependencyFailures()).toEqual([
      expect.objectContaining({ parent: 'account stg-acc-1', dependent: 'debit-memo stg-dm-1', reason: expect.stringContaining('holds Production data') }),
    ]);
    expect(mockOutput.warn).toHaveBeenCalledWith(expect.stringContaining('Some dependent objects of account stg-acc-1 were not pulled'));
    expect(mockOutput.success).toHaveBeenCalledWith(expect.stringContaining('Account stg-acc-1 written to'));
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('push/create re-fetches are NOT guarded (cross-tenant push flow deliberately rewrites the file)', () => {
  it("resolveAndSync(..., 'push') rewrites a Production snapshot with the target's data (existing behavior)", async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAPSHOT);
    routeStagingDebitMemo();

    expect(await resolveAndSync('debit-memo', 'stg-dm-1', 'push')).toBe(true);

    const rec = fileAt(tmpDir, 'debit-memos', 'DM-1.json');
    expect(rec['id']).toBe('stg-dm-1');
    expect(rec['_zdf']).toEqual({ Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } });
  });

  it("a push's traversal children (re-fetched with action 'pull') are not guarded either", async () => {
    // Account snapshot from Production with the same accountNumber; a debit-memo push re-fetches
    // its parent account from the ACTIVE tenant as a 'pull' child — that must keep working.
    writeResourceFile('account', 'prod-acc-1', {
      basicInfo: { id: 'prod-acc-1', accountNumber: 'A-1' },
      _zdf: { Production: { id: 'prod-acc-1', key: 'A-1' } },
    });
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/debit-memos/stg-dm-1') return { success: true, id: 'stg-dm-1', number: 'DM-1', accountId: 'stg-acc-1' };
      if (url === '/v1/debit-memos/stg-dm-1/items') return { items: [] };
      if (url === '/v1/accounts/stg-acc-1') return { success: true, basicInfo: { id: 'stg-acc-1', accountNumber: 'A-1' } };
      // The account child is re-fetched with action 'pull', so it traverses its own categories.
      if (url.startsWith('/v1/orders/subscriptionOwner/')) return { orders: [] };
      if (url.startsWith('/v1/subscriptions/accounts/')) return { subscriptions: [] };
      if (url.startsWith('/v1/transactions/invoices/accounts/')) return { invoices: [] };
      if (url.startsWith('/v1/credit-memos?accountId=')) return { creditmemos: [] };
      if (url.startsWith('/v1/debit-memos?accountId=')) return { debitmemos: [] };
      throw new Error(`unexpected GET ${url}`);
    });

    expect(await resolveAndSync('debit-memo', 'stg-dm-1', 'push')).toBe(true);

    expect(getDependencyFailures()).toEqual([]);
    expect(fileAt(tmpDir, 'accounts', 'A-1.json')['_zdf']).toEqual({
      Production: { id: 'prod-acc-1', key: 'A-1' }, StagingUAT: { id: 'stg-acc-1', key: 'A-1' },
    });
  });
});
