import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const mockGet = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
const mockPut = vi.hoisted(() => vi.fn());
const mockDelete = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPost: mockPost, apiPut: mockPut, apiDelete: mockDelete, apiQuery: mockQuery, setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/dependency-graph.js', () => ({
  resolveAndSync: mockResolve,
  setNoDependency: vi.fn(),
  getLastPulledPath: vi.fn(() => null),
  isNoDependency: vi.fn().mockReturnValue(false),
  setMaxTraversalNodes: vi.fn(),
  setMaxItems: vi.fn(),
  getMaxItems: vi.fn(() => 5000),
  MAX_TRAVERSAL_NODES: 500,
  FETCH_ALL_ITEMS_MAX: 5000,
}));

const mockWrite = vi.hoisted(() => vi.fn());
const mockRead = vi.hoisted(() => vi.fn());
const mockReadByIdOrName = vi.hoisted(() => vi.fn());
const mockRename = vi.hoisted(() => vi.fn());
const mockDeleteFile = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/file-io.js', () => ({ writeResourceFile: mockWrite, readResourceFile: mockRead, readResourceFileByIdOrName: mockReadByIdOrName, renameResourceFile: mockRename, deleteResourceFile: mockDeleteFile, resolveFilePath: vi.fn((r: string, id: string) => `MOCK_OUTPUT/${r}/${id}.json`), getOutputDir: vi.fn(() => 'MOCK_OUTPUT'), }));
vi.mock('../../helpers/production-guard.js', () => ({ confirmProduction: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));

// resolveTargetId is mocked per-test (drives the push upsert branch); matchInvoiceItems is kept
// real (pure) — mirrors invoices.test.ts / products.test.ts.
const mockResolveTargetId = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/upsert.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../helpers/upsert.js')>();
  return { ...actual, resolveTargetId: mockResolveTargetId };
});

import { register } from '../../commands/debit-memos.js';

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('zdf pull debit-memo', () => {
  it('calls resolveAndSync with pull and succeeds when the top-level fetch succeeds', async () => {
    mockResolve.mockResolvedValue(true);
    await makeProgram().parseAsync(['node', 'zdf', 'pull', 'debit-memo', 'DM-001']);
    expect(mockResolve).toHaveBeenCalledWith('debit-memo', 'DM-001', 'pull');
  });

  it('throws and exits non-zero without printing success when the top-level fetch fails', async () => {
    mockResolve.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'pull', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });
});

describe('zdf create debit-memo', () => {
  it('reads local file, posts to invoice-scoped endpoint, renames file to Zuora ID', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1', invoiceId: 'INV-001' });
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--invoice', 'inv-001']);
    expect(mockPost).toHaveBeenCalledWith('/v1/debit-memos/invoice/inv-001', { accountId: 'acct-1', invoiceId: 'INV-001' });
    expect(mockRename).toHaveBeenCalledWith('debit-memo', 'my-dm', 'new-dm-id');
  });

  it('exits with error when Zuora returns success false', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    mockPost.mockResolvedValue({ success: false, reasons: [{ code: 53100320, message: 'Invalid account' }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--invoice', 'inv-001'])
    ).rejects.toThrow('exit');
    expect(mockRename).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('throws and exits non-zero when --invoice is missing', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm'])
    ).rejects.toThrow('exit');
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('the body posted to Zuora never carries a _zdf map (create off a file that was previously pulled)', async () => {
    const body = { accountId: 'acct-1', invoiceId: 'INV-001', _zdf: { sandbox: { id: 'old-id', key: 'OLD-1' } } };
    mockRead.mockReturnValue(body);
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--invoice', 'inv-001']);
    const postedBody = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(postedBody).not.toHaveProperty('_zdf');
  });

  it('records _zdf[<env>] on the written file after create, before renaming', async () => {
    const body = { accountId: 'acct-1', invoiceId: 'INV-001' };
    mockRead.mockReturnValue(body);
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--invoice', 'inv-001']);
    expect(mockWrite).toHaveBeenCalledWith('debit-memo', 'my-dm', expect.objectContaining({
      _zdf: { sandbox: { id: 'new-dm-id', key: null } },
    }));
    expect(mockRename).toHaveBeenCalledWith('debit-memo', 'my-dm', 'new-dm-id');
  });
});

describe('zdf push debit-memo', () => {
  it('target found: PUTs the RESOLVED id, header fields only (debitMemoItems stripped), and calls resolveAndSync', async () => {
    mockResolveTargetId.mockResolvedValue({ id: 'resolved-dm-id', found: true });
    mockRead.mockReturnValue({
      memoNumber: 'DM-001',
      comment: 'hi',
      autoPay: true,
      debitMemoItems: [{ id: 'item-1', amount: 75 }],
    });
    mockPut.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001']);

    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/resolved-dm-id', { comment: 'hi', autoPay: true });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith('debit-memo', 'resolved-dm-id', 'push');
  });

  it('target found: the body PUT to Zuora never carries a _zdf map', async () => {
    mockResolveTargetId.mockResolvedValue({ id: 'DM-001', found: true });
    mockRead.mockReturnValue({
      memoNumber: 'DM-001',
      comment: 'hi',
      _zdf: { sandbox: { id: 'DM-001', key: 'DM-001' } },
    });
    mockPut.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001']);

    const body = mockPut.mock.calls[0][1] as Record<string, unknown>;
    expect(body).not.toHaveProperty('_zdf');
  });

  it('target not found: creates from the source invoice, remapping each item\'s invoiceItemId to the matched target-invoice item', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({
      invoiceId: 'source-inv-id',
      comment: 'Promoted from source',
      reasonCode: 'Adjustment',
      effectiveDate: '2026-08-24',
      debitMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001']);

    expect(mockReadByIdOrName).toHaveBeenCalledWith('invoice', 'source-inv-id');
    expect(mockGet).toHaveBeenCalledWith('/v1/invoices/INV-ACTIVE/items');
    expect(mockPost).toHaveBeenCalledWith('/v1/debit-memos/invoice/INV-ACTIVE', {
      items: [{ invoiceItemId: 'target-item-1', amount: 100, skuName: 'SKU-A' }],
      comment: 'Promoted from source',
      reasonCode: 'Adjustment',
      effectiveDate: '2026-08-24',
    });
    const postedBody = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(postedBody).not.toHaveProperty('_zdf');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith('debit-memo', 'new-dm-id', 'push');
  });

  it('target not found: an explicit --invoice option is used as the source invoice id', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ debitMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001', '--invoice', 'explicit-inv-id']);

    expect(mockReadByIdOrName).toHaveBeenCalledWith('invoice', 'explicit-inv-id');
  });

  it('target not found: throws before any Zuora write when the source invoice cannot be determined', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ debitMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');

    expect(mockReadByIdOrName).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws before any Zuora write when the source invoice file is not mapped into the active env', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ invoiceId: 'source-inv-id', debitMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue({ _zdf: { otherEnv: { id: 'x', key: 'INV-OTHER' } } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws before any Zuora write when the source invoice file does not exist locally', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ invoiceId: 'source-inv-id', debitMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue(undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws and makes no Zuora write when a memo item cannot be matched on the target invoice', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({
      invoiceId: 'source-inv-id',
      debitMemoItems: [{ skuName: 'SKU-A', amount: 100 }],
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'x', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-B', amount: 999 }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');

    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found (create branch): deletes the stale source file when the created memo is assigned a DIFFERENT memoNumber than the source', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    const sourceRecord = {
      memoNumber: 'DM-001',
      invoiceId: 'source-inv-id',
      debitMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    };
    mockRead.mockImplementation((_resource: string, arg: string) => {
      if (arg === 'DM-001') return sourceRecord;
      if (arg === 'new-dm-id') return { memoNumber: 'DM-999' };
      return undefined;
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001']);

    expect(mockDeleteFile).toHaveBeenCalledWith('debit-memo', 'DM-001');
  });

  it('target not found (create branch): does NOT delete the source file when the created memo keeps the same memoNumber', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    const sourceRecord = {
      memoNumber: 'DM-001',
      invoiceId: 'source-inv-id',
      debitMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    };
    mockRead.mockImplementation((_resource: string, arg: string) => {
      if (arg === 'DM-001') return sourceRecord;
      if (arg === 'new-dm-id') return { memoNumber: 'DM-001' };
      return undefined;
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'debit-memo', 'DM-001']);

    expect(mockDeleteFile).not.toHaveBeenCalled();
  });
});

describe('zdf delete debit-memo', () => {
  it('Draft memo: cancels BEFORE deleting, then resolveAndSync', async () => {
    const callOrder: string[] = [];
    mockGet.mockResolvedValue({ success: true, status: 'Draft' });
    mockPut.mockImplementation(async () => { callOrder.push('cancel'); return { success: true }; });
    mockDelete.mockImplementation(async () => { callOrder.push('delete'); return { success: true }; });
    mockResolve.mockImplementation(async () => { callOrder.push('resolve'); });
    await makeProgram().parseAsync(['node', 'zdf', 'delete', 'debit-memo', 'DM-001']);
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/DM-001');
    expect(mockPut).toHaveBeenCalledWith('/v1/debit-memos/DM-001/cancel', {});
    expect(mockDelete).toHaveBeenCalledWith('/v1/debit-memos/DM-001');
    expect(mockResolve).toHaveBeenCalledWith('debit-memo', 'DM-001', 'delete');
    expect(callOrder).toEqual(['cancel', 'delete', 'resolve']);
  });

  it('Canceled memo: deletes directly without cancelling', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Canceled' });
    mockDelete.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);
    await makeProgram().parseAsync(['node', 'zdf', 'delete', 'debit-memo', 'DM-001']);
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).toHaveBeenCalledWith('/v1/debit-memos/DM-001');
  });

  it('Posted memo: rejects up front, never cancels or deletes', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Posted' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'delete', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('unexpected status (e.g. Error / in-progress): rejected, never cancels or deletes', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Generating' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'delete', 'debit-memo', 'DM-001'])
    ).rejects.toThrow('exit');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});

describe('zdf list debit-memos', () => {
  const ACC = 'a'.repeat(32);
  const BR = 'b'.repeat(32);
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  });
  const run = (...args: string[]) => makeProgram().parseAsync(['node', 'zdf', 'list', 'debit-memos', ...args]);

  it('resolves an account number to its id and lists memo lines without writing files', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/A-1') return { basicInfo: { id: ACC } };
      if (url.startsWith('/v1/debit-memos?')) return { debitMemos: [{ number: 'M-1', status: 'Posted', amount: 10, taxAmount: 1, balance: 7 }] };
      throw new Error('unexpected ' + url);
    });
    await run('--account', 'A-1');
    expect(mockGet).toHaveBeenCalledWith(expect.stringContaining('/v1/debit-memos?accountId=' + ACC));
    expect(logs[0]).toContain('balance');
    expect(logs.some((l) => l.includes('M-1') && l.includes('Posted') && l.includes('10') && l.includes('1') && l.includes('7'))).toBe(true);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('uses a 32-hex account directly, maps --date to the right query param, follows nextPage', async () => {
    mockGet
      .mockResolvedValueOnce({ debitMemos: [{ number: 'M-1', status: 'Posted' }], nextPage: 'https://rest.zuora.com/v1/debit-memos?page=2' })
      .mockResolvedValueOnce({ debitMemos: [{ number: 'M-2', status: 'Draft' }] });
    await run('--account', ACC, '--date', '2026-01-31');
    expect(mockGet).toHaveBeenNthCalledWith(1, expect.stringContaining('debitMemoDate=2026-01-31'));
    expect(mockGet).toHaveBeenNthCalledWith(2, '/v1/debit-memos?page=2');
    expect(logs.join('\n')).toContain('M-2');
  });

  it('filters client-side by --status and --source-id (BR number resolved to id)', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-0001') return { id: BR };
      return { debitMemos: [
        { number: 'KEEP', status: 'Posted', sourceId: BR },
        { number: 'WRONGSRC', status: 'Posted', sourceId: 'x' },
        { number: 'WRONGSTATUS', status: 'Draft', sourceId: BR },
      ] };
    });
    await run('--account', ACC, '--source-id', 'BR-0001', '--status', 'Posted');
    const out = logs.join('\n');
    expect(out).toContain('KEEP');
    expect(out).not.toContain('WRONGSRC');
    expect(out).not.toContain('WRONGSTATUS');
  });

  it('rejects a malformed --date before any request', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run('--account', ACC, '--date', '01/31/2026')).rejects.toThrow('exit');
    expect(mockGet).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('requires --account', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run()).rejects.toThrow('exit');
    expect(mockGet).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});

describe('zdf list debit-memos pagination and key casing', () => {
  const ACC = 'a'.repeat(32);
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  });
  const run = (...args: string[]) => makeProgram().parseAsync(['node', 'zdf', 'list', 'debit-memos', '--account', ACC, ...args]);

  it('reads the lowercase list key and the camelCase key', async () => {
    mockGet.mockResolvedValueOnce({ debitmemos: [{ number: 'LOW-1', status: 'Posted' }] });
    await run();
    expect(logs.join('\n')).toContain('LOW-1');
    logs.length = 0;
    mockGet.mockResolvedValueOnce({ debitMemos: [{ number: 'CAMEL-1', status: 'Posted' }] });
    await run();
    expect(logs.join('\n')).toContain('CAMEL-1');
  });

  it('terminates on an empty page that repeats nextPage', async () => {
    mockGet.mockResolvedValue({ debitMemos: [], nextPage: '/v1/debit-memos?page=2' });
    await run();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('terminates a non-empty nextPage cycle with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGet.mockResolvedValue({ debitMemos: [{ number: 'M', status: 'Posted' }], nextPage: '/v1/debit-memos?page=2' });
    await run();
    expect(mockGet.mock.calls.length).toBeLessThanOrEqual(3);
    expect(warn.mock.calls.join(' ')).toContain('nextPage repeated');
    warn.mockRestore();
  });
});
