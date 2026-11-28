import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, writeFileSync as fsWrite, readFileSync as fsRead, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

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

  it('throws and exits non-zero when neither --invoice nor --account is given (message names both)', async () => {
    mockRead.mockReturnValue({ accountId: 'acct-1' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(
      makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm'])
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

  it('filters client-side by --status (case-insensitive)', async () => {
    mockGet.mockResolvedValue({ debitmemos: [
      { number: 'KEEP', status: 'Posted' },
      { number: 'WRONGSTATUS', status: 'Draft' },
    ] });
    await run('--account', ACC, '--status', 'posted');
    const out = logs.join('\n');
    expect(out).toContain('KEEP');
    expect(out).not.toContain('WRONGSTATUS');
  });

  it.each(['BR-0001', BR])('--source-id %s is refused before any request (debit memos have no bill-run link, task 13 F1)', async (sid) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run('--account', ACC, '--source-id', sid)).rejects.toThrow('exit');
    expect(mockGet).not.toHaveBeenCalled();
    exitSpy.mockRestore();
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

// ---------------------------------------------------------------------------------------------
// Task 7 (AC-1 / G1): standalone charge-based create (`--account`) + flag matrix + regression of
// the invoice-scoped path.
// ---------------------------------------------------------------------------------------------

// FINT-17214 bodies, copied verbatim from FinSys/Zuora/zdf-output/fint-17214/create-bodies/.
const TICKET_04 = {
  accountId: '8a3681c984ae21d60184bf7c78b1326f',
  reasonCode: 'One Time Charge',
  comment: 'DM generated to offset CMCG00056656 - system generated on the wrong account due to SUB ownership change',
  autoPost: true,
  charges: [
    { serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 },
  ],
  autoPay: false,
};
const TICKET_PROD_05 = { ...TICKET_04, autoPost: false };
const ACCT_ID = '8a3681c984ae21d60184bf7c78b1326f';

function routeGets(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/v1/debit-memos/new-dm-id': { success: true, id: 'new-dm-id', number: 'DM00000123', status: 'Draft', totalAmount: 87.19, taxAmount: 0.52, autoPay: false },
    '/v1/debit-memos/new-dm-id/items': { success: true, items: [{ id: 'item-1' }] },
    '/v1/debit-memos/new-dm-id/items/item-1/taxation-items': {
      success: true,
      data: [
        { name: 'STATE TAX', jurisdiction: 'MASSACHUSETTS', taxRate: 0.0046, taxAmount: 0.4, taxDate: '2026-11-25' },
        { name: 'CITY TAX', jurisdiction: 'BOSTON', taxRate: 0.0014, taxAmount: 0.12, taxDate: '2026-11-25' },
      ],
    },
    ...overrides,
  };
  mockGet.mockImplementation(async (path: string) => {
    if (!(path in routes)) throw { statusCode: 404, message: `unrouted ${path}` };
    const v = routes[path];
    if (v instanceof Error) throw v;
    return v;
  });
}

describe('zdf create debit-memo — flag matrix (fails before any network call)', () => {
  let errSpy: Spy;
  let exitSpy: Spy;
  beforeEach(() => {
    mockAtLeast.mockReset(); mockAtLeast.mockReturnValue(false);
    mockRead.mockReturnValue({ charges: [{ chargeId: 'c', memoItemAmount: 1 }] });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  });
  afterEach(() => { errSpy.mockRestore(); exitSpy.mockRestore(); });

  async function expectRejected(args: string[], pattern: RegExp) {
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', ...args])).rejects.toThrow('exit');
    expect(errSpy.mock.calls.flat().join(' ')).toMatch(pattern);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  }

  it('both --invoice and --account → error', () => expectRejected(['--invoice', 'inv-1', '--account', 'A1'], /mutually exclusive/));
  it('--auto-pay with --invoice → error', () => expectRejected(['--invoice', 'inv-1', '--auto-pay'], /--auto-pay.*--account/));
  it('--post with --invoice → error', () => expectRejected(['--invoice', 'inv-1', '--post'], /--post.*--account/));

  it('top-level taxItems → rejected, zero apiPost', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, taxItems: [{ taxAmount: 0.52 }] });
    return expectRejected(['--account', ACCT_ID], /Charge-based debit memos are always tax-calculated by the tax engine/);
  });
  it('top-level taxAutoCalculation:false → rejected, zero apiPost', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, taxAutoCalculation: false });
    return expectRejected(['--account', ACCT_ID], /always tax-calculated/);
  });
  it('nested charges[0].taxItems → rejected, zero apiPost', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, charges: [{ ...TICKET_PROD_05.charges[0], taxItems: [] }] });
    return expectRejected(['--account', ACCT_ID], /always tax-calculated.*charges\[0\]/);
  });
  it('nested items[0].taxItems → rejected with the path, zero apiPost', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, items: [{ invoiceItemId: 'ii', amount: 1, taxItems: [] }] });
    return expectRejected(['--account', ACCT_ID], /always tax-calculated.*\(items\[0\]\.taxItems\)/);
  });
  it.each(['items', 'invoiceItems', 'debitMemoItems', 'creditMemoItems'])('item array %s → rejected as invoice-path, zero apiPost', (k) => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, [k]: [{ invoiceItemId: 'ii', amount: 1 }] });
    return expectRejected(['--account', ACCT_ID], new RegExp(`${k} belongs to the invoice-scoped create`));
  });
  it.each(['id', 'number', 'memoNumber', 'status', 'invoiceId', 'totalAmount', 'taxAmount', 'balance', 'createdDate', 'updatedDate'])(
    'read-only key %s → rejected, zero apiPost', (k) => {
      mockRead.mockReturnValue({ ...TICKET_PROD_05, [k]: 'x' });
      return expectRejected(['--account', ACCT_ID], new RegExp(`${k} is a read-only field`));
    });
  it('body autoPay:true without --auto-pay → rejected, zero apiPost', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, autoPay: true });
    return expectRejected(['--account', ACCT_ID], /body sets autoPay:true; pass --auto-pay to confirm/);
  });
  it('account conflict (same field type) → rejected, zero network', () => {
    mockRead.mockReturnValue(TICKET_PROD_05);
    return expectRejected(['--account', 'ffffffffffffffffffffffffffffffff'], /conflicts/);
  });
  it('bad charge amount (string) → rejected, zero network', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, charges: [{ chargeId: 'c', memoItemAmount: '86.67' }] });
    return expectRejected(['--account', ACCT_ID], /charges\[0\].*amount/);
  });
  it('mixed charge shapes → rejected, zero network', () => {
    mockRead.mockReturnValue({ ...TICKET_PROD_05, charges: [{ chargeId: 'c', productRatePlanChargeId: 'c', amount: 1 }] });
    return expectRejected(['--account', ACCT_ID], /charges\[0\]/);
  });
});

describe('zdf create debit-memo --invoice — regression: body posted verbatim', () => {
  it('posts taxItems / autoPost / autoApplyToInvoiceUponPosting untouched to the invoice-scoped endpoint', async () => {
    const body = {
      autoPost: true,
      autoApplyToInvoiceUponPosting: true,
      items: [{ invoiceItemId: 'ii-1', amount: 10, skuName: 'SKU-1', taxItems: [{ invoiceTaxItemId: 't1', amount: 0.5 }] }],
      taxItems: [{ x: 1 }],
    };
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(body)));
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--invoice', 'inv-1']);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith('/v1/debit-memos/invoice/inv-1', body);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('zdf create debit-memo --account (standalone charge-based)', () => {
  let dir: string;
  let infoSpy: Spy;
  let warnSpy: Spy;
  beforeEach(() => {
    mockAtLeast.mockReset(); mockAtLeast.mockReturnValue(false);
    dir = mkdtempSync(join(tmpdir(), 'zdf-dm-'));
    infoSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockPost.mockResolvedValue({ success: true, id: 'new-dm-id', number: 'DM00000123' });
    routeGets();
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); infoSpy.mockRestore(); warnSpy.mockRestore(); });

  function bodyFile(body: unknown): string {
    const p = join(dir, 'dm.json');
    fsWrite(p, JSON.stringify(body, null, 2));
    return p;
  }
  const logged = () => infoSpy.mock.calls.flat().join('\n');
  const warned = () => warnSpy.mock.calls.flat().join('\n');

  it('FINT-17214 PROD-05 body: POST /v1/debit-memos with chargeId/memoItemAmount, autoPay:false, autoPost:false', async () => {
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [path, sent] = mockPost.mock.calls[0];
    expect(path).toBe('/v1/debit-memos');
    expect(sent).toEqual({
      accountId: ACCT_ID,
      reasonCode: 'One Time Charge',
      comment: TICKET_PROD_05.comment,
      autoPost: false,
      autoPay: false,
      charges: [{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 }],
    });
  });

  it('FINT-17214 04 body (autoPost:true) without --post → throws pre-network, file untouched', async () => {
    const f = bodyFile(TICKET_04);
    const before = fsRead(f, 'utf-8');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f])).rejects.toThrow('exit');
    expect(errSpy.mock.calls.flat().join(' ')).toContain('body sets autoPost:true; pass --post to confirm posting immediately (default is Draft so tax can be reviewed first)');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(fsRead(f, 'utf-8')).toBe(before);
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('FINT-17214 04 body with --post: chargeId/memoItemAmount, autoPay:false, autoPost:true sent', async () => {
    const f = bodyFile(TICKET_04);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f, '--post']);
    const sent = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(sent['charges']).toEqual([{ serviceStartDate: '2026-11-30', serviceEndDate: '2026-11-30', chargeId: '8a3684e48a649c0e018a696c084f1e09', memoItemAmount: 86.67 }]);
    expect(sent['autoPay']).toBe(false);
    expect(sent['autoPost']).toBe(true);
    expect(warned()).toMatch(/--post: the debit memo will be created POSTED/);
  });

  it('duplicate guard: a -f file whose _zdf[activeEnv].id is set → throws pre-network naming env + key', async () => {
    const f = bodyFile({ ...TICKET_PROD_05, _zdf: { sandbox: { id: 'old-dm-id', key: 'DM00000099' } } });
    const before = fsRead(f, 'utf-8');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f])).rejects.toThrow('exit');
    const msg = errSpy.mock.calls.flat().join(' ');
    expect(msg).toContain('already created in sandbox as DM00000099');
    expect(msg).toMatch(/Remove the _zdf\.sandbox entry from the file \(or pass a new file\)/);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(fsRead(f, 'utf-8')).toBe(before);
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('duplicate guard: second run of the SAME -f file after a successful create is refused (no second POST)', async () => {
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f])).rejects.toThrow('exit');
    expect(errSpy.mock.calls.flat().join(' ')).toContain('already created in sandbox as DM00000123');
    expect(mockPost).toHaveBeenCalledTimes(1);
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('duplicate guard: an entry for a DIFFERENT env does not block', async () => {
    const f = bodyFile({ ...TICKET_PROD_05, _zdf: { StagingUAT: { id: 'other-env-id', key: 'DM-OTHER' } } });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1]).not.toHaveProperty('_zdf');
  });

  it('a valid body with a __c custom field is accepted and sent', async () => {
    const f = bodyFile({ ...TICKET_PROD_05, Ticket__c: 'FINT-17214' });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect((mockPost.mock.calls[0][1] as Record<string, unknown>)['Ticket__c']).toBe('FINT-17214');
  });

  it('--account ACG… with a body accountId: the flag wins, exactly one account field is sent', async () => {
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', 'ACG00004692', '-f', f]);
    const sent = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(sent['accountNumber']).toBe('ACG00004692');
    expect(sent).not.toHaveProperty('accountId');
  });

  it('330.0: user-facing productRatePlanChargeId+amount are sent as-is', async () => {
    mockAtLeast.mockReturnValue(true);
    const f = bodyFile({ ...TICKET_PROD_05, charges: [{ productRatePlanChargeId: 'prpc', amount: 86.67 }] });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect((mockPost.mock.calls[0][1] as Record<string, unknown>)['charges']).toEqual([{ productRatePlanChargeId: 'prpc', amount: 86.67 }]);
  });

  it('--auto-pay / --post flags set autoPay/autoPost true', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id': { success: true, id: 'new-dm-id', number: 'DM00000123', status: 'Posted', totalAmount: 87.19, taxAmount: 0.52, autoPay: true } });
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f, '--auto-pay', '--post']);
    const sent = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(sent['autoPay']).toBe(true);
    expect(sent['autoPost']).toBe(true);
    expect(warned()).not.toMatch(/mismatch|could not confirm/i);
  });

  it('reads the memo back and prints number, id, status, total, tax total and each tax line + Draft hint', async () => {
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/new-dm-id');
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/new-dm-id/items');
    expect(mockGet).toHaveBeenCalledWith('/v1/debit-memos/new-dm-id/items/item-1/taxation-items');
    const out = logged();
    expect(out).toContain('DM00000123');
    expect(out).toContain('new-dm-id');
    expect(out).toContain('Draft');
    expect(out).toContain('87.19');
    expect(out).toContain('0.52');
    expect(out).toMatch(/STATE TAX.*MASSACHUSETTS/);
    expect(out).toMatch(/CITY TAX.*BOSTON/);
    expect(out).toContain('cgeaa zuora post debit-memo DM00000123');
  });

  it('autoPay overridden by the tenant (read-back true, requested false) → loud warning, still succeeds', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id': { success: true, id: 'new-dm-id', number: 'DM00000123', status: 'Draft', totalAmount: 87.19, taxAmount: 0.52, autoPay: true } });
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(warned()).toMatch(/autoPay/);
    expect(warned()).toMatch(/requested false.*true/);
    expect(logged()).toContain('Debit memo created');
  });

  it('read-back without an autoPay field → "Could not confirm autoPay" warning, still succeeds', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id': { success: true, id: 'new-dm-id', number: 'DM00000123', status: 'Draft', totalAmount: 87.19, taxAmount: 0.52 } });
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(warned()).toMatch(/Could not confirm autoPay/);
    expect(logged()).toContain('Debit memo created');
  });

  it('taxation-items fetch failure (per item) is non-fatal too', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id/items/item-1/taxation-items': { success: false, reasons: [{ code: 50000040, message: 'tax path not found' }] } });
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(warned()).toMatch(/Could not fetch tax lines: [\s\S]*tax path not found/);
    expect(logged()).toMatch(/Tax lines: unavailable/);
    expect(logged()).toContain('Debit memo created');
  });

  it('tax-line fetch failure is non-fatal: warns "Could not fetch tax lines: <reason>" and still succeeds', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id/items': new Error('boom items') });
    const f = bodyFile(TICKET_PROD_05);
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(warned()).toMatch(/Could not fetch tax lines: .*boom items/);
    expect(logged()).toContain('87.19');
    expect(logged()).toContain('Debit memo created');
  });

  it('-f: writes _zdf[<env>] = {id, key: memoNumber} back into that file, preserving other envs; never into the POST', async () => {
    const f = bodyFile({ ...TICKET_PROD_05, _zdf: { prod: { id: 'prod-id', key: 'DM-PROD' } } });
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f]);
    expect(mockPost.mock.calls[0][1]).not.toHaveProperty('_zdf');
    const written = JSON.parse(fsRead(f, 'utf-8'));
    expect(written._zdf).toEqual({ prod: { id: 'prod-id', key: 'DM-PROD' }, sandbox: { id: 'new-dm-id', key: 'DM00000123' } });
    // the file keeps the user's own authored content (not the normalised outbound body)
    expect(written.charges).toEqual(TICKET_PROD_05.charges);
    expect(written.autoPost).toBe(false);
    expect(mockWrite).not.toHaveBeenCalled();
    expect(mockRename).not.toHaveBeenCalled();
  });

  it('without -f: reads the default resource file, records _zdf and renames it to the new id', async () => {
    mockRead.mockReturnValue(JSON.parse(JSON.stringify(TICKET_PROD_05)));
    await makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'my-dm', '--account', ACCT_ID]);
    expect(mockRead).toHaveBeenCalledWith('debit-memo', 'my-dm');
    expect(mockWrite).toHaveBeenCalledWith('debit-memo', 'my-dm', expect.objectContaining({
      _zdf: { sandbox: { id: 'new-dm-id', key: 'DM00000123' } },
    }));
    expect(mockRename).toHaveBeenCalledWith('debit-memo', 'my-dm', 'new-dm-id');
  });

  it('Zuora rejects the create → exit non-zero, no read-back, file untouched', async () => {
    mockPost.mockResolvedValue({ success: false, reasons: [{ code: 53920021, message: 'Invalid parameter(s)' }] });
    const f = bodyFile(TICKET_PROD_05);
    const before = fsRead(f, 'utf-8');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f])).rejects.toThrow('exit');
    expect(errSpy.mock.calls.flat().join(' ')).toContain('Invalid parameter(s)');
    expect(mockGet).not.toHaveBeenCalled();
    expect(fsRead(f, 'utf-8')).toBe(before);
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('read-back failure: exits non-zero saying the memo WAS created, but still records _zdf in the -f file', async () => {
    routeGets({ '/v1/debit-memos/new-dm-id': { success: false, reasons: [{ code: 50000040, message: 'not found' }] } });
    const f = bodyFile(TICKET_PROD_05);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeProgram().parseAsync(['node', 'zdf', 'create', 'debit-memo', 'x', '--account', ACCT_ID, '-f', f])).rejects.toThrow('exit');
    const msg = errSpy.mock.calls.flat().join(' ');
    expect(msg).toMatch(/WAS created/);
    expect(msg).toContain('new-dm-id');
    expect(JSON.parse(fsRead(f, 'utf-8'))._zdf).toEqual({ sandbox: { id: 'new-dm-id', key: 'DM00000123' } });
    exitSpy.mockRestore(); errSpy.mockRestore();
  });
});
