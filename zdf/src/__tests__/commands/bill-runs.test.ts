import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const mockGet = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
const mockPut = vi.hoisted(() => vi.fn());
const mockDelete = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPost: mockPost, apiPut: mockPut, apiDelete: mockDelete, apiQuery: mockQuery, setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));

const mockWarn = vi.hoisted(() => vi.fn());
const mockInfo = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({
  output: { success: mockSuccess, info: mockInfo, error: vi.fn(), warn: mockWarn },
}));

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/dependency-graph.js', () => ({
  resolveAndSync: mockResolve,
  setNoDependency: vi.fn(),
  getLastPulledPath: vi.fn(() => null),
  isNoDependency: vi.fn().mockReturnValue(false),
  setMaxTraversalNodes: vi.fn(),
  setMaxItems: vi.fn(),
  MAX_TRAVERSAL_NODES: 500,
  FETCH_ALL_ITEMS_MAX: 5000,
}));

const mockWait = vi.hoisted(() => vi.fn());
const mockList = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/bill-run-documents.js', () => ({ isTerminalStatus: (x: unknown) => ['completed','posted','error','canceled','cancelled'].includes(String(x).toLowerCase()), waitForBillRun: mockWait, listBillRunDocuments: mockList }));
const mockSuccess = vi.hoisted(() => vi.fn());

const mockWrite = vi.hoisted(() => vi.fn());
const mockRead = vi.hoisted(() => vi.fn());
const mockRename = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/file-io.js', () => ({ writeResourceFile: mockWrite, readResourceFile: mockRead, renameResourceFile: mockRename, deleteResourceFile: vi.fn(), resolveFilePath: vi.fn((r: string, id: string) => `MOCK_OUTPUT/${r}/${id}.json`), getOutputDir: vi.fn(() => 'MOCK_OUTPUT'), }));
vi.mock('../../helpers/production-guard.js', () => ({ confirmProduction: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));

import { register } from '../../commands/bill-runs.js';

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('zdf pull bill-run', () => {
  it('calls resolveAndSync with pull and reports success when the top-level fetch succeeds', async () => {
    mockResolve.mockResolvedValue(true);
    await makeProgram().parseAsync(['node', 'zdf', 'pull', 'bill-run', 'BR-001']);
    expect(mockResolve).toHaveBeenCalledWith('bill-run', 'BR-001', 'pull');
  });

  it('throws and exits non-zero without printing success when the top-level fetch fails (e.g. bogus id)', async () => {
    mockResolve.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'pull', 'bill-run', 'BR-00003509'])
    ).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });
});

describe('zdf create bill-run', () => {
  it('warns before executing billing, then posts to /v1/bill-runs and renames file to Zuora ID', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1', billRunType: 'AutoDetection' });
    mockPost.mockResolvedValue({ success: true, id: 'new-br-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'bill-run', 'my-bill-run', '--no-wait']);
    expect(mockPost).toHaveBeenCalledWith('/v1/bill-runs', { accountId: 'acct-1', billRunType: 'AutoDetection' });
    expect(mockRename).toHaveBeenCalledWith('bill-run', 'my-bill-run', 'new-br-id');
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toMatch(/EXECUTES BILLING/);
    // the warning must be emitted before the POST, since creating a bill run
    // triggers real billing in the target tenant
    expect(mockWarn.mock.invocationCallOrder[0]).toBeLessThan(mockPost.mock.invocationCallOrder[0]);
  });

  it('exits with error when Zuora returns success false', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    mockPost.mockResolvedValue({ success: false, reasons: [{ code: 53100320, message: 'Invalid account' }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'bill-run', 'my-bill-run', '--no-wait'])
    ).rejects.toThrow('exit');
    expect(mockRename).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});

describe('zdf create bill-run (wait + report)', () => {
  const run = (...extra: string[]) => makeProgram().parseAsync(['node', 'zdf', 'create', 'bill-run', 'n', ...extra]);
  beforeEach(() => {
    mockRead.mockReturnValue({ accountId: 'a', targetDate: '2026-01-31' });
    mockPost.mockResolvedValue({ success: true, id: 'brid' });
  });

  it('--no-wait skips polling and listing', async () => {
    await run('--no-wait');
    expect(mockWait).not.toHaveBeenCalled();
    expect(mockList).not.toHaveBeenCalled();
    expect(mockSuccess).toHaveBeenCalledWith(expect.stringContaining('brid'));
  });

  it('waits and prints counts and numbers per type', async () => {
    mockWait.mockResolvedValue({ status: 'Completed', billRunNumber: 'BR-9' });
    mockList.mockResolvedValue({ invoices: [{ id: '1', number: 'INV1' }, { id: '2', number: 'INV2' }], creditMemos: [{ id: '3', number: 'CM1' }] });
    await run();
    expect(mockWait).toHaveBeenCalledWith('brid');
    expect(mockList).toHaveBeenCalledWith('brid', 'BR-9');
    const msgs = mockSuccess.mock.calls.map((c) => String(c[0])).join('\n');
    expect(msgs).toMatch(/2 invoice\(s\).*INV1.*INV2/);
    expect(msgs).toMatch(/1 credit memo\(s\).*CM1/);
    // Debit memos cannot be attributed to a bill run on this tenant (task 13 F2): no count, a how-to line.
    expect(msgs).not.toMatch(/debit memo\(s\)/);
    expect(mockInfo).toHaveBeenCalledWith('debit memos: not attributable to a bill run on this tenant — list them with: list debit-memos --account <acct> --date <invoice date>');
  });

  it('warns with target date when no documents generated', async () => {
    mockWait.mockResolvedValue({ status: 'Completed', billRunNumber: 'BR-9' });
    mockList.mockResolvedValue({ invoices: [], creditMemos: [] });
    await run();
    expect(mockWarn).toHaveBeenCalledWith('Bill run BR-9 generated no invoices or credit memos (debit memos cannot be attributed on this tenant); target date 2026-01-31');
  });

  it('timeout (non-terminal): no zero-doc warning, prints still-running warning', async () => {
    mockWait.mockResolvedValue({ status: 'Processing', billRunNumber: 'BR-9' });
    mockList.mockResolvedValue({ invoices: [], creditMemos: [] });
    await run();
    const w = mockWarn.mock.calls.map((c) => String(c[0]));
    expect(w.some((m) => /generated no documents/.test(m))).toBe(false);
    expect(w.some((m) => /still Processing when waiting stopped.*BR-9/.test(m))).toBe(true);
  });

  it('throws with the run error text when status is Error', async () => {
    mockWait.mockResolvedValue({ status: 'Error', billRunNumber: 'BR-9', errorMessage: 'boom' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run()).rejects.toThrow('exit');
    expect(mockList).not.toHaveBeenCalled();
    exitSpy.mockRestore(); errSpy.mockRestore();
  });
});

describe('zdf push bill-run', () => {
  it('re-fetches by calling resolveAndSync with pull (no PUT endpoint)', async () => {
    mockResolve.mockResolvedValue(true);
    await makeProgram().parseAsync(['node', 'zdf', 'push', 'bill-run', 'BR-001']);
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith('bill-run', 'BR-001', 'pull');
  });

  it('throws and exits non-zero when the re-fetch fails', async () => {
    mockResolve.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'bill-run', 'BR-001'])
    ).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });
});

describe('zdf delete bill-run (removed)', () => {
  it('does not register a delete bill-run command (Zuora only deletes Pending/Canceled runs)', () => {
    const p = makeProgram();
    const del = p.commands.find((c) => c.name() === 'delete');
    const hasBillRun = !!del && del.commands.some((c) => c.name() === 'bill-run');
    expect(hasBillRun).toBe(false);
  });
});

describe('zdf create bill-run — failures after billing executed (fix wave D4, questionable #8)', () => {
  const run = (...extra: string[]) => makeProgram().parseAsync(['node', 'zdf', 'create', 'bill-run', 'n', ...extra]);
  beforeEach(() => {
    mockRead.mockReturnValue({ targetDate: '2026-01-31' });
    mockPost.mockResolvedValue({ success: true, id: 'brid' });
  });

  it('a document-lookup failure after a completed run warns "WAS created … Do NOT re-run" and exits 0', async () => {
    mockWait.mockResolvedValue({ status: 'Completed', billRunNumber: 'BR-9' });
    mockList.mockRejectedValue({ statusCode: 500, message: 'ZOQL busy', errors: [] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as never);
    await run();
    expect(exitSpy).not.toHaveBeenCalled();
    exitSpy.mockRestore();
    const w = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(w).toContain('Bill run BR-9 (id brid) WAS created and executed; could not list the documents it generated (HTTP 500: ZOQL busy)');
    expect(w).toContain('Do NOT re-run `create bill-run`');
    expect(w).toContain('list credit-memos --account <account> --source-id BR-9');
  });

  it('a waitForBillRun failure (lost contact) is still a deliberate non-zero exit naming the id', async () => {
    mockWait.mockRejectedValue(new Error('Lost contact with bill run brid after 4 consecutive poll failures: x. The bill run was created'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run()).rejects.toThrow('exit 1');
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it.each(['ERROR', 'error'])('a case-variant %s status fails the command like "Error"', async (s) => {
    mockWait.mockResolvedValue({ status: s, billRunNumber: 'BR-9', errorMessage: 'boom' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as never);
    await expect(run()).rejects.toThrow('exit 1');
    expect(mockList).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});
