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
  it('survives one transient poll failure', async () => {
    mockGet.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce({ status: 'Completed' });
    expect(await waitForBillRun('x', { intervalMs: 1, retryDelayMs: 1 })).toMatchObject({ status: 'Completed' });
  });
  it('throws naming the bill run after four consecutive failures', async () => {
    mockGet.mockRejectedValue(new Error('503'));
    await expect(waitForBillRun('brid-7', { intervalMs: 1, retryDelayMs: 1 })).rejects.toThrow(/brid-7.*created/s);
    expect(mockGet).toHaveBeenCalledTimes(4);
    // final-review fix wave: the lost-contact error (deliberately exit 1) must forbid a re-run
    mockGet.mockClear();
    await expect(waitForBillRun('brid-7', { intervalMs: 1, retryDelayMs: 1 })).rejects.toThrow('Do NOT re-run `create bill-run`.');
  });
  it('on timeout returns last record and warns', async () => {
    mockGet.mockResolvedValue({ status: 'Pending' });
    const r = await waitForBillRun('x', { intervalMs: 1, timeoutMs: 5 });
    expect(r).toMatchObject({ status: 'Pending' });
    expect(mockWarn).toHaveBeenCalledWith(expect.stringMatching(/Timed out/));
  });
});

describe('listBillRunDocuments', () => {
  it('collects invoices and credit memos; never looks up debit memos (no bill-run link on this tenant, task 13 F2)', async () => {
    mockQuery.mockResolvedValue([{ Id: 'i1', InvoiceNumber: 'INV1' }]);
    mockGet.mockImplementation(async (u: string) => {
      if (u.startsWith('/v1/credit-memos')) return { creditmemos: [{ id: 'c1', memoNumber: 'CM1', sourceId: 'BR-1' }] };
      throw new Error(`unexpected GET ${u}`);
    });
    const r = await listBillRunDocuments('brid', 'BR-1');
    expect(r).toEqual({ invoices: [{ id: 'i1', number: 'INV1' }], creditMemos: [{ id: 'c1', number: 'CM1' }] });
    expect(mockGet).toHaveBeenCalledWith('/v1/credit-memos?sourceId=BR-1&pageSize=40');
    expect(mockGet.mock.calls.some((c) => String(c[0]).startsWith('/v1/debit-memos'))).toBe(false);
    expect(mockQuery.mock.calls.some((c) => /DebitMemo/i.test(String(c[0])))).toBe(false);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

describe('listBillRunDocuments pagination', () => {
  it('returns rows from a two-page credit-memo response', async () => {
    mockQuery.mockResolvedValue([]);
    mockGet.mockImplementation(async (u: string) => {
      if (u.includes('page=2')) return { creditMemos: [{ id: 'c2', memoNumber: 'CM2', sourceId: 'brid' }] };
      if (u.startsWith('/v1/credit-memos')) return { creditMemos: [{ id: 'c1', memoNumber: 'CM1', sourceId: 'BR-1' }], nextPage: 'https://x/v1/credit-memos?page=2' };
      return { debitMemos: [] };
    });
    const r = await listBillRunDocuments('brid', 'BR-1');
    expect(r.creditMemos.map((c) => c.number)).toEqual(['CM1', 'CM2']);
    expect(mockWarn).not.toHaveBeenCalled();
  });
  it('warns when lookup is truncated by the page cap', async () => {
    mockQuery.mockResolvedValue([]);
    let n = 0;
    mockGet.mockImplementation(async (u: string) => {
      if (u.startsWith('/v1/credit-memos')) { n += 1; return { creditMemos: [{ id: `c${n}`, memoNumber: `CM${n}` }], nextPage: `/v1/credit-memos?page=${n + 1}` }; }
      return { debitMemos: [] };
    });
    await listBillRunDocuments('brid', 'BR-1');
    expect(mockWarn).toHaveBeenCalledWith(expect.stringMatching(/truncated.*incomplete/));
  });
});

describe('fix wave D5/D6', () => {
  it('credit memos need a POSITIVE sourceId match (number or id); memos without one get one aggregate warning', async () => {
    mockQuery.mockResolvedValue([]);
    mockGet.mockImplementation(async (u: string) => (u.startsWith('/v1/credit-memos')
      ? { creditMemos: [
        { id: 'c1', memoNumber: 'CM1', sourceId: 'BR-1' },
        { id: 'c2', memoNumber: 'CM2', sourceId: 'brid' },
        { id: 'c3', memoNumber: 'CM-OTHER', sourceId: 'BR-2' },
        { id: 'c4', memoNumber: 'CM-M1' },
        { id: 'c5', memoNumber: 'CM-M2', sourceId: '' },
      ] }
      : { debitMemos: [] }));
    const r = await listBillRunDocuments('brid', 'BR-1');
    expect(r.creditMemos.map((c) => c.number)).toEqual(['CM1', 'CM2']);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith('2 credit memos had no sourceId and were not attributed to this bill run — verify in Zuora');
  });

  it('a non-array list value is a readable error naming the endpoint and key', async () => {
    mockQuery.mockResolvedValue([]);
    mockGet.mockImplementation(async (u: string) => (u.startsWith('/v1/credit-memos') ? { creditMemos: { id: 'x' } } : { debitMemos: [] }));
    await expect(listBillRunDocuments('brid', 'BR-1')).rejects.toThrow(
      "unexpected response shape from /v1/credit-memos: expected an array under 'creditMemos'"
    );
  });
});
