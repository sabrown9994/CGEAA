import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL (snapshot protection, AC-6 "never silently overwrite"): a pull whose GET 404s calls
// deleteResourceFile(resource, id), which falls back to findByStoredId — and that matches ANY
// `_zdf[env].id`, not just the file's own id. So a 404 in the ACTIVE tenant deletes ANOTHER tenant's
// snapshot. Realistic FINT-17214 flow: Production snapshot DM-1 is linked to its StagingUAT replica via
// `create … --map-to` (_zdf.StagingUAT.id = stg-replica); the Draft replica is later deleted in
// StagingUAT; `pull debit-memo stg-replica` (StagingUAT active) 404s → the PRODUCTION snapshot file is
// unlinked. Same if a user pulls a Production id while StagingUAT is active.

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
import { writeResourceFile, writeResourceFileAs } from '../../helpers/file-io.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

type Spy = { mockRestore: () => void };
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

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'StagingUAT' });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-404-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  mockApiGet.mockRejectedValue({ statusCode: 404, message: 'Not Found', errors: [] });
});
afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

describe('ADVERSARIAL DEFECT: a 404 pull in one env deletes another env\'s snapshot', () => {
  it('pull of the (deleted) StagingUAT replica id must NOT delete the --map-to-linked PRODUCTION snapshot', async () => {
    const p = writeResourceFile('debit-memo', 'prod-dm-1', {
      id: 'prod-dm-1', number: 'DM-1', amount: 86.67,
      _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-replica', key: 'DM-STG-9' } },
    });
    const before = readFileSync(p, 'utf-8');
    await run('pull', 'debit-memo', 'stg-replica', '--no-dependency');
    expect(existsSync(p)).toBe(true);
    expect(readFileSync(p, 'utf-8')).toBe(before);
  });

  it('pull of a Production id while StagingUAT is active (404) must NOT delete the Production snapshot', async () => {
    const p = writeResourceFile('credit-memo', 'prod-cm-1', {
      id: 'prod-cm-1', number: 'CM-1', amount: 86.67,
      _zdf: { Production: { id: 'prod-cm-1', key: 'CM-1' } },
    });
    await run('pull', 'credit-memo', 'prod-cm-1', '--no-dependency');
    expect(existsSync(p)).toBe(true);
  });
});

describe('fix wave D1: the kept file is reported, and the ordinary 404 cleanup still works', () => {
  it('warns that the file was kept because it is linked to Production', async () => {
    writeResourceFile('debit-memo', 'prod-dm-1', {
      id: 'prod-dm-1', number: 'DM-1',
      _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-replica', key: 'DM-STG-9' } },
    });
    await run('pull', 'debit-memo', 'stg-replica', '--no-dependency');
    const warns = mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warns).toMatch(/file kept because it is linked to Production/);
  });

  it('a 404 for the active env\'s own single-env file still deletes it', async () => {
    const p = writeResourceFile('debit-memo', 'stg-own', { id: 'stg-own', number: 'DM-OWN', _zdf: { StagingUAT: { id: 'stg-own', key: 'DM-OWN' } } });
    await run('pull', 'debit-memo', 'stg-own', '--no-dependency');
    expect(existsSync(p)).toBe(false);
  });
});

describe('final-review fix wave 2a: 404 by NATURAL KEY, and the kept-file wording', () => {
  const HEX = '8a3681c984ae21d60184bf7c78b1326f';
  const warns = () => mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');

  it('pull credit-memo <number> that 404s deletes the active env\'s own CM-1.json, with no "kept" warning', async () => {
    const p = writeResourceFile('credit-memo', HEX, { id: HEX, number: 'CM-1', _zdf: { StagingUAT: { id: HEX, key: 'CM-1' } } });
    await run('pull', 'credit-memo', 'CM-1', '--no-dependency');
    expect(existsSync(p)).toBe(false);
    expect(warns()).not.toMatch(/kept/);
  });

  it('a foreign-linked file is still kept, worded "linked to Production"', async () => {
    const p = writeResourceFile('credit-memo', 'prod-cm-7', { id: 'prod-cm-7', number: 'CM-7', _zdf: { Production: { id: 'prod-cm-7', key: 'CM-7' } } });
    await run('pull', 'credit-memo', 'CM-7', '--no-dependency');
    expect(existsSync(p)).toBe(true);
    expect(warns()).toMatch(/kept .*CM-7\.json \(file kept because it is linked to Production\)\./);
    expect(warns()).not.toMatch(/another environment/);
  });

  it('a kept file with NO other-env link gets the neutral "could not confirm it belongs to StagingUAT" wording', async () => {
    const p = writeResourceFileAs('credit-memo', 'CM-9', { id: 'other-id', number: 'CM-OTHER' });
    await run('pull', 'credit-memo', 'CM-9', '--no-dependency');
    expect(existsSync(p)).toBe(true);
    expect(warns()).toMatch(/kept .*CM-9\.json \(could not confirm it belongs to StagingUAT\)\./);
    expect(warns()).not.toMatch(/linked to/);
  });
});
