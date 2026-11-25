import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiQuery: mockQuery, setZuoraVersion: vi.fn() }));
const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({ output: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: mockWarn } }));

import { waitForBillRun, listBillRunDocuments } from '../../helpers/bill-run-documents.js';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

describe('waitForBillRun', () => {
  it('polls Pending -> Completed with fake timers', async () => {
    vi.useFakeTimers();
    mockGet.mockResolvedValueOnce({ status: 'Pending' }).mockResolvedValueOnce({ status: 'Processing' }).mockResolvedValueOnce({ status: 'Completed', id: 'x' });
    const p = waitForBillRun('x', { intervalMs: 3000 });
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toMatchObject({ status: 'Completed' });
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(mockGet).toHaveBeenCalledWith('/v1/bill-runs/x');
  });
  it.each(['Posted', 'Error', 'Canceled', 'Cancelled'])('treats %s as terminal', async (s) => {
    mockGet.mockResolvedValue({ status: s });
    expect(await waitForBillRun('x', { intervalMs: 1 })).toMatchObject({ status: s });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
  it('on timeout returns last record and warns', async () => {
    mockGet.mockResolvedValue({ status: 'Pending' });
    const r = await waitForBillRun('x', { intervalMs: 1, timeoutMs: 5 });
    expect(r).toMatchObject({ status: 'Pending' });
    expect(mockWarn).toHaveBeenCalledWith(expect.stringMatching(/Timed out/));
  });
});

describe('listBillRunDocuments', () => {
  it('collects invoices, credit memos and filtered debit memos', async () => {
    mockQuery.mockResolvedValue([{ Id: 'i1', InvoiceNumber: 'INV1' }]);
    mockGet.mockImplementation(async (u: string) => {
      if (u.startsWith('/v1/credit-memos')) return { creditMemos: [{ id: 'c1', memoNumber: 'CM1' }] };
      return { debitmemos: [
        { id: 'd1', memoNumber: 'DM1', sourceId: 'BR-1', sourceType: 'BillRun' },
        { id: 'd2', memoNumber: 'DM2', sourceId: 'OTHER' },
        { id: 'd3', memoNumber: 'DM3', sourceId: 'BR-1', sourceType: 'Subscription' },
      ] };
    });
    const r = await listBillRunDocuments('brid', 'BR-1');
    expect(r.invoices).toEqual([{ id: 'i1', number: 'INV1' }]);
    expect(r.creditMemos).toEqual([{ id: 'c1', number: 'CM1' }]);
    expect(r.debitMemos).toEqual([{ id: 'd1', number: 'DM1' }]);
    expect(mockGet).toHaveBeenCalledWith(expect.stringContaining('/v1/debit-memos?sourceId=BR-1'));
  });
});
