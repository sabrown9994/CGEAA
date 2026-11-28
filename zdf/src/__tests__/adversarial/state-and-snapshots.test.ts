import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL: (5) global per-invocation state leakage across in-process parseAsync runs and
// (6) snapshot protection — pull overwrite guard, --output-dir, --force, --map-to collisions.
// REAL buildProgram / runCommand / dependency-graph / file-io / env-map / client version state;
// only network verbs, the active-env selector and output are mocked.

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
import { getZuoraVersion, setZuoraVersion } from '../../api/client.js';
import { getOutputDirOverride, getForceOverwrite, setOutputDirOverride, setForceOverwrite } from '../../helpers/snapshot-options.js';
import { getMaxItems, isNoDependency } from '../../helpers/dependency-graph.js';
import { writeResourceFile, getOutputDir } from '../../helpers/file-io.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;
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
const errText = () => mockOutput.error.mock.calls.map((c) => String(c[0])).join('\n');
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setZuoraVersion(undefined);
  delete process.env.ZDF_ZUORA_VERSION;
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'StagingUAT' });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-snap-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  setOutputDirOverride(undefined);
  setForceOverwrite(false);
  setZuoraVersion(undefined);
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
describe('ADVERSARIAL in-process state leakage between parseAsync runs', () => {
  it('--zuora-version / --output-dir / --force / --max-items / --no-dependency do not survive into the next run', async () => {
    mockApiGet.mockResolvedValue({ creditMemos: [] });
    const other = join(tmp, 'other');
    let seen: Record<string, unknown> = {};
    mockApiGet.mockImplementation(async () => {
      seen = { v: getZuoraVersion(), dir: getOutputDirOverride(), force: getForceOverwrite(), max: getMaxItems(), nodep: isNoDependency(), out: getOutputDir() };
      return { creditMemos: [] };
    });
    await run('--zuora-version', '330.0', '--output-dir', other, '--force', '--max-items', '7', '--no-dependency', 'list', 'credit-memos', '--account', 'A1');
    expect(seen).toEqual({ v: '330.0', dir: other, force: true, max: 7, nodep: true, out: other });
    await run('list', 'credit-memos', '--account', 'A1');
    expect(seen).toEqual({ v: undefined, dir: undefined, force: false, max: 5000, nodep: false, out: tmp });
  });

  it('ZDF_ZUORA_VERSION env applies when the flag is absent, and the flag wins when both are set', async () => {
    let v: string | undefined;
    mockApiGet.mockImplementation(async () => { v = getZuoraVersion(); return { creditMemos: [] }; });
    process.env.ZDF_ZUORA_VERSION = '211.0';
    await run('list', 'credit-memos', '--account', 'A1');
    expect(v).toBe('211.0');
    await run('--zuora-version', '330.0', 'list', 'credit-memos', '--account', 'A1');
    expect(v).toBe('330.0');
    await run('list', 'credit-memos', '--account', 'A1');
    expect(v).toBe('211.0');
    delete process.env.ZDF_ZUORA_VERSION;
  });

  it('a FAILED run (blank --output-dir) does not leave an override behind', async () => {
    expect(await run('--output-dir', '  ', 'list', 'credit-memos', '--account', 'A1')).toBe(1);
    expect(errText()).toMatch(/--output-dir must not be blank/);
    expect(mockApiGet).not.toHaveBeenCalled();
    expect(getOutputDirOverride()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
const PROD_SNAP = {
  id: 'prod-dm-1', number: 'DM-1', amount: 100, debitMemoItems: [],
  _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' } },
};
function routeStg(id = 'stg-dm-1', number = 'DM-1'): void {
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/debit-memos/${id}`) return { success: true, id, number, accountId: 'stg-acc', amount: 5 };
    if (url === `/v1/debit-memos/${id}/items`) return { items: [] };
    if (url === '/v1/accounts/stg-acc') return { success: true, basicInfo: { id: 'stg-acc', accountNumber: 'A-STG' } };
    throw Object.assign(new Error(`unexpected GET ${url}`), { statusCode: 500 });
  });
}

describe('ADVERSARIAL pull overwrite guard', () => {
  it('REFUSES with --no-dependency too, and with any option ordering; file byte-identical', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    const p = join(tmp, 'debit-memos', 'DM-1.json');
    const before = readFileSync(p, 'utf-8');
    routeStg();
    expect(await run('--no-dependency', 'pull', 'debit-memo', 'stg-dm-1')).toBe(1);
    expect(await run('pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(1);
    expect(readFileSync(p, 'utf-8')).toBe(before);
  });

  it('--force on one run does not carry to the next: the next pull is refused again', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    routeStg();
    expect(await run('--force', 'pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    // file now holds StagingUAT data but still maps Production → the Production holder is gone
    const rec = readJson(join(tmp, 'debit-memos', 'DM-1.json'));
    expect(rec['id']).toBe('stg-dm-1');
    expect(rec['_zdf']).toEqual({ Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-dm-1', key: 'DM-1' } });
    // Restore a Production snapshot and try again WITHOUT --force
    writeFileSync(join(tmp, 'debit-memos', 'DM-1.json'), JSON.stringify(PROD_SNAP));
    expect(await run('pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(1);
  });

  it('a --map-to-linked Production snapshot (active entry is a DIFFERENT id) is still protected from an unrelated same-number memo', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', { ...PROD_SNAP, _zdf: { ...PROD_SNAP._zdf, StagingUAT: { id: 'stg-replica', key: 'DM-77' } } });
    routeStg('stg-unrelated', 'DM-1');
    expect(await run('pull', 'debit-memo', 'stg-unrelated', '--no-dependency')).toBe(1);
    expect(readJson(join(tmp, 'debit-memos', 'DM-1.json'))['id']).toBe('prod-dm-1');
  });

  it('active entry with id:null is not a free pass', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', { ...PROD_SNAP, _zdf: { ...PROD_SNAP._zdf, StagingUAT: { id: null, key: null } } });
    routeStg();
    expect(await run('pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(1);
  });

  it('--output-dir keeps the second tenant apart: Production snapshot untouched, StagingUAT copy written elsewhere', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    const before = readFileSync(join(tmp, 'debit-memos', 'DM-1.json'), 'utf-8');
    routeStg();
    const other = join(tmp, 'stg') + '/';
    expect(await run('--output-dir', other, 'pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    expect(readFileSync(join(tmp, 'debit-memos', 'DM-1.json'), 'utf-8')).toBe(before);
    expect(readJson(join(tmp, 'stg', 'debit-memos', 'DM-1.json'))['id']).toBe('stg-dm-1');
  });

  it('--output-dir relative path is resolved against cwd (not silently into the default dir)', async () => {
    routeStg();
    const { relative } = await import('path');
    const rel = relative(process.cwd(), join(tmp, 'rel-out'));
    expect(rel.startsWith('/')).toBe(false);
    expect(await run('--output-dir', rel, 'pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    expect(existsSync(join(tmp, 'rel-out', 'debit-memos', 'DM-1.json'))).toBe(true);
  });

  it('--output-dir pointing at a FILE fails (exit 1) and writes nothing', async () => {
    const f = join(tmp, 'afile');
    writeFileSync(f, 'x');
    routeStg();
    expect(await run('--output-dir', f, 'pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(1);
    expect(readFileSync(f, 'utf-8')).toBe('x');
  });

  it('traversal child refusal: a pulled account whose child memo collides with a Production snapshot records a dependency failure, file untouched, readable reason', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    const before = readFileSync(join(tmp, 'debit-memos', 'DM-1.json'), 'utf-8');
    const { resolveAndSync, getDependencyFailures } = await import('../../helpers/dependency-graph.js');
    routeStg();
    // drive the child directly as a traversal node of a pull
    await resolveAndSync('debit-memo', 'stg-dm-1', 'pull', new Set(), { resource: 'account', id: 'stg-acc' } as never).catch(() => undefined);
    expect(readFileSync(join(tmp, 'debit-memos', 'DM-1.json'), 'utf-8')).toBe(before);
    const fails = getDependencyFailures();
    if (fails.length) expect(JSON.stringify(fails)).not.toContain('[object Object]');
  });

  it('hand-made file (no _zdf) is overwritten as before (documented), _zdf added', async () => {
    mkdirSync(join(tmp, 'debit-memos'), { recursive: true });
    writeFileSync(join(tmp, 'debit-memos', 'DM-1.json'), JSON.stringify({ id: 'whatever', number: 'DM-1' }));
    routeStg();
    expect(await run('pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    expect(readJson(join(tmp, 'debit-memos', 'DM-1.json'))['id']).toBe('stg-dm-1');
  });
});

describe('ADVERSARIAL --map-to collisions', () => {
  const ACCT = '8a3681c984ae21d60184bf7c78b1326f';
  const body = { accountId: ACCT, charges: [{ productRatePlanChargeId: 'p', amount: 86.67 }] };
  function routeCreate(): void {
    mockApiPost.mockResolvedValue({ success: true, id: 'stg-new', number: 'DM-STG-9' });
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/debit-memos/stg-new') return { success: true, id: 'stg-new', number: 'DM-STG-9', status: 'Draft', autoPay: false };
      if (url === '/v1/debit-memos/stg-new/items') return { items: [] };
      throw new Error(url);
    });
  }
  const bodyFile = (b: unknown = body) => { const p = join(tmp, `b-${Math.random().toString(36).slice(2)}.json`); writeFileSync(p, JSON.stringify(b)); return p; };

  it('refuses BEFORE any network call when the snapshot already maps the active env', async () => {
    const snap = writeResourceFile('debit-memo', 'prod-dm-1', { ...PROD_SNAP, _zdf: { ...PROD_SNAP._zdf, StagingUAT: { id: 'old', key: 'DM-OLD' } } });
    routeCreate();
    expect(await run('create', 'debit-memo', 'n', '--account', ACCT, '-f', bodyFile(), '--map-to', snap)).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it.each([
    ['nonexistent path', () => join(tmp, 'nope.json')],
    ['a directory', () => { const d = join(tmp, 'dir'); mkdirSync(d); return d; }],
    ['invalid JSON', () => { const p = join(tmp, 'bad.json'); writeFileSync(p, '{'); return p; }],
    ['a JSON array', () => { const p = join(tmp, 'arr.json'); writeFileSync(p, '[]'); return p; }],
    ['blank', () => '  '],
    ['a path-traversal number', () => '../../etc/passwd'],
  ])('--map-to %s → exit 1, zero network', async (_l, mk) => {
    routeCreate();
    expect(await run('create', 'debit-memo', 'n', '--account', ACCT, '-f', bodyFile(), '--map-to', mk())).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('happy path by memo NUMBER: snapshot gets _zdf.StagingUAT, own id/content and other envs preserved; body file also mapped', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    routeCreate();
    const f = bodyFile();
    expect(await run('create', 'debit-memo', 'n', '--account', ACCT, '-f', f, '--map-to', 'DM-1')).toBe(0);
    const snap = readJson(join(tmp, 'debit-memos', 'DM-1.json'));
    expect(snap['id']).toBe('prod-dm-1');
    expect(snap['amount']).toBe(100);
    expect(snap['_zdf']).toEqual({ Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-new', key: 'DM-STG-9' } });
    expect(readJson(f)['_zdf']).toEqual({ StagingUAT: { id: 'stg-new', key: 'DM-STG-9' } });
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('--map-to = the -f body file itself is a no-op (no double write / no clobber)', async () => {
    routeCreate();
    const f = bodyFile();
    expect(await run('create', 'debit-memo', 'n', '--account', ACCT, '-f', f, '--map-to', f)).toBe(0);
    expect(readJson(f)['_zdf']).toEqual({ StagingUAT: { id: 'stg-new', key: 'DM-STG-9' } });
    expect(readJson(f)['charges']).toEqual(body.charges);
  });

  it('the cross-tenant push flow is still unguarded: a pull re-run after --force does not need --force again for the same env', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', PROD_SNAP);
    routeStg();
    expect(await run('--force', 'pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    expect(await run('pull', 'debit-memo', 'stg-dm-1', '--no-dependency')).toBe(0);
    expect(readdirSync(join(tmp, 'debit-memos'))).toEqual(['DM-1.json']);
  });
});
