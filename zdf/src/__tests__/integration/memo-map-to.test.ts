import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// REAL-FILESYSTEM test for `create debit-memo|credit-memo … --map-to <snapshot>` (AC-6.2, FINT-17214
// G6): after a successful create, `_zdf[activeEnv] = {id, key}` is written onto a named local
// snapshot (e.g. the Production memo the new StagingUAT memo replicates), preserving its other env
// entries, so the two are linked without hand edits. Real buildProgram/file-io/env-map; only the
// network, the active-env selector and the output sink are mocked.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({
  apiGet: mockApiGet,
  apiPost: mockApiPost,
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  apiQuery: vi.fn().mockResolvedValue([]),
  setDebug: vi.fn(), setZuoraVersion: vi.fn(),
  zuoraVersionAtLeast: vi.fn(() => false),
  getZuoraVersion: vi.fn(() => undefined),
  setMaxRows: vi.fn(),
  APIQUERY_MAX_ROWS: 5000,
}));

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { writeResourceFile } from '../../helpers/file-io.js';

const ACCT = '8a3681c984ae21d60184bf7c78b1326f';
const STANDALONE_BODY = { accountId: ACCT, reasonCode: 'One Time Charge', charges: [{ chargeId: 'c-1', memoItemAmount: 86.67 }] };

let tmpDir: string;
type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;

const run = (...args: string[]) => buildProgram().parseAsync(['node', 'zdf', ...args]);
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf-8')) as Record<string, unknown>;

function prodSnapshot(kind: 'debit-memo' | 'credit-memo'): string {
  // Pulled-from-Production snapshot: own id = _zdf.Production.id, extra fields that must survive.
  return writeResourceFile(kind, 'prod-memo-1', {
    id: 'prod-memo-1',
    number: 'MEMO-PROD-1',
    amount: 86.67,
    comment: 'pulled from prod',
    items: [{ id: 'it-1', amount: 86.67 }],
    _zdf: { Production: { id: 'prod-memo-1', key: 'MEMO-PROD-1' } },
  });
}

function bodyFile(body: unknown): string {
  const p = join(tmpDir, `body-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(body, null, 2));
  return p;
}

function routeStandalone(kind: 'debit-memo' | 'credit-memo'): void {
  mockApiPost.mockResolvedValue({ success: true, id: 'stg-new-1', number: 'MEMO-STG-9' });
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/${kind}s/stg-new-1`) return { success: true, id: 'stg-new-1', number: 'MEMO-STG-9', status: 'Draft', autoPay: false };
    if (url === `/v1/${kind}s/stg-new-1/items`) return { success: true, items: [] };
    throw new Error(`unexpected GET ${url}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'StagingUAT' });
  tmpDir = mkdtempSync(join(tmpdir(), 'zdf-map-to-'));
  process.env.ZDF_OUTPUT_DIR = tmpDir;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('create debit-memo --account -f … --map-to (standalone)', () => {
  it('writes _zdf.StagingUAT onto the snapshot named by PATH, keeps _zdf.Production, own id and every other field', async () => {
    const snap = prodSnapshot('debit-memo');
    const before = readJson(snap);
    routeStandalone('debit-memo');

    await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', snap);

    const after = readJson(snap);
    expect(after['_zdf']).toEqual({
      Production: { id: 'prod-memo-1', key: 'MEMO-PROD-1' },
      StagingUAT: { id: 'stg-new-1', key: 'MEMO-STG-9' },
    });
    const { _zdf: _a, ...restAfter } = after;
    const { _zdf: _b, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore); // id untouched, nothing else changed
    expect(mockOutput.error).not.toHaveBeenCalled();
    expect(mockOutput.success).toHaveBeenCalledWith(expect.stringContaining('Debit memo created'));
  });

  it('resolves the snapshot by memo NUMBER (natural-key filename)', async () => {
    const snap = prodSnapshot('debit-memo');
    routeStandalone('debit-memo');

    await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', 'MEMO-PROD-1');

    expect(readJson(snap)['_zdf']).toMatchObject({ StagingUAT: { id: 'stg-new-1', key: 'MEMO-STG-9' } });
  });

  it('resolves the snapshot by its stored (Production) id', async () => {
    const snap = prodSnapshot('debit-memo');
    routeStandalone('debit-memo');

    await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', 'prod-memo-1');

    expect(readJson(snap)['_zdf']).toMatchObject({ Production: { id: 'prod-memo-1' }, StagingUAT: { id: 'stg-new-1' } });
  });

  it('unresolvable --map-to → error BEFORE any network call', async () => {
    await expect(
      run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', 'MEMO-NOPE'),
    ).rejects.toThrow('exit 1');
    expect(mockOutput.error).toHaveBeenCalledWith(expect.stringContaining('--map-to MEMO-NOPE'));
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('a --map-to snapshot that is not a JSON object → error before any network call', async () => {
    const bad = join(tmpDir, 'bad.json');
    writeFileSync(bad, '[1,2]');
    await expect(
      run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', bad),
    ).rejects.toThrow('exit 1');
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('a snapshot already mapped in the active env → error before any network call (would orphan the existing mapping)', async () => {
    const snap = writeResourceFile('debit-memo', 'prod-memo-1', {
      id: 'prod-memo-1', number: 'MEMO-PROD-1',
      _zdf: { Production: { id: 'prod-memo-1', key: 'MEMO-PROD-1' }, StagingUAT: { id: 'stg-old', key: 'MEMO-STG-1' } },
    });
    const before = readFileSync(snap, 'utf-8');
    await expect(
      run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', snap),
    ).rejects.toThrow('exit 1');
    expect(mockOutput.error).toHaveBeenCalledWith(expect.stringContaining('already maps StagingUAT'));
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(readFileSync(snap, 'utf-8')).toBe(before);
  });

  it('--map-to naming the -f body file itself → info no-op (Task 7 already records the mapping there)', async () => {
    const f = bodyFile(STANDALONE_BODY);
    routeStandalone('debit-memo');

    await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', f, '--map-to', f);

    expect(readJson(f)['_zdf']).toEqual({ StagingUAT: { id: 'stg-new-1', key: 'MEMO-STG-9' } });
    expect(mockOutput.info).toHaveBeenCalledWith(expect.stringContaining('--map-to names the create body file'));
  });

  it('snapshot write fails after the create → warns with the exact _zdf JSON, never throws (exit 0)', async () => {
    const snap = prodSnapshot('debit-memo');
    routeStandalone('debit-memo');
    chmodSync(snap, 0o444);
    try {
      await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', snap);
    } finally {
      chmodSync(snap, 0o644);
    }
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockOutput.warn).toHaveBeenCalledWith(
      expect.stringContaining(`"_zdf": {"StagingUAT": {"id": "stg-new-1", "key": "MEMO-STG-9"}}`),
    );
    expect(mockOutput.warn).toHaveBeenCalledWith(expect.stringContaining(snap));
    expect(readJson(snap)['_zdf']).toEqual({ Production: { id: 'prod-memo-1', key: 'MEMO-PROD-1' } });
    expect(mockOutput.success).toHaveBeenCalledWith(expect.stringContaining('Debit memo created'));
  });

  it('the body sent to Zuora is unchanged by --map-to', async () => {
    const snap = prodSnapshot('debit-memo');
    routeStandalone('debit-memo');
    await run('create', 'debit-memo', 'x', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY), '--map-to', snap);
    const withMapTo = mockApiPost.mock.calls[0];

    mockApiPost.mockClear();
    await run('create', 'debit-memo', 'y', '--account', ACCT, '-f', bodyFile(STANDALONE_BODY));
    expect(mockApiPost.mock.calls[0]).toEqual(withMapTo);
  });
});

describe('create … --invoice -f … --map-to (invoice-scoped)', () => {
  it('credit-memo: writes _zdf.StagingUAT = {id, key from the create response} onto the snapshot', async () => {
    const snap = prodSnapshot('credit-memo');
    mockApiPost.mockResolvedValue({ success: true, id: 'stg-cm-1', number: 'CM-STG-1' });
    const body = { items: [{ invoiceItemId: 'ii-1', amount: 5, skuName: 'SKU-1' }] };

    await run('create', 'credit-memo', 'x', '--invoice', 'INV-1', '-f', bodyFile(body), '--map-to', snap);

    expect(mockApiPost).toHaveBeenCalledWith('/v1/credit-memos/invoice/INV-1', body);
    expect(readJson(snap)['_zdf']).toEqual({
      Production: { id: 'prod-memo-1', key: 'MEMO-PROD-1' },
      StagingUAT: { id: 'stg-cm-1', key: 'CM-STG-1' },
    });
    expect(mockApiGet).not.toHaveBeenCalled(); // no extra network call added
  });

  it('debit-memo: unresolvable --map-to fails before the POST', async () => {
    await expect(
      run('create', 'debit-memo', 'x', '--invoice', 'INV-1', '-f', bodyFile({ items: [] }), '--map-to', 'nope'),
    ).rejects.toThrow('exit 1');
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('debit-memo: --map-to naming the -f body file → mapping written there (the invoice-scoped -f path records no mapping itself)', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'stg-dm-1', number: 'DM-STG-1' });
    const f = bodyFile({ items: [{ invoiceItemId: 'ii-1', amount: 5, skuName: 'S' }] });

    await run('create', 'debit-memo', 'x', '--invoice', 'INV-1', '-f', f, '--map-to', f);

    expect(readJson(f)['_zdf']).toEqual({ StagingUAT: { id: 'stg-dm-1', key: 'DM-STG-1' } });
  });
});
