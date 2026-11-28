import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// LIVE-FINDINGS F3 (task-13 intQA run, 2026-11-25, Q5 matrix): standalone memo charge-line shape
// vs `zuora-version`. Verified live: NO header → `chargeId`+`memoItemAmount` accepted (DMCG00005273);
// `330.0` → `productRatePlanChargeId`+`amount` accepted (DMCG00005274). The old shape is REJECTED at
// 256.0 / 257.0 / 329.0 (53920021) but accepted at 224.4 and 258–310 (non-monotonic, unreliable); the
// new shape was never tested below 330. So: unset → old shape, >= 330 → new shape, anything else →
// the user's lines exactly as written plus one warning. Real client version helpers are used.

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

const ACCT = '8a8aa0a4a212aa7201a2149af5b235b8';
const PRPC = '8a3684e48a649c0e018a696c084f1e09';
const OLD_LINE = { serviceStartDate: '2026-11-25', serviceEndDate: '2026-11-25', chargeId: PRPC, memoItemAmount: 86.67 };
const NEW_LINE = { serviceStartDate: '2026-11-25', serviceEndDate: '2026-11-25', productRatePlanChargeId: PRPC, amount: 86.67 };
const CREATED = { success: true, id: '8a8aa198a212aa7501a2149cddf3782b', number: 'DMCG00005274', status: 'Draft', amount: 86.67, taxAmount: 0, balance: 86.67, autoPay: false };

let tmpDir: string;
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
const sentCharges = () => (mockApiPost.mock.calls[0][1] as { charges: Record<string, unknown>[] }).charges;
const shapeWarnings = () => mockOutput.warn.mock.calls.map((c) => String(c[0])).filter((w) => /charge field names/.test(w));
function bodyFile(charges: unknown[]): string {
  const p = join(tmpDir, `body-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ accountId: ACCT, reasonCode: 'One Time Charge', comment: 'ZDFDM-20261125', charges }));
  return p;
}
const create = (version: string[], charges: unknown[]) =>
  run(...version, 'create', 'debit-memo', 'dm', '--account', ACCT, '-f', bodyFile(charges));

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setZuoraVersion(undefined);
  delete process.env.ZDF_ZUORA_VERSION;
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  tmpDir = mkdtempSync(join(tmpdir(), 'zdf-live-shape-'));
  process.env.ZDF_OUTPUT_DIR = tmpDir;
  mockApiPost.mockResolvedValue({ success: true, id: CREATED.id, number: CREATED.number });
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/debit-memos/${CREATED.id}`) return CREATED;
    if (url === `/v1/debit-memos/${CREATED.id}/items`) return { success: true, items: [] };
    throw new Error(`unexpected GET ${url}`);
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  setZuoraVersion(undefined);
  delete process.env.ZDF_ZUORA_VERSION;
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('F3 verified versions are normalised', () => {
  it.each([[OLD_LINE], [NEW_LINE]])('no header → chargeId+memoItemAmount, no warning (%#)', async (line) => {
    expect(await create([], [line])).toBe(0);
    expect(sentCharges()).toEqual([OLD_LINE]);
    expect(shapeWarnings()).toEqual([]);
  });

  it.each([['330.0'], ['330'], ['331.5']])('--zuora-version %s → productRatePlanChargeId+amount, no warning', async (v) => {
    expect(await create(['--zuora-version', v], [OLD_LINE])).toBe(0);
    expect(sentCharges()).toEqual([NEW_LINE]);
    expect(shapeWarnings()).toEqual([]);
  });
});

describe('F3 unverified versions send the lines exactly as written, with one warning', () => {
  it.each([['329.0'], ['257.0'], ['256.0'], ['224.4'], ['abc']])('--zuora-version %s: old and new lines kept as written', async (v) => {
    expect(await create(['--zuora-version', v], [OLD_LINE, NEW_LINE])).toBe(0);
    expect(sentCharges()).toEqual([OLD_LINE, NEW_LINE]);
    expect(shapeWarnings()).toEqual([
      `--zuora-version ${v}: charge field names for this version are not verified; sending your charge lines as written ` +
      '(verified: no header → chargeId+memoItemAmount; 330.0 → productRatePlanChargeId+amount)',
    ]);
  });

  it('ZDF_ZUORA_VERSION=257.0 behaves the same as the flag', async () => {
    process.env.ZDF_ZUORA_VERSION = '257.0';
    expect(await create([], [NEW_LINE])).toBe(0);
    expect(sentCharges()).toEqual([NEW_LINE]);
    expect(shapeWarnings()).toHaveLength(1);
  });

  it('validation still applies before any network call (mixed shape / missing id / bad amount)', async () => {
    for (const bad of [
      { chargeId: PRPC, amount: 1 },
      { memoItemAmount: 1 },
      { productRatePlanChargeId: PRPC, amount: -1 },
    ]) {
      expect(await create(['--zuora-version', '257.0'], [bad])).toBe(1);
    }
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(shapeWarnings()).toEqual([]);
  });
});
