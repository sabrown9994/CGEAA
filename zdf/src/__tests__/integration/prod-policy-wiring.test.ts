import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// End-to-end wiring test for the production write policy. It drives the REAL
// `buildProgram()` (options + preAction hook + command registrations) so that a
// regression in the glue — removing the `program.hook('preAction', ...)`, swapping
// verb/resource, or breaking the `opts.allowProdFinancial`/`opts.yes` plumbing —
// fails a test rather than slipping through (the unit tests only cover the pure
// `decideProductionPolicy` / `confirmProduction` pieces in isolation).
//
// The distinguishing case is `--yes delete account` WITHOUT `--allow-prod-financial`:
// with the hook it BLOCKS (financial write to prod); if the hook were removed,
// `getInvokedCommand()` would return null and the fail-safe path would honor `--yes`
// and PROCEED — so this assertion catches hook loss specifically.

// Active env is a PRODUCTION tenant for every case here.
const mockGetActiveEnv = vi.hoisted(() =>
  vi.fn(() => ({ isProduction: true, name: 'prod', type: 'CI', baseUrl: 'http://127.0.0.1:9', clientId: 'x', clientSecret: 'y' }))
);
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockEnsureToken = vi.hoisted(() => vi.fn().mockResolvedValue('tok'));
vi.mock('../../auth/token.js', () => ({ ensureToken: mockEnsureToken }));

// API layer fully mocked so allowed cases never touch the network.
const mockApiGet = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockApiPost = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }));
const mockApiPut = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockApiDelete = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }));
const mockApiQuery = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('../../api/client.js', () => ({
  apiGet: mockApiGet,
  apiPost: mockApiPost,
  apiPut: mockApiPut,
  apiDelete: mockApiDelete,
  apiQuery: mockApiQuery,
  setDebug: vi.fn(), setZuoraVersion: vi.fn(),
  setMaxRows: vi.fn(),
  APIQUERY_MAX_ROWS: 5000,
}));

// Dependency graph mocked so allowed reads/deletes don't fetch or write files.
const mockResolveAndSync = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../../helpers/dependency-graph.js', () => ({
  resolveAndSync: mockResolveAndSync,
  setNoDependency: vi.fn(),
  getLastPulledPath: vi.fn(() => null),
  isNoDependency: vi.fn(() => false),
  setMaxTraversalNodes: vi.fn(),
  setMaxItems: vi.fn(),
  getMaxItems: vi.fn(() => 5000),
  MAX_TRAVERSAL_NODES: 500,
  FETCH_ALL_ITEMS_MAX: 5000,
}));

// File I/O mocked so nothing hits disk (getOutputDir runs at registration time).
vi.mock('../../helpers/file-io.js', () => ({
  getOutputDir: vi.fn(() => 'zdf-output'),
  resolveFilePath: vi.fn(() => 'zdf-output/x.json'),
  readResourceFile: vi.fn(() => ({ name: 'x' })),
  writeResourceFile: vi.fn(),
  renameResourceFile: vi.fn(),
  deleteResourceFile: vi.fn(),
}));

// FIX 1: Mock fs for findLocalFile
const mockReadFileSync = vi.hoisted(() => vi.fn());
const mockReaddirSync = vi.hoisted(() => vi.fn());
const mockExistsSync = vi.hoisted(() => vi.fn());
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: mockReadFileSync,
    readdirSync: mockReaddirSync,
    existsSync: mockExistsSync,
  };
});

// inquirer only reached on the interactive-confirm path (not exercised here since
// every allowed case passes --yes) — stub it so an accidental prompt can't hang.
const mockPrompt = vi.hoisted(() => vi.fn().mockResolvedValue({ confirmed: true }));
vi.mock('inquirer', () => ({ default: { prompt: mockPrompt } }));

// Silence + spy on output.
const mockError = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({
  output: { success: vi.fn(), info: vi.fn(), warn: mockWarn, error: mockError },
}));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

class ProcessExit extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}
const exitSpy = vi
  .spyOn(process, 'exit')
  .mockImplementation(((code?: number) => {
    throw new ProcessExit(code ?? 0);
  }) as never);

async function run(argv: string[]): Promise<number> {
  // Returns the process.exit code (0 if the command completed without exiting).
  try {
    await buildProgram().parseAsync(['node', 'zdf', ...argv]);
    return 0;
  } catch (e) {
    if (e instanceof ProcessExit) return e.code;
    throw e;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetActiveEnv.mockReturnValue({ isProduction: true, name: 'prod', type: 'CI', baseUrl: 'http://127.0.0.1:9', clientId: 'x', clientSecret: 'y' });
  resetInvokedCommand();
  // FIX 1: Reset fs mocks
  mockExistsSync.mockReturnValue(true);
});

afterAll(() => {
  exitSpy.mockRestore();
});

describe('production write policy — end-to-end through buildProgram()', () => {
  it('BLOCKS a financial write on prod even with --yes (no --allow-prod-financial): no API call, exit 1', async () => {
    // Distinguishing case: if the preAction hook were removed, invoked would be null,
    // the fail-safe would honor --yes and PROCEED (apiDelete called). It must NOT.
    const code = await run(['--yes', 'delete', 'account', 'A1']);
    expect(code).toBe(1);
    expect(mockApiDelete).not.toHaveBeenCalled();
    expect(mockError).toHaveBeenCalled();
    expect(mockError.mock.calls.some((c) => /financial/i.test(String(c[0])))).toBe(true);
  });

  it('ALLOWS a financial write on prod with --allow-prod-financial --yes: API call happens', async () => {
    const code = await run(['--allow-prod-financial', '--yes', 'delete', 'account', 'A1']);
    expect(code).toBe(0);
    expect(mockApiDelete).toHaveBeenCalledWith('/v1/accounts/A1');
  });

  it('ALLOWS a read (pull) on prod with no flags: no block, resolveAndSync runs', async () => {
    const code = await run(['pull', 'account', 'A1']);
    expect(code).toBe(0);
    expect(mockResolveAndSync).toHaveBeenCalledWith('account', 'A1', 'pull');
    expect(mockError).not.toHaveBeenCalled();
  });

  it('ALLOWS a config write (push workflow) on prod with --yes: gets past policy to the API', async () => {
    // FIX 1: Setup fs mocks for findLocalFile
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(['W1.json']);
    mockReadFileSync.mockReturnValue(JSON.stringify({ workflow_definition: { name: 'W1' }, workflow: { id: 999 }, tasks: [], linkages: [] }));

    // FIX 2: Resolver reads active version ID directly from export body (no separate /versions call)
    mockApiGet
      .mockResolvedValueOnce({ workflow_definition: { name: 'W1' }, workflow: { id: 999, name: 'W1' }, tasks: [], linkages: [] })  // resolveWorkflow: /workflows/W1/export
      .mockResolvedValueOnce({ data: [{ version: '1.0' }] });  // nextWorkflowVersion: /workflows/W1/versions
    mockApiPost.mockResolvedValue({ id: 999 });

    const code = await run(['--yes', 'push', 'workflow', 'W1']);
    expect(code).toBe(0);
    // push workflow imports a new active version (POST /workflows/{id}/versions/import?...)
    expect(mockApiPost).toHaveBeenCalledWith(
      expect.stringContaining('/workflows/W1/versions/import'),
      expect.anything()
    );
    // Not blocked as financial:
    expect(mockError).not.toHaveBeenCalled();
  });

  describe.each(['debit-memo', 'credit-memo'])('post %s', (kind) => {
    const draft = { id: 'M1', status: 'Draft', amount: 10, taxAmount: 1, balance: 0 };

    it('BLOCKS on prod without --allow-prod-financial: zero PUT, exit 1', async () => {
      const code = await run(['--yes', 'post', kind, 'X']);
      expect(code).toBe(1);
      expect(mockApiPut).not.toHaveBeenCalled();
      expect(mockError.mock.calls.some((c) => /financial/i.test(String(c[0])))).toBe(true);
    });

    it('ALLOWS on prod with --allow-prod-financial --yes: one PUT to /post', async () => {
      mockApiGet.mockResolvedValue(draft);
      mockApiPut.mockResolvedValue({ success: true });
      const code = await run(['--allow-prod-financial', '--yes', 'post', kind, 'X']);
      expect(code).toBe(0);
      expect(mockApiPut).toHaveBeenCalledTimes(1);
      expect(mockApiPut).toHaveBeenCalledWith(`/v1/${kind}s/M1/post`, {});
    });
  });
  describe.each([
    ['apply', ['--invoice', 'INV1']],
    ['apply', ['--debit-memo', 'DM1', '--amount', '1']],
    ['unapply', ['--invoice', 'INV1', '--amount', '1']],
    ['unapply', ['--debit-memo', 'DM1', '--amount', '1']],
  ])('%s credit-memo %j', (verb, flags) => {
    it('BLOCKS on prod without --allow-prod-financial (even with --yes): zero GET/PUT, exit 1', async () => {
      const code = await run(['--yes', verb, 'credit-memo', 'CM1', ...flags]);
      expect(code).toBe(1);
      expect(mockApiPut).not.toHaveBeenCalled();
      expect(mockApiGet).not.toHaveBeenCalled();
      expect(mockError.mock.calls.some((c) => /financial/i.test(String(c[0])))).toBe(true);
    });

    it('ALLOWS on prod with --allow-prod-financial --yes: one PUT to the credit memo endpoint', async () => {
      mockApiGet.mockImplementation(async (path: string) =>
        path.startsWith('/v1/credit-memos/')
          ? { id: 'C1', number: 'CM1', status: 'Posted', unappliedAmount: 10 }
          : { id: 'T1', number: 'T1', invoiceNumber: 'T1', status: 'Posted', balance: 10 });
      mockApiPut.mockResolvedValue({ success: true });
      const code = await run(['--allow-prod-financial', '--yes', verb, 'credit-memo', 'CM1', ...flags]);
      expect(code).toBe(0);
      expect(mockApiPut).toHaveBeenCalledTimes(1);
      expect(mockApiPut.mock.calls[0][0]).toBe(`/v1/credit-memos/C1/${verb}`);
    });
  });
});
