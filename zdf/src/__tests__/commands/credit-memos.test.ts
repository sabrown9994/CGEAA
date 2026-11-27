import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const mockGet = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
const mockPut = vi.hoisted(() => vi.fn());
const mockDelete = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
const mockAtLeast = vi.hoisted(() => vi.fn(() => false));
type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPost: mockPost, apiPut: mockPut, apiDelete: mockDelete, apiQuery: mockQuery, setDebug: vi.fn(), setZuoraVersion: vi.fn(), zuoraVersionAtLeast: mockAtLeast, getZuoraVersion: vi.fn(() => ((mockAtLeast as (n: number) => boolean)(330) ? '330.0' : undefined)), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));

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

import { register } from '../../commands/credit-memos.js';

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('zdf pull credit-memo', () => {
  it('calls resolveAndSync with pull and succeeds when the top-level fetch succeeds', async () => {
    mockResolve.mockResolvedValue(true);
    await makeProgram().parseAsync(['node', 'zdf', 'pull', 'credit-memo', 'CM-001']);
    expect(mockResolve).toHaveBeenCalledWith('credit-memo', 'CM-001', 'pull');
  });

  it('throws and exits non-zero without printing success when the top-level fetch fails', async () => {
    mockResolve.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'pull', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });
});

describe('zdf create credit-memo', () => {
  it('reads local file, posts to invoice-scoped endpoint, renames file to Zuora ID', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1', invoiceId: 'INV-001' });
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--invoice', 'inv-001']);
    expect(mockPost).toHaveBeenCalledWith('/v1/credit-memos/invoice/inv-001', { accountId: 'acct-1', invoiceId: 'INV-001' });
    expect(mockRename).toHaveBeenCalledWith('credit-memo', 'my-cm', 'new-cm-id');
  });

  it('exits with error when Zuora returns success false', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    mockPost.mockResolvedValue({ success: false, reasons: [{ code: 53100320, message: 'Invalid account' }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--invoice', 'inv-001'])
    ).rejects.toThrow('exit');
    expect(mockRename).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('throws and exits non-zero when neither --invoice nor --account is given (message names both)', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm'])
    ).rejects.toThrow('exit');
    const msg = errSpy.mock.calls.flat().join(' ');
    expect(msg).toContain('--invoice');
    expect(msg).toContain('--account');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('the body posted to Zuora never carries a _zdf map (create off a file that was previously pulled)', async () => {
    const body = { accountId: 'acct-1', invoiceId: 'INV-001', _zdf: { sandbox: { id: 'old-id', key: 'OLD-1' } } };
    mockRead.mockReturnValue(body);
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--invoice', 'inv-001']);
    const postedBody = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(postedBody).not.toHaveProperty('_zdf');
  });

  it('records _zdf[<env>] on the written file after create, before renaming', async () => {
    const body = { accountId: 'acct-1', invoiceId: 'INV-001' };
    mockRead.mockReturnValue(body);
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--invoice', 'inv-001']);
    expect(mockWrite).toHaveBeenCalledWith('credit-memo', 'my-cm', expect.objectContaining({
      _zdf: { sandbox: { id: 'new-cm-id', key: null } },
    }));
    expect(mockRename).toHaveBeenCalledWith('credit-memo', 'my-cm', 'new-cm-id');
  });
});

describe('zdf push credit-memo', () => {
  it('target found: PUTs the RESOLVED id, header fields only (creditMemoItems stripped), and calls resolveAndSync', async () => {
    mockResolveTargetId.mockResolvedValue({ id: 'resolved-cm-id', found: true });
    mockRead.mockReturnValue({
      memoNumber: 'CM-001',
      comment: 'hi',
      reasonCode: 'Adjustment',
      creditMemoItems: [{ id: 'item-1', amount: 50 }],
    });
    mockPut.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001']);

    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/resolved-cm-id', { comment: 'hi', reasonCode: 'Adjustment' });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith('credit-memo', 'resolved-cm-id', 'push');
  });

  it('target found: the body PUT to Zuora never carries a _zdf map', async () => {
    mockResolveTargetId.mockResolvedValue({ id: 'CM-001', found: true });
    mockRead.mockReturnValue({
      memoNumber: 'CM-001',
      comment: 'hi',
      _zdf: { sandbox: { id: 'CM-001', key: 'CM-001' } },
    });
    mockPut.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001']);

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
      creditMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001']);

    expect(mockReadByIdOrName).toHaveBeenCalledWith('invoice', 'source-inv-id');
    expect(mockGet).toHaveBeenCalledWith('/v1/invoices/INV-ACTIVE/items');
    expect(mockPost).toHaveBeenCalledWith('/v1/credit-memos/invoice/INV-ACTIVE', {
      items: [{ invoiceItemId: 'target-item-1', amount: 100, skuName: 'SKU-A' }],
      comment: 'Promoted from source',
      reasonCode: 'Adjustment',
      effectiveDate: '2026-08-24',
    });
    const postedBody = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(postedBody).not.toHaveProperty('_zdf');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith('credit-memo', 'new-cm-id', 'push');
  });

  it('target not found: an explicit --invoice option is used as the source invoice id', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ creditMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001', '--invoice', 'explicit-inv-id']);

    expect(mockReadByIdOrName).toHaveBeenCalledWith('invoice', 'explicit-inv-id');
  });

  it('target not found: throws before any Zuora write when the source invoice cannot be determined', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ creditMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');

    expect(mockReadByIdOrName).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws before any Zuora write when the source invoice file is not mapped into the active env', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ invoiceId: 'source-inv-id', creditMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue({ _zdf: { otherEnv: { id: 'x', key: 'INV-OTHER' } } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws before any Zuora write when the source invoice file does not exist locally', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({ invoiceId: 'source-inv-id', creditMemoItems: [{ skuName: 'SKU-A', amount: 100 }] });
    mockReadByIdOrName.mockReturnValue(undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found: throws and makes no Zuora write when a memo item cannot be matched on the target invoice', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    mockRead.mockReturnValue({
      invoiceId: 'source-inv-id',
      creditMemoItems: [{ skuName: 'SKU-A', amount: 100 }],
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'x', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-B', amount: 999 }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');

    expect(mockPost).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('target not found (create branch): deletes the stale source file when the created memo is assigned a DIFFERENT memoNumber than the source', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    const sourceRecord = {
      memoNumber: 'CM-001',
      invoiceId: 'source-inv-id',
      creditMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    };
    mockRead.mockImplementation((_resource: string, arg: string) => {
      if (arg === 'CM-001') return sourceRecord;
      if (arg === 'new-cm-id') return { memoNumber: 'CM-999' };
      return undefined;
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001']);

    expect(mockDeleteFile).toHaveBeenCalledWith('credit-memo', 'CM-001');
  });

  it('target not found (create branch): does NOT delete the source file when the created memo keeps the same memoNumber', async () => {
    mockResolveTargetId.mockResolvedValue({ id: null, found: false });
    const sourceRecord = {
      memoNumber: 'CM-001',
      invoiceId: 'source-inv-id',
      creditMemoItems: [{ invoiceItemId: 'source-item-1', skuName: 'SKU-A', amount: 100 }],
    };
    mockRead.mockImplementation((_resource: string, arg: string) => {
      if (arg === 'CM-001') return sourceRecord;
      if (arg === 'new-cm-id') return { memoNumber: 'CM-001' };
      return undefined;
    });
    mockReadByIdOrName.mockReturnValue({ _zdf: { sandbox: { id: 'target-inv-internal-id', key: 'INV-ACTIVE' } } });
    mockGet.mockResolvedValue({ invoiceItems: [{ id: 'target-item-1', skuName: 'SKU-A', amount: 100 }] });
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    mockResolve.mockResolvedValue(undefined);

    await makeProgram().parseAsync(['node', 'zdf', 'push', 'credit-memo', 'CM-001']);

    expect(mockDeleteFile).not.toHaveBeenCalled();
  });
});

describe('zdf delete credit-memo', () => {
  it('Draft memo: cancels BEFORE deleting, then resolveAndSync', async () => {
    const callOrder: string[] = [];
    mockGet.mockResolvedValue({ success: true, status: 'Draft' });
    mockPut.mockImplementation(async () => { callOrder.push('cancel'); return { success: true }; });
    mockDelete.mockImplementation(async () => { callOrder.push('delete'); return { success: true }; });
    mockResolve.mockImplementation(async () => { callOrder.push('resolve'); });
    await makeProgram().parseAsync(['node', 'zdf', 'delete', 'credit-memo', 'CM-001']);
    expect(mockGet).toHaveBeenCalledWith('/v1/credit-memos/CM-001');
    expect(mockPut).toHaveBeenCalledWith('/v1/credit-memos/CM-001/cancel', {});
    expect(mockDelete).toHaveBeenCalledWith('/v1/credit-memos/CM-001');
    expect(mockResolve).toHaveBeenCalledWith('credit-memo', 'CM-001', 'delete');
    // Order is the contract: cancel must precede delete.
    expect(callOrder).toEqual(['cancel', 'delete', 'resolve']);
  });

  it('Canceled memo: deletes directly without cancelling', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Canceled' });
    mockDelete.mockResolvedValue({ success: true });
    mockResolve.mockResolvedValue(undefined);
    await makeProgram().parseAsync(['node', 'zdf', 'delete', 'credit-memo', 'CM-001']);
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).toHaveBeenCalledWith('/v1/credit-memos/CM-001');
  });

  it('Posted memo: rejects up front, never cancels or deletes', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Posted' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'delete', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('unexpected status (e.g. Error / in-progress): rejected, never cancels or deletes', async () => {
    mockGet.mockResolvedValue({ success: true, status: 'Error' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'delete', 'credit-memo', 'CM-001'])
    ).rejects.toThrow('exit');
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});

describe('zdf list credit-memos', () => {
  const ACC = 'a'.repeat(32);
  const BR = 'b'.repeat(32);
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  });
  const run = (...args: string[]) => makeProgram().parseAsync(['node', 'zdf', 'list', 'credit-memos', ...args]);

  it('resolves an account number to its id and lists memo lines without writing files', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/A-1') return { basicInfo: { id: ACC } };
      if (url.startsWith('/v1/credit-memos?')) return { creditMemos: [{ number: 'M-1', status: 'Posted', amount: 10, taxAmount: 1, unappliedAmount: 7 }] };
      throw new Error('unexpected ' + url);
    });
    await run('--account', 'A-1');
    expect(mockGet).toHaveBeenCalledWith(expect.stringContaining('/v1/credit-memos?accountId=' + ACC));
    expect(logs[0]).toContain('unapplied');
    expect(logs.some((l) => l.includes('M-1') && l.includes('Posted') && l.includes('10') && l.includes('1') && l.includes('7'))).toBe(true);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('uses a 32-hex account directly, maps --date to the right query param, follows nextPage', async () => {
    mockGet
      .mockResolvedValueOnce({ creditMemos: [{ number: 'M-1', status: 'Posted' }], nextPage: 'https://rest.zuora.com/v1/credit-memos?page=2' })
      .mockResolvedValueOnce({ creditMemos: [{ number: 'M-2', status: 'Draft' }] });
    await run('--account', ACC, '--date', '2026-01-31');
    expect(mockGet).toHaveBeenNthCalledWith(1, expect.stringContaining('creditMemoDate=2026-01-31'));
    expect(mockGet).toHaveBeenNthCalledWith(2, '/v1/credit-memos?page=2');
    expect(logs.join('\n')).toContain('M-2');
  });

  it('filters by --status (case-insensitive) and --source-id: a BR number is matched as-is (no bill-run GET)', async () => {
    // Live intQA (task 13 F1): memos store the bill-run NUMBER in sourceId; GET /v1/bill-runs/{number} fails.
    mockGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/v1/bill-runs/')) throw new Error(`must not GET ${url}`);
      return { creditmemos: [
        { number: 'KEEP', status: 'Posted', sourceId: 'BR-0001' },
        { number: 'WRONGSRC', status: 'Posted', sourceId: BR },
        { number: 'WRONGSTATUS', status: 'Draft', sourceId: 'BR-0001' },
      ] };
    });
    await run('--account', ACC, '--source-id', 'BR-0001', '--status', 'POSTED');
    const out = logs.join('\n');
    expect(out).toContain('KEEP');
    expect(out).not.toContain('WRONGSRC');
    expect(out).not.toContain('WRONGSTATUS');
    expect(mockGet).toHaveBeenCalledWith(expect.stringContaining('sourceId=BR-0001'));
  });

  it('a 32-hex --source-id is resolved to its billRunNumber, which is what is matched', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === `/v1/bill-runs/${BR}`) return { success: true, id: BR, billRunNumber: 'BR-0001' };
      return { creditmemos: [
        { number: 'KEEP', status: 'Posted', sourceId: 'BR-0001' },
        { number: 'BYID', status: 'Posted', sourceId: BR },
      ] };
    });
    await run('--account', ACC, '--source-id', BR);
    const out = logs.join('\n');
    expect(out).toContain('KEEP');
    expect(out).not.toContain('BYID');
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

describe('zdf list credit-memos pagination and key casing', () => {
  const ACC = 'a'.repeat(32);
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  });
  const run = (...args: string[]) => makeProgram().parseAsync(['node', 'zdf', 'list', 'credit-memos', '--account', ACC, ...args]);

  it('reads the lowercase list key and the camelCase key', async () => {
    mockGet.mockResolvedValueOnce({ creditmemos: [{ number: 'LOW-1', status: 'Posted' }] });
    await run();
    expect(logs.join('\n')).toContain('LOW-1');
    logs.length = 0;
    mockGet.mockResolvedValueOnce({ creditMemos: [{ number: 'CAMEL-1', status: 'Posted' }] });
    await run();
    expect(logs.join('\n')).toContain('CAMEL-1');
  });

  it('terminates on an empty page that repeats nextPage', async () => {
    mockGet.mockResolvedValue({ creditMemos: [], nextPage: '/v1/credit-memos?page=2' });
    await run();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('terminates a non-empty nextPage cycle with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockGet.mockResolvedValue({ creditMemos: [{ number: 'M', status: 'Posted' }], nextPage: '/v1/credit-memos?page=2' });
    await run();
    expect(mockGet.mock.calls.length).toBeLessThanOrEqual(3);
    expect(warn.mock.calls.join(' ')).toContain('nextPage repeated');
    warn.mockRestore();
  });

  it('a non-array list value is a readable error naming the endpoint, not "page is not iterable" (fix wave D5)', async () => {
    mockGet.mockResolvedValue({ creditMemos: { number: 'M' } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run()).rejects.toThrow('exit');
    const err = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    exitSpy.mockRestore(); errSpy.mockRestore();
    expect(err).toContain("unexpected response shape from /v1/credit-memos: expected an array under 'creditMemos'");
    expect(err).not.toMatch(/is not iterable/);
  });
});

// ---------------------------------------------------------------------------------------------
// Task 7 (AC-1.8 / G1): standalone charge-based credit memo create (`--account`).
// ---------------------------------------------------------------------------------------------
const CM_BODY = {
  accountId: '8a3681c984ae21d60184bf7c78b1326f',
  reasonCode: 'Correcting invoice error',
  comment: 'CM offset',
  charges: [{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 }],
};
const CM_ACCT = '8a3681c984ae21d60184bf7c78b1326f';

function routeCmGets(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/v1/credit-memos/new-cm-id': { success: true, id: 'new-cm-id', number: 'CM00000077', status: 'Draft', totalAmount: 87.19, taxAmount: 0.52 },
    '/v1/credit-memos/new-cm-id/items': { success: true, items: [{ id: 'ci-1' }] },
    '/v1/credit-memos/new-cm-id/items/ci-1/taxation-items': { success: true, data: [{ name: 'STATE TAX', jurisdiction: 'MASSACHUSETTS', taxRate: 0.0046, taxAmount: 0.4, taxDate: '2026-11-25' }] },
    ...overrides,
  };
  mockGet.mockImplementation(async (path: string) => {
    if (!(path in routes)) throw { statusCode: 404, message: `unrouted ${path}` };
    const v = routes[path];
    if (v instanceof Error) throw v;
    return v;
  });
}

describe('zdf create credit-memo — flag matrix (fails before any network call)', () => {
  let errSpy: Spy;
  let exitSpy: Spy;
  beforeEach(() => {
    mockAtLeast.mockReset(); mockAtLeast.mockReturnValue(false);
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(CM_BODY)));
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  });
  afterEach(() => { errSpy.mockRestore(); exitSpy.mockRestore(); });

  async function expectRejected(args: string[], pattern: RegExp) {
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', ...args])).rejects.toThrow('exit');
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(pattern);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  }

  it('--auto-pay is rejected for credit memos (with --account)', () => expectRejected(['--account', CM_ACCT, '--auto-pay'], /--auto-pay.*debit memos only/));
  it('--auto-pay is rejected for credit memos (with --invoice)', () => expectRejected(['--invoice', 'inv-1', '--auto-pay'], /--auto-pay/));
  it('both --invoice and --account → error', () => expectRejected(['--invoice', 'inv-1', '--account', CM_ACCT], /mutually exclusive/));
  it('--post with --invoice → error', () => expectRejected(['--invoice', 'inv-1', '--post'], /--post.*--account/));
  it('taxItems → rejected with the credit-memo message', () => {
    mockRead.mockReturnValue({ ...CM_BODY, taxItems: [] });
    return expectRejected(['--account', CM_ACCT], /Charge-based credit memos are always tax-calculated by the tax engine/);
  });
  it('nested items[0].taxItems → rejected with the path', () => {
    mockRead.mockReturnValue({ ...CM_BODY, items: [{ taxItems: [] }] });
    return expectRejected(['--account', CM_ACCT], /always tax-calculated.*\(items\[0\]\.taxItems\)/);
  });
  it('creditMemoItems / read-only status → rejected', async () => {
    mockRead.mockReturnValue({ ...CM_BODY, creditMemoItems: [] });
    await expectRejected(['--account', CM_ACCT], /creditMemoItems belongs to the invoice-scoped create/);
    mockRead.mockReturnValue({ ...CM_BODY, status: 'Draft' });
    await expectRejected(['--account', CM_ACCT], /status is a read-only field/);
  });
  it('body autoPost:true without --post → rejected', () => {
    mockRead.mockReturnValue({ ...CM_BODY, autoPost: true });
    return expectRejected(['--account', CM_ACCT], /body sets autoPost:true; pass --post/);
  });
  it('duplicate guard: default file already mapped in the active env → rejected', () => {
    mockRead.mockReturnValue({ ...CM_BODY, _zdf: { sandbox: { id: 'old-cm', key: 'CM00000001' } } });
    return expectRejected(['--account', CM_ACCT], /already created in sandbox as CM00000001/);
  });
  it('nested charges[0].taxAutoCalculation:false → rejected', () => {
    mockRead.mockReturnValue({ ...CM_BODY, charges: [{ ...CM_BODY.charges[0], taxAutoCalculation: false }] });
    return expectRejected(['--account', CM_ACCT], /always tax-calculated.*charges\[0\]/);
  });
});

describe('zdf create credit-memo --invoice — regression: body posted verbatim', () => {
  it('posts taxItems / autoPost / autoApplyToInvoiceUponPosting untouched to the invoice-scoped endpoint', async () => {
    const body = {
      autoPost: true,
      autoApplyToInvoiceUponPosting: true,
      items: [{ invoiceItemId: 'ii-1', amount: 10, skuName: 'SKU-1', taxItems: [{ invoiceTaxItemId: 't1', amount: 0.5 }] }],
    };
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(body)));
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--invoice', 'inv-1']);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith('/v1/credit-memos/invoice/inv-1', body);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('zdf create credit-memo --account (standalone charge-based)', () => {
  let logSpy: Spy;
  let warnSpy: Spy;
  beforeEach(() => {
    mockAtLeast.mockReset(); mockAtLeast.mockReturnValue(false);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockPost.mockResolvedValue({ success: true, id: 'new-cm-id' });
    routeCmGets();
  });
  afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); });

  it('POSTs /v1/credit-memos with normalised charges, autoPost:false and NO autoPay; prints summary + Draft hint; records _zdf', async () => {
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(CM_BODY)));
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--account', CM_ACCT]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [path, sent] = mockPost.mock.calls[0];
    expect(path).toBe('/v1/credit-memos');
    expect(sent).toEqual({ ...CM_BODY, autoPost: false });
    expect(sent).not.toHaveProperty('autoPay');
    expect(mockGet).toHaveBeenCalledWith('/v1/credit-memos/new-cm-id');
    expect(mockGet).toHaveBeenCalledWith('/v1/credit-memos/new-cm-id/items/ci-1/taxation-items');
    const out = logSpy.mock.calls.flat().join('\n');
    expect(out).toContain('CM00000077');
    expect(out).toContain('87.19');
    expect(out).toMatch(/STATE TAX.*MASSACHUSETTS/);
    expect(out).toContain('cgeaa zuora post credit-memo CM00000077');
    expect(mockWrite).toHaveBeenCalledWith('credit-memo', 'my-cm', expect.objectContaining({
      _zdf: { sandbox: { id: 'new-cm-id', key: 'CM00000077' } },
    }));
    expect(mockRename).toHaveBeenCalledWith('credit-memo', 'my-cm', 'new-cm-id');
    // no autoPay verification on credit memos
    expect(warnSpy.mock.calls.flat().join('\n')).not.toMatch(/autoPay/);
  });

  it('--post sets autoPost true; 330.0 emits productRatePlanChargeId+amount', async () => {
    mockAtLeast.mockReturnValue(true);
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(CM_BODY)));
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'credit-memo', 'my-cm', '--account', CM_ACCT, '--post']);
    const sent = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(sent['autoPost']).toBe(true);
    expect(sent['charges']).toEqual([{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', productRatePlanChargeId: '8a3684e48a649c0e018a696c084f1e09', amount: 86.67 }]);
  });
});
