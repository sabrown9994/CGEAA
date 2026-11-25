import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const mockGet = vi.hoisted(() => vi.fn());
const mockPut = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPut: mockPut, apiPost: vi.fn(), apiDelete: vi.fn(), apiQuery: vi.fn(), setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));
vi.mock('../../helpers/dependency-graph.js', () => ({
  setNoDependency: vi.fn(), setMaxTraversalNodes: vi.fn(), setMaxItems: vi.fn(), MAX_TRAVERSAL_NODES: 500, FETCH_ALL_ITEMS_MAX: 5000,
}));
vi.mock('../../helpers/production-guard.js', () => ({ confirmProduction: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));
const mockInfo = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const mockError = vi.hoisted(() => vi.fn());
const mockSuccess = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({ output: { success: mockSuccess, info: mockInfo, warn: mockWarn, error: mockError } }));

import { register, resolveMemo } from '../../commands/memo-actions.js';

class ProcessExit extends Error { constructor(public code: number) { super(`exit ${code}`); } }
vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new ProcessExit(c ?? 0); }) as never);

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
}
async function run(argv: string[]): Promise<number> {
  try { await makeProgram().parseAsync(['node', 'zdf', ...argv]); return 0; }
  catch (e) { if (e instanceof ProcessExit) return e.code; throw e; }
}
const allOut = () => [...mockInfo.mock.calls, ...mockWarn.mock.calls, ...mockSuccess.mock.calls].map(c => String(c[0])).join('\n');
const errOut = () => mockError.mock.calls.map(c => String(c[0])).join('\n');

const draft = { id: 'ID1', debitMemoNumber: 'DM-1', status: 'Draft', amount: 100, taxAmount: 8, balance: 0 };

beforeEach(() => { vi.clearAllMocks(); });

describe('resolveMemo', () => {
  it('GETs by encoded key and returns the record', async () => {
    mockGet.mockResolvedValue(draft);
    expect(await resolveMemo('debit-memo', 'DM 1')).toEqual(draft);
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/DM%201');
  });
  it('throws not found when the body has no id', async () => {
    mockGet.mockResolvedValue({});
    await expect(resolveMemo('credit-memo', 'X')).rejects.toThrow('credit-memo X not found');
  });
  it('throws on rejected read', async () => {
    mockGet.mockResolvedValue({ success: false, reasons: [{ code: 1, message: 'bad' }] });
    await expect(resolveMemo('debit-memo', 'X')).rejects.toThrow(/rejected/);
  });
});

describe('post debit-memo', () => {
  it('Draft -> exactly one PUT to /post with {} and prints before/after', async () => {
    mockGet.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, status: 'Posted', balance: 108 });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'ID1'])).toBe(0);
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/ID1/post', {});
    const out = allOut();
    expect(out).toContain('Posted');
    expect(out).toContain('108');
    expect(out).toMatch(/cannot be unposted or deleted/);
  });
  it('uses the memo real id when a number is given', async () => {
    mockGet.mockResolvedValue(draft);
    mockPut.mockResolvedValue({ success: true });
    await run(['post', 'debit-memo', 'DM-1']);
    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/ID1/post', {});
  });
  it('Posted -> error, no PUT', async () => {
    mockGet.mockResolvedValue({ ...draft, status: 'Posted' });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('debit-memo DM-1 is already Posted; nothing changed');
  });
  it('Canceled -> error naming status, no PUT', async () => {
    mockGet.mockResolvedValue({ ...draft, status: 'Canceled' });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(mockPut).not.toHaveBeenCalled();
    expect(errOut()).toContain('already Canceled');
  });
  it('PUT success:false surfaces the error', async () => {
    mockGet.mockResolvedValue(draft);
    mockPut.mockResolvedValue({ success: false, reasons: [{ code: 5, message: 'nope' }] });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(1);
    expect(errOut()).toContain('nope');
  });
  it('post-read failure after successful post: warns, exit 0', async () => {
    mockGet.mockResolvedValueOnce(draft).mockRejectedValueOnce(new Error('boom'));
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'debit-memo', 'DM-1'])).toBe(0);
    expect(mockWarn.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/memo was posted; could not re-read it: .*boom/);
  });
});

describe('post credit-memo', () => {
  it('posts and prints unappliedAmount', async () => {
    const cm = { id: 'C1', creditMemoNumber: 'CM-1', status: 'Draft', amount: 50, taxAmount: 4, balance: 0, unappliedAmount: 0 };
    mockGet.mockResolvedValueOnce(cm).mockResolvedValueOnce({ ...cm, status: 'Posted', unappliedAmount: 54 });
    mockPut.mockResolvedValue({ success: true });
    expect(await run(['post', 'credit-memo', 'CM-1'])).toBe(0);
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/C1/post', {});
    expect(allOut()).toMatch(/unappliedAmount[^\n]*54/);
  });
});
