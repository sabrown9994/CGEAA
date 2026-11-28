import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
const mockWrite = vi.hoisted(() => vi.fn());
const mockDeleteFile = vi.hoisted(() => vi.fn(() => ({ deleted: null, kept: [] as Array<{ path: string; linkedTo: string[] }> })));
const mockReadFile = vi.hoisted(() => vi.fn((): unknown => { throw new Error('No file found.'); }));
const mockReadFileIfExists = vi.hoisted(() => vi.fn((): unknown => undefined));
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiQuery: mockQuery, setDebug: vi.fn() }));
vi.mock('../../helpers/file-io.js', () => ({ writeResourceFile: mockWrite, deleteResourceFileForActiveEnv: mockDeleteFile, readResourceFile: mockReadFile, readResourceFileIfExists: mockReadFileIfExists, resolveFilePath: (r: string, n: string) => `out/${r}/${n}.json` }));
vi.mock('../../helpers/output.js', () => ({ output: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: () => ({ isProduction: false, name: 'sandbox' }) }));

import {
  resolveAndSync,
  getDependencyFailures,
  MAX_TRAVERSAL_NODES,
  FETCH_ALL_ITEMS_MAX,
  setMaxTraversalNodes,
  setMaxItems,
  setForceOverwrite,
} from '../../helpers/dependency-graph.js';
import { output } from '../../helpers/output.js';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => {
  setForceOverwrite(false);
  setMaxTraversalNodes(MAX_TRAVERSAL_NODES);
  setMaxItems(FETCH_ALL_ITEMS_MAX);
});

describe('resolveAndSync visited-set loop prevention', () => {
  it('skips a resource+id pair already in the visited set', async () => {
    const visited = new Set(['account:ACC-001']);
    await resolveAndSync('account', 'ACC-001', 'pull', visited);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('resolveAndSync contact pull — no dependencies', () => {
  it('adds contact to visited set and fetches nothing else', async () => {
    mockGet.mockResolvedValue({ id: 'CON-001', accountId: 'ACC-001', success: true });
    const visited = new Set<string>();
    await resolveAndSync('contact', 'CON-001', 'pull', visited);
    expect(mockGet).toHaveBeenCalledWith('/v1/contacts/CON-001');
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(visited.has('contact:CON-001')).toBe(true);
  });
});

describe('resolveAndSync contact push — re-fetches parent account', () => {
  it('fetches contact then re-fetches parent account', async () => {
    mockGet
      .mockResolvedValueOnce({ id: 'CON-001', accountId: 'ACC-001', success: true }) // contact
      .mockResolvedValueOnce({ id: 'ACC-001', name: 'Acme', success: true });          // account
    mockQuery.mockResolvedValue([]);
    await resolveAndSync('contact', 'CON-001', 'push', new Set());
    expect(mockGet).toHaveBeenNthCalledWith(1, '/v1/contacts/CON-001');
    expect(mockGet).toHaveBeenNthCalledWith(2, '/v1/accounts/ACC-001');
  });
});

describe('resolveAndSync subscription pull — embeds ratePlans inline', () => {
  it('writes subscription with ratePlans from Zuora response', async () => {
    mockGet.mockResolvedValueOnce({
      id: 'SUB-001',
      accountId: 'ACC-001',
      ratePlans: [{ id: 'rp-1', ratePlanCharges: [{ id: 'rpc-1', name: 'Monthly Fee' }] }],
      success: true,
    });
    await resolveAndSync('subscription', 'SUB-001', 'pull', new Set(['account:ACC-001']));
    expect(mockWrite).toHaveBeenCalledWith('subscription', 'SUB-001', expect.objectContaining({
      ratePlans: [expect.objectContaining({ id: 'rp-1' })],
    }));
  });
});

describe('resolveAndSync credit-memo pull — embeds items from the "items" response key', () => {
  it('captures non-zero items and stores them under creditMemoItems', async () => {
    mockGet
      .mockResolvedValueOnce({ id: 'CM-001', accountId: 'ACC-001', success: true }) // credit-memo header
      .mockResolvedValueOnce({ items: [{ id: 'cmi-1', amount: 10 }, { id: 'cmi-2', amount: 5 }] }); // /items page
    await resolveAndSync('credit-memo', 'CM-001', 'pull', new Set(['account:ACC-001']));
    expect(mockGet).toHaveBeenNthCalledWith(2, '/v1/credit-memos/CM-001/items');
    expect(mockWrite).toHaveBeenCalledWith('credit-memo', 'CM-001', expect.objectContaining({
      creditMemoItems: [
        expect.objectContaining({ id: 'cmi-1', amount: 10 }),
        expect.objectContaining({ id: 'cmi-2', amount: 5 }),
      ],
    }));
    const written = mockWrite.mock.calls[0][2];
    expect(written.creditMemoItems).toHaveLength(2);
  });
});

describe('resolveAndSync debit-memo pull — embeds items from the "items" response key', () => {
  it('captures non-zero items and stores them under debitMemoItems', async () => {
    mockGet
      .mockResolvedValueOnce({ id: 'DM-001', accountId: 'ACC-001', success: true }) // debit-memo header
      .mockResolvedValueOnce({ items: [{ id: 'dmi-1', amount: 20 }] }); // /items page
    await resolveAndSync('debit-memo', 'DM-001', 'pull', new Set(['account:ACC-001']));
    expect(mockGet).toHaveBeenNthCalledWith(2, '/v1/debit-memos/DM-001/items');
    expect(mockWrite).toHaveBeenCalledWith('debit-memo', 'DM-001', expect.objectContaining({
      debitMemoItems: [expect.objectContaining({ id: 'dmi-1', amount: 20 })],
    }));
    const written = mockWrite.mock.calls[0][2];
    expect(written.debitMemoItems).toHaveLength(1);
  });
});

describe('resolveAndSync traversal ceiling', () => {
  it('stops traversing and warns once when a runaway pull would exceed MAX_TRAVERSAL_NODES', async () => {
    // Simulate an account with far more contacts than the ceiling allows, so the
    // account -> contact fan-out alone would blow past MAX_TRAVERSAL_NODES.
    const contactCount = MAX_TRAVERSAL_NODES + 50;
    const contactIds = Array.from({ length: contactCount }, (_, i) => ({ Id: `CON-${i}` }));

    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-001') return { id: 'ACC-001', name: 'Acme', success: true };
      if (url.startsWith('/v1/contacts/')) {
        const id = url.replace('/v1/contacts/', '');
        return { id, accountId: 'ACC-001', success: true };
      }
      // orders / subscriptions / invoices / credit-memos / debit-memos paginated lookups
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Contact')) return contactIds;
      return []; // BillRun lookup
    });

    const visited = new Set<string>();
    await resolveAndSync('account', 'ACC-001', 'pull', visited);

    // Traversal stopped at the ceiling: visited never grows past MAX_TRAVERSAL_NODES,
    // and we did not fetch every contact (proves pagination/traversal actually halted).
    expect(visited.size).toBeLessThanOrEqual(MAX_TRAVERSAL_NODES);
    const contactFetchCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/contacts/'));
    expect(contactFetchCalls.length).toBeLessThan(contactCount);

    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/ceiling|--no-dependency/);
  });

  it('does not warn or cap traversal for a small account well under the ceiling', async () => {
    mockGet
      .mockResolvedValueOnce({ id: 'ACC-SMALL', name: 'Acme', success: true }) // account
      .mockResolvedValue({}); // orders/subs/invoices/creditmemos/debitmemos pages
    mockQuery.mockResolvedValue([]); // no contacts, no bill runs

    await resolveAndSync('account', 'ACC-SMALL', 'pull', new Set());

    expect(output.warn).not.toHaveBeenCalled();
  });

  it('setMaxTraversalNodes overrides the ceiling so traversal stops at the overridden value', async () => {
    setMaxTraversalNodes(3);
    const contactIds = Array.from({ length: 20 }, (_, i) => ({ Id: `CON-${i}` }));
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-001') return { id: 'ACC-001', name: 'Acme', success: true };
      if (url.startsWith('/v1/contacts/')) {
        const id = url.replace('/v1/contacts/', '');
        return { id, accountId: 'ACC-001', success: true };
      }
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Contact')) return contactIds;
      return [];
    });

    const visited = new Set<string>();
    await resolveAndSync('account', 'ACC-001', 'pull', visited);

    expect(visited.size).toBeLessThanOrEqual(3);
    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/3-node ceiling/);
  });

  it('setMaxTraversalNodes(Infinity) (the --no-caps behavior) does not stop traversal at the default ceiling', async () => {
    setMaxTraversalNodes(Infinity);
    const contactCount = MAX_TRAVERSAL_NODES + 50;
    const contactIds = Array.from({ length: contactCount }, (_, i) => ({ Id: `CON-${i}` }));
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-001') return { id: 'ACC-001', name: 'Acme', success: true };
      if (url.startsWith('/v1/contacts/')) {
        const id = url.replace('/v1/contacts/', '');
        return { id, accountId: 'ACC-001', success: true };
      }
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Contact')) return contactIds;
      return [];
    });

    const visited = new Set<string>();
    await resolveAndSync('account', 'ACC-001', 'pull', visited);

    expect(visited.size).toBeGreaterThan(MAX_TRAVERSAL_NODES);
    const contactFetchCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/contacts/'));
    expect(contactFetchCalls.length).toBe(contactCount);
    expect(output.warn).not.toHaveBeenCalled();
  });
});

describe('fetchAllItems pagination cap', () => {
  it('stops following nextPage once the FETCH_ALL_ITEMS_MAX item cap is reached, warns once, and does not throw', async () => {
    // A single page already at the cap, but the server still claims there's a nextPage
    // (mirrors the real bug: /v1/orders ignoring its accountId filter and returning the
    // whole tenant's orders across endless pages).
    const bigPage = {
      invoiceItems: Array.from({ length: FETCH_ALL_ITEMS_MAX }, (_, i) => ({ id: `ii-${i}` })),
      nextPage: '/v1/invoices/INV-001/items?page=2',
    };
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/invoices/INV-001') return { id: 'INV-001', accountId: 'ACC-001', success: true };
      if (url.startsWith('/v1/invoices/INV-001/items')) return bigPage;
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('invoice', 'INV-001', 'pull', new Set(['account:ACC-001']));

    // Only one items page was fetched despite nextPage being present — the cap stopped pagination.
    const itemsCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/invoices/INV-001/items'));
    expect(itemsCalls.length).toBe(1);

    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/truncated|cap|--no-dependency/);

    const written = mockWrite.mock.calls.find(([resource]) => resource === 'invoice')?.[2] as Record<string, unknown>;
    expect((written['invoiceItems'] as unknown[]).length).toBe(FETCH_ALL_ITEMS_MAX);
  });

  it('does not warn or truncate for a normal small sub-item list', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/invoices/INV-002') return { id: 'INV-002', accountId: 'ACC-001', success: true };
      if (url.startsWith('/v1/invoices/INV-002/items')) return { invoiceItems: [{ id: 'ii-1' }, { id: 'ii-2' }] };
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('invoice', 'INV-002', 'pull', new Set(['account:ACC-001']));

    expect(output.warn).not.toHaveBeenCalled();
    const written = mockWrite.mock.calls.find(([resource]) => resource === 'invoice')?.[2] as Record<string, unknown>;
    expect((written['invoiceItems'] as unknown[]).length).toBe(2);
  });

  it('setMaxItems overrides the cap so pagination stops at the overridden value', async () => {
    setMaxItems(2);
    const page = {
      invoiceItems: [{ id: 'ii-1' }, { id: 'ii-2' }],
      nextPage: '/v1/invoices/INV-003/items?page=2',
    };
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/invoices/INV-003') return { id: 'INV-003', accountId: 'ACC-001', success: true };
      if (url.startsWith('/v1/invoices/INV-003/items')) return page;
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('invoice', 'INV-003', 'pull', new Set(['account:ACC-001']));

    const itemsCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/invoices/INV-003/items'));
    expect(itemsCalls.length).toBe(1);
    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/2-item cap/);
  });

  it('setMaxItems(Infinity) (the --no-caps behavior) keeps paginating past the default item cap', async () => {
    setMaxItems(Infinity);
    let calls = 0;
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/invoices/INV-004') return { id: 'INV-004', accountId: 'ACC-001', success: true };
      if (url.startsWith('/v1/invoices/INV-004/items')) {
        calls += 1;
        const done = calls >= 6; // 6 pages * 1000 = 6000 items, past the 5000 default cap
        return {
          invoiceItems: Array.from({ length: 1000 }, (_, i) => ({ id: `ii-${calls}-${i}` })),
          nextPage: done ? undefined : `/v1/invoices/INV-004/items?page=${calls + 1}`,
        };
      }
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('invoice', 'INV-004', 'pull', new Set(['account:ACC-001']));

    expect(output.warn).not.toHaveBeenCalled();
    const written = mockWrite.mock.calls.find(([resource]) => resource === 'invoice')?.[2] as Record<string, unknown>;
    expect((written['invoiceItems'] as unknown[]).length).toBe(6000);
    expect((written['invoiceItems'] as unknown[]).length).toBeGreaterThan(FETCH_ALL_ITEMS_MAX);
  });
});

describe('rulesAccount order traversal uses the account NUMBER via subscriptionOwner', () => {
  it('resolves orders against /v1/orders/subscriptionOwner/{accountNumber}, not the internal id', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-INTERNAL-1') {
        return { id: 'ACC-INTERNAL-1', basicInfo: { id: 'ACC-INTERNAL-1', accountNumber: 'ACG00018042' }, success: true };
      }
      if (url === '/v1/orders/subscriptionOwner/ACG00018042') {
        return { orders: [{ orderNumber: 'O-001' }], success: true };
      }
      if (url === '/v1/orders/O-001') {
        return { id: 'O-001', orderNumber: 'O-001', success: true };
      }
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('account', 'ACC-INTERNAL-1', 'pull', new Set());

    // The internal id must never be used against the orders endpoint.
    const orderUrlCalls = mockGet.mock.calls.map(([url]) => url as string).filter((u) => u.includes('/v1/orders'));
    expect(orderUrlCalls).toContain('/v1/orders/subscriptionOwner/ACG00018042');
    expect(orderUrlCalls.every((u) => !u.includes('accountId=ACC-INTERNAL-1'))).toBe(true);
    expect(mockGet).toHaveBeenCalledWith('/v1/orders/O-001');
  });

  it('falls back to a top-level accountNumber field when basicInfo is absent', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-INTERNAL-2') {
        return { id: 'ACC-INTERNAL-2', accountNumber: 'ADM-00033408', success: true };
      }
      if (url === '/v1/orders/subscriptionOwner/ADM-00033408') {
        return { orders: [], success: true };
      }
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('account', 'ACC-INTERNAL-2', 'pull', new Set());

    expect(mockGet).toHaveBeenCalledWith('/v1/orders/subscriptionOwner/ADM-00033408');
  });

  it('skips order traversal (does not fall back to the internal id) when no account number is present', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-NO-NUMBER') {
        return { id: 'ACC-NO-NUMBER', success: true };
      }
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('account', 'ACC-NO-NUMBER', 'pull', new Set());

    const orderUrlCalls = mockGet.mock.calls.map(([url]) => url as string).filter((u) => u.includes('/v1/orders'));
    expect(orderUrlCalls).toHaveLength(0);
  });

  it('bounds order enumeration by FETCH_ALL_ITEMS_MAX via the subscriptionOwner endpoint', async () => {
    setMaxItems(2);
    const page = {
      orders: [{ orderNumber: 'O-1' }, { orderNumber: 'O-2' }],
      nextPage: '/v1/orders/subscriptionOwner/ACG00018042?page=2',
    };
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/accounts/ACC-INTERNAL-3') {
        return { id: 'ACC-INTERNAL-3', basicInfo: { accountNumber: 'ACG00018042' }, success: true };
      }
      if (url.startsWith('/v1/orders/subscriptionOwner/ACG00018042')) return page;
      if (url.startsWith('/v1/orders/O-')) return { id: 'ignored', success: true };
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('account', 'ACC-INTERNAL-3', 'pull', new Set());

    const subOwnerCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/orders/subscriptionOwner/'));
    expect(subOwnerCalls.length).toBe(1);
    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/2-item cap/);
  });
});

describe('rulesOrder — order envelope unwrapping', () => {
  it('resolves OLI children and account number from inside a WRAPPED order response', async () => {
    mockQuery.mockResolvedValue([]);
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/orders/O-01339581') {
        return {
          order: {
            orderNumber: 'O-01339581',
            orderLineItems: [{ id: 'x' }],
            existingAccountNumber: 'ACG00026522',
          },
          success: true,
        };
      }
      if (url === '/v1/accounts/ACG00026522') {
        return { basicInfo: { id: 'ACC-INTERNAL-9' }, success: true };
      }
      if (url === '/v1/order-line-items/x') {
        return { id: 'x', success: true };
      }
      return {};
    });

    await resolveAndSync('order', 'O-01339581', 'pull', new Set());

    // Account number was read from inside the envelope, not the (undefined) top level.
    expect(mockGet).toHaveBeenCalledWith('/v1/accounts/ACG00026522');
    // The OLI child was resolved.
    expect(mockGet).toHaveBeenCalledWith('/v1/order-line-items/x');
  });

  it('still resolves subscription orders with no envelope and no orderLineItems', async () => {
    mockQuery.mockResolvedValue([]);
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/orders/O-SUB-1') {
        return {
          orderNumber: 'O-SUB-1',
          existingAccountNumber: 'ACG00099999',
          subscriptions: [{ subscriptionNumber: 'SUB-001' }],
          success: true,
        };
      }
      if (url === '/v1/accounts/ACG00099999') {
        return { basicInfo: { id: 'ACC-INTERNAL-2' }, success: true };
      }
      if (url === '/v1/subscriptions/SUB-001') {
        return { id: 'SUB-001', success: true };
      }
      return {};
    });

    await resolveAndSync('order', 'O-SUB-1', 'pull', new Set());

    expect(mockGet).toHaveBeenCalledWith('/v1/accounts/ACG00099999');
    expect(mockGet).toHaveBeenCalledWith('/v1/subscriptions/SUB-001');
    // No OLI lookups were attempted since orderLineItems is absent.
    const oliCalls = mockGet.mock.calls.filter(([url]) => (url as string).startsWith('/v1/order-line-items/'));
    expect(oliCalls).toHaveLength(0);
  });
});

describe('rulesBillRun — child-lookup failures warn and continue instead of aborting the pull', () => {
  it('warns and continues when the Invoice ZOQL 400s (e.g. INVALID_TYPE on intQA)', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-001') return { id: 'BR-001', accountId: 'ACC-001', billRunNumber: 'BR-NUM-001', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditMemos: [] };
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Invoice')) throw Object.assign(new Error('invalid type specified: invoice'), { statusCode: 400 });
      return []; // DebitMemo lookup
    });

    // Must not throw — the whole pull would otherwise abort. The top-level bill-run fetch
    // itself succeeded, so resolveAndSync reports true even though a child lookup warned.
    await expect(resolveAndSync('bill-run', 'BR-001', 'pull', new Set(['account:ACC-001']))).resolves.toBe(true);

    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/dependent objects of bill-run BR-001 were not pulled: invoices/);
  });

  it('warns and continues when the credit-memo sourceId GET 400s', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-002') return { id: 'BR-002', accountId: 'ACC-001', billRunNumber: 'BR-NUM-002', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) throw Object.assign(new Error('bad request'), { statusCode: 400 });
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await expect(resolveAndSync('bill-run', 'BR-002', 'pull', new Set(['account:ACC-001']))).resolves.toBe(true);

    expect(output.warn).toHaveBeenCalledTimes(1);
    expect((output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/dependent objects of bill-run BR-002 were not pulled: credit-memos/);
  });

  it('resolves the invoice lookup and runs no DebitMemo ZOQL (no bill-run link on debit memos, task 13 F4)', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-003') return { id: 'BR-003', accountId: 'ACC-001', billRunNumber: 'BR-NUM-003', success: true };
      if (url === '/v1/invoices/INV-001') return { id: 'INV-001', accountId: 'ACC-001', success: true };
      if (url.startsWith('/v1/invoices/INV-001/items')) return { invoiceItems: [] };
      if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditMemos: [] };
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Invoice')) return [{ Id: 'INV-001' }];
      if (zoql.includes('FROM DebitMemo')) throw Object.assign(new Error('invalid type specified: debitmemo'), { statusCode: 400 });
      return [];
    });

    await expect(resolveAndSync('bill-run', 'BR-003', 'pull', new Set(['account:ACC-001']))).resolves.toBe(true);

    expect(mockGet).toHaveBeenCalledWith('/v1/invoices/INV-001');
    expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('FROM DebitMemo'))).toBe(false);
    expect(output.warn).not.toHaveBeenCalled();
  });

  it('does not warn when all bill-run child lookups succeed', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-004') return { id: 'BR-004', accountId: 'ACC-001', billRunNumber: 'BR-NUM-004', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditMemos: [] };
      return {};
    });
    mockQuery.mockResolvedValue([]);

    await resolveAndSync('bill-run', 'BR-004', 'pull', new Set(['account:ACC-001']));

    expect(output.warn).not.toHaveBeenCalled();
    expect(getDependencyFailures()).toHaveLength(0);
  });

  it('collects MULTIPLE failed categories into a SINGLE consolidated warning per parent', async () => {
    // Invoice ZOQL 400s AND the credit-memo GET 400s (the DebitMemo lookup no longer exists — task 13 F4).
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-005') return { id: 'BR-005', accountId: 'ACC-001', billRunNumber: 'BR-NUM-005', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) throw Object.assign(new Error('bad request'), { statusCode: 400 });
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Invoice')) throw Object.assign(new Error('invalid type: invoice'), { statusCode: 400 });
      return [];
    });

    await expect(resolveAndSync('bill-run', 'BR-005', 'pull', new Set(['account:ACC-001']))).resolves.toBe(true);

    // exactly one consolidated warning, naming both missed categories
    expect(output.warn).toHaveBeenCalledTimes(1);
    const msg = (output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(msg).toMatch(/dependent objects of bill-run BR-005 were not pulled/);
    expect(msg).toMatch(/invoices/);
    expect(msg).toMatch(/credit-memos/);
    // and the structured collector records both
    const failures = getDependencyFailures();
    expect(failures.map((f) => f.dependent).sort()).toEqual(['credit-memos', 'invoices']);
    expect(failures.every((f) => f.parent === 'bill-run BR-005')).toBe(true);
  });
});

describe('rulesBillRun — live intQA shapes (task 13 F4)', () => {
  // Trimmed live responses: the credit-memo list key is lowercase `creditmemos`; debit memos carry no
  // bill-run link and `SELECT Id FROM DebitMemo WHERE BillRunId` is INVALID_TYPE on every run.
  const BR_ID = '8a8aa1d2a212aa7101a214a4df73737a';
  const CM_ID = '8a8aa0e3a212ac3801a214a4e7b15899';
  const route = () => mockGet.mockImplementation(async (url: string) => {
    if (url === `/v1/bill-runs/${BR_ID}`) return { success: true, id: BR_ID, billRunNumber: 'BR-00005236', status: 'Completed', invoiceDate: '2026-11-25' };
    if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditmemos: [{ id: CM_ID, number: 'CMCG00055562', status: 'Draft', source: 'BillRun', sourceId: 'BR-00005236' }], success: true };
    if (url === `/v1/credit-memos/${CM_ID}`) return { success: true, id: CM_ID, number: 'CMCG00055562', status: 'Draft', sourceId: 'BR-00005236' };
    if (url.startsWith(`/v1/credit-memos/${CM_ID}/items`)) return { success: true, items: [] };
    return {};
  });

  it('pulls the run\'s credit memo from the lowercase `creditmemos` list key, by bill-run number', async () => {
    route();
    mockQuery.mockResolvedValue([]);
    await expect(resolveAndSync('bill-run', BR_ID, 'pull', new Set())).resolves.toBe(true);
    expect(mockGet).toHaveBeenCalledWith('/v1/credit-memos?sourceId=BR-00005236');
    expect(mockGet).toHaveBeenCalledWith(`/v1/credit-memos/${CM_ID}`);
  });

  it('makes no DebitMemo ZOQL lookup and so never warns about debit memos', async () => {
    route();
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM DebitMemo')) throw { statusCode: 400, message: 'invalid type specified: debitmemo', errors: [{ code: 'INVALID_TYPE', message: 'invalid type specified: debitmemo' }] };
      return [];
    });
    await resolveAndSync('bill-run', BR_ID, 'pull', new Set());
    expect(mockQuery.mock.calls.some((c) => /DebitMemo/i.test(String(c[0])))).toBe(false);
    expect(output.warn).not.toHaveBeenCalled();
    expect(getDependencyFailures()).toHaveLength(0);
  });

  it('a success:false credit-memo list is recorded as a credit-memos dependency failure (not silently empty)', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === `/v1/bill-runs/${BR_ID}`) return { success: true, id: BR_ID, billRunNumber: 'BR-00005236' };
      if (url.startsWith('/v1/credit-memos?')) return { success: false, reasons: [{ code: 50000020, message: 'Cannot resolve parameter : sourceId' }] };
      return {};
    });
    mockQuery.mockResolvedValue([]);
    await resolveAndSync('bill-run', BR_ID, 'pull', new Set());
    expect(output.warn).toHaveBeenCalledWith(expect.stringMatching(/not pulled: credit-memos .*50000020/));
  });
});

describe('dependency failure reason text', () => {
  it('shows the server message for a thrown Zuora error object, never [object Object]', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-006') return { id: 'BR-006', accountId: 'ACC-001', billRunNumber: 'BR-NUM-006', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditMemos: [] };
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Invoice')) throw { statusCode: 400, message: 'invalid type: invoice', errors: [] };
      return [];
    });
    await resolveAndSync('bill-run', 'BR-006', 'pull', new Set(['account:ACC-001']));
    const msg = (output.warn as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(msg).toContain('invalid type: invoice');
    expect(msg).not.toContain('[object Object]');
  });
});

describe('resolveAndSync read-response guard', () => {
  it('does not write when the body has a populated reasons array (200-with-error)', async () => {
    mockGet.mockResolvedValueOnce({
      success: false,
      reasons: [{ code: 58230015, message: 'Object not found.' }],
    });
    await resolveAndSync('account', 'ACC-BAD', 'pull', new Set());
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('does not write when the body has success:false and no reasons', async () => {
    mockGet.mockResolvedValueOnce({ success: false });
    await resolveAndSync('account', 'ACC-BAD', 'pull', new Set());
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('writes when the body has no success field and no errors (e.g. a workflow-shaped object)', async () => {
    mockGet.mockResolvedValueOnce({ id: 'CON-001', accountId: 'ACC-001' });
    await resolveAndSync('contact', 'CON-001', 'pull', new Set());
    expect(mockWrite).toHaveBeenCalledWith('contact', 'CON-001', expect.objectContaining({ id: 'CON-001' }));
  });

  it('writes when the body has a normal success:true field', async () => {
    mockGet.mockResolvedValueOnce({ id: 'CON-001', accountId: 'ACC-001', success: true });
    await resolveAndSync('contact', 'CON-001', 'pull', new Set());
    expect(mockWrite).toHaveBeenCalledWith('contact', 'CON-001', expect.objectContaining({ id: 'CON-001' }));
  });
});

describe('resolveAndSync populates the cross-tenant _zdf env map on pull', () => {
  it('sets _zdf[<activeEnv>] with the internal id and natural key for a cross-tenant resource (account)', async () => {
    mockGet.mockResolvedValueOnce({
      basicInfo: { id: 'abc', accountNumber: 'ACG1' },
      success: true,
    });
    await resolveAndSync('account', 'abc', 'pull', new Set());

    const written = mockWrite.mock.calls.find(([resource]) => resource === 'account')?.[2] as Record<string, unknown>;
    expect(written['_zdf']).toEqual({ sandbox: { id: 'abc', key: 'ACG1' } });
  });

  it('sets _zdf[<activeEnv>] with the internal id and natural key for a cross-tenant resource (invoice)', async () => {
    mockGet
      .mockResolvedValueOnce({ id: 'i1', invoiceNumber: 'INV1', success: true }) // invoice header
      .mockResolvedValueOnce({ invoiceItems: [] }); // /items page
    await resolveAndSync('invoice', 'i1', 'pull', new Set());

    const written = mockWrite.mock.calls.find(([resource]) => resource === 'invoice')?.[2] as Record<string, unknown>;
    expect(written['_zdf']).toEqual({ sandbox: { id: 'i1', key: 'INV1' } });
  });

  it('does NOT add an _zdf map for a non-cross-tenant resource (contact)', async () => {
    mockGet.mockResolvedValueOnce({ id: 'CON-001', accountId: 'ACC-001', success: true });
    await resolveAndSync('contact', 'CON-001', 'pull', new Set());

    const written = mockWrite.mock.calls.find(([resource]) => resource === 'contact')?.[2] as Record<string, unknown>;
    expect(written['_zdf']).toBeUndefined();
  });

  it('does not let the _zdf map change the natural-key filename argument (write is still called with the original id)', async () => {
    mockGet.mockResolvedValueOnce({
      basicInfo: { id: 'abc', accountNumber: 'ACG1' },
      success: true,
    });
    await resolveAndSync('account', 'abc', 'pull', new Set());

    // writeResourceFile is called with (resource, id, record) — the id passed through is
    // unaffected by adding _zdf to the record (file-io's fileNameFor derives the filename from
    // the record's natural-key fields, never from _zdf).
    expect(mockWrite).toHaveBeenCalledWith('account', 'abc', expect.objectContaining({
      _zdf: { sandbox: { id: 'abc', key: 'ACG1' } },
    }));
  });

  // AC-6: this used to be a plain 'pull'. A file whose own id is _zdf.prod.id (a prod snapshot) with
  // no _zdf.<active> entry is exactly what the pull overwrite guard now refuses by default, so the
  // accumulation contract is exercised on the push re-sync path (unguarded) and on a forced pull.
  it('ACCUMULATES across envs: a file already carrying _zdf.prod ends up with BOTH _zdf.prod and _zdf.<activeEnv> after a (push) re-fetch — even when the REAL cross-tenant internal id differs', async () => {
    // The genuine cross-tenant case: same logical account, but a DIFFERENT internal id in this
    // tenant ('intqa-999' vs the prior tenant's 'prod-abc') — accountNumber ('ACG1') is the only
    // thing that's stable across tenants. The merge lookup must key on THAT, not on either id.
    mockReadFileIfExists.mockReturnValueOnce({
      basicInfo: { id: 'prod-abc', accountNumber: 'ACG1' },
      _zdf: { prod: { id: 'prod-abc', key: 'ACG1-PROD' } },
    });
    mockGet.mockResolvedValueOnce({
      basicInfo: { id: 'intqa-999', accountNumber: 'ACG1' },
      success: true,
    });
    await resolveAndSync('account', 'intqa-999', 'push', new Set());

    // The merge lookup used the NATURAL-KEY filename ('ACG1'), NOT the fetch id ('intqa-999') —
    // this is the actual fix; the old id-keyed lookup would have missed the existing file.
    expect(mockReadFileIfExists).toHaveBeenCalledWith('account', 'ACG1');

    const written = mockWrite.mock.calls.find(([resource]) => resource === 'account')?.[2] as Record<string, unknown>;
    expect(written['_zdf']).toEqual({
      prod: { id: 'prod-abc', key: 'ACG1-PROD' },
      sandbox: { id: 'intqa-999', key: 'ACG1' },
    });
  });
});

describe('pull overwrite guard (AC-6) — fetchAndWrite', () => {
  const prodFile = () => ({
    basicInfo: { id: 'prod-abc', accountNumber: 'ACG1' },
    _zdf: { prod: { id: 'prod-abc', key: 'ACG1' } },
  });

  it('top-level pull over another env\'s snapshot THROWS the exact refusal and writes nothing', async () => {
    mockReadFileIfExists.mockReturnValueOnce(prodFile());
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-1', accountNumber: 'ACG1' }, success: true });
    await expect(resolveAndSync('account', 'sbx-1', 'pull', new Set())).rejects.toThrow(
      'out/account/ACG1.json holds prod data; pulling from sandbox would overwrite it. Use --output-dir <path> or --force.'
    );
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('forced: proceeds, warns, and keeps the other env entry', async () => {
    setForceOverwrite(true);
    mockReadFileIfExists.mockReturnValue(prodFile());
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-1', accountNumber: 'ACG1' }, success: true });
    mockQuery.mockResolvedValue([]);
    await resolveAndSync('account', 'sbx-1', 'pull', new Set());
    mockReadFileIfExists.mockReset(); mockReadFileIfExists.mockReturnValue(undefined);
    const written = mockWrite.mock.calls.find(([r]) => r === 'account')?.[2] as Record<string, unknown>;
    expect(written['_zdf']).toEqual({ prod: { id: 'prod-abc', key: 'ACG1' }, sandbox: { id: 'sbx-1', key: 'ACG1' } });
    expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('out/account/ACG1.json previously held prod data'));
  });

  it('not triggered when the file\'s own id does not match the other env\'s _zdf id', async () => {
    mockReadFileIfExists.mockReturnValueOnce({ basicInfo: { id: 'something-else', accountNumber: 'ACG1' }, _zdf: { prod: { id: 'prod-abc', key: 'ACG1' } } });
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-1', accountNumber: 'ACG1' }, success: true });
    mockQuery.mockResolvedValue([]);
    await expect(resolveAndSync('account', 'sbx-1', 'pull', new Set())).resolves.toBe(true);
  });

  it('a _zdf[active] entry mapping a DIFFERENT id does not disable the guard (post --map-to collision)', async () => {
    mockReadFileIfExists.mockReturnValueOnce({ ...prodFile(), _zdf: { prod: { id: 'prod-abc', key: 'ACG1' }, sandbox: { id: 'sbx-linked', key: 'ACG1' } } });
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-other', accountNumber: 'ACG1' }, success: true });
    await expect(resolveAndSync('account', 'sbx-other', 'pull', new Set())).rejects.toThrow('holds prod data');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('an empty _zdf[active] object does not disable the guard', async () => {
    mockReadFileIfExists.mockReturnValueOnce({ ...prodFile(), _zdf: { prod: { id: 'prod-abc', key: 'ACG1' }, sandbox: {} } });
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-1', accountNumber: 'ACG1' }, success: true });
    await expect(resolveAndSync('account', 'sbx-1', 'pull', new Set())).rejects.toThrow('holds prod data');
  });

  it('same-env re-pull whose _zdf[active].id equals the incoming id is allowed', async () => {
    mockReadFileIfExists.mockReturnValueOnce({ ...prodFile(), _zdf: { prod: { id: 'prod-abc', key: 'ACG1' }, sandbox: { id: 'sbx-1', key: 'ACG1' } } });
    mockGet.mockResolvedValueOnce({ basicInfo: { id: 'sbx-1', accountNumber: 'ACG1' }, success: true });
    mockQuery.mockResolvedValue([]);
    await expect(resolveAndSync('account', 'sbx-1', 'pull', new Set())).resolves.toBe(true);
  });

  it('not applied to non-cross-tenant resources (contact)', async () => {
    mockReadFileIfExists.mockReturnValue({ id: 'prod-c', _zdf: { prod: { id: 'prod-c', key: null } } });
    mockGet.mockResolvedValueOnce({ id: 'CON-001', success: true });
    await expect(resolveAndSync('contact', 'CON-001', 'pull', new Set())).resolves.toBe(true);
    mockReadFileIfExists.mockReset(); mockReadFileIfExists.mockReturnValue(undefined);
  });
});

describe('resolveAndSync top-level return value (drives pull command success/exit code)', () => {
  it('returns false for a top-level account that fails to fetch (200-with-error body), and writes nothing', async () => {
    mockGet.mockResolvedValueOnce({
      success: false,
      reasons: [{ code: 58230015, message: 'Object not found.' }],
    });
    const result = await resolveAndSync('account', 'ACC-BOGUS', 'pull', new Set());
    expect(result).toBe(false);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('returns false for a top-level bill-run whose fetch throws a non-404 error (e.g. Zuora rejects the id)', async () => {
    mockGet.mockRejectedValueOnce(Object.assign(new Error('server error'), { statusCode: 500 }));
    const result = await resolveAndSync('bill-run', 'BR-00003509', 'pull', new Set());
    expect(result).toBe(false);
    expect(mockWrite).not.toHaveBeenCalled();
    expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to re-fetch bill-run BR-00003509'));
  });

  it('returns false for a top-level resource whose id 404s (deleted upstream)', async () => {
    mockGet.mockRejectedValueOnce(Object.assign(new Error('not found'), { statusCode: 404 }));
    const result = await resolveAndSync('account', 'ACC-DELETED', 'pull', new Set());
    expect(result).toBe(false);
    // 404 cleanup is scoped to the ACTIVE env's file (fix wave D1) — the active env name is passed.
    expect(mockDeleteFile).toHaveBeenCalledWith('account', 'ACC-DELETED', 'sandbox');
  });

  it('returns true for a successful top-level pull with no dependency traversal errors', async () => {
    mockGet.mockResolvedValueOnce({ id: 'ACC-001', accountId: 'ACC-001', success: true });
    mockQuery.mockResolvedValue([]);
    const result = await resolveAndSync('contact', 'CON-001', 'pull', new Set());
    expect(result).toBe(true);
  });

  it('a child traversal failure (bill-run child ZOQL throws) still warns + the parent (bill-run) pull reports success', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/bill-runs/BR-100') return { id: 'BR-100', accountId: 'ACC-001', billRunNumber: 'BR-NUM-100', success: true };
      if (url.startsWith('/v1/credit-memos?sourceId=')) return { creditMemos: [] };
      return {};
    });
    mockQuery.mockImplementation(async (zoql: string) => {
      if (zoql.includes('FROM Invoice')) throw Object.assign(new Error('invalid type specified: invoice'), { statusCode: 400 });
      return [];
    });

    const result = await resolveAndSync('bill-run', 'BR-100', 'pull', new Set(['account:ACC-001']));

    expect(result).toBe(true); // top-level bill-run fetch itself succeeded
    expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('dependent objects of bill-run BR-100 were not pulled: invoices'));
  });
});
