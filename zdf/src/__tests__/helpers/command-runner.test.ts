import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const mockSetDebug = vi.hoisted(() => vi.fn());
const mockSetMaxRows = vi.hoisted(() => vi.fn());
const mockSetZuoraVersion = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({
  setDebug: mockSetDebug,
  setMaxRows: mockSetMaxRows,
  setZuoraVersion: mockSetZuoraVersion,
  APIQUERY_MAX_ROWS: 5000,
}));

const mockSetNoDependency = vi.hoisted(() => vi.fn());
const mockSetMaxTraversalNodes = vi.hoisted(() => vi.fn());
const mockSetMaxItems = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/dependency-graph.js', () => ({
  setNoDependency: mockSetNoDependency,
  setMaxTraversalNodes: mockSetMaxTraversalNodes,
  setMaxItems: mockSetMaxItems,
  MAX_TRAVERSAL_NODES: 500,
  FETCH_ALL_ITEMS_MAX: 5000,
}));

const mockConfirmProduction = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../../helpers/production-guard.js', () => ({ confirmProduction: mockConfirmProduction }));

const mockGetActiveEnv = vi.hoisted(() => vi.fn(() => ({ isProduction: false, name: 'sandbox' })));
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockWarn = vi.hoisted(() => vi.fn());
const mockInfo = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({ output: { success: vi.fn(), info: mockInfo, error: vi.fn(), warn: mockWarn } }));

import { runCommand } from '../../helpers/command-runner.js';
import { resetInvokedCommand, setInvokedCommand } from '../../helpers/command-policy.js';

function makeProgram(): Command {
  const p = new Command();
  p.option('--debug')
    .option('--no-dependency')
    .option('--max-rows <n>')
    .option('--max-nodes <n>')
    .option('--max-items <n>')
    .option('--no-caps')
    .option('--unbounded')
    .option('--zuora-version <v>')
    .option('-y, --yes');
  p.command('run').action(() => runCommand(p, async () => {})());
  return p;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'sandbox' });
  resetInvokedCommand();
});

describe('runCommand cap flag wiring', () => {
  it('with no flags, sets all caps back to their defaults (no leakage from a prior invocation)', async () => {
    await makeProgram().parseAsync(['node', 'zdf', 'run']);
    expect(mockSetMaxRows).toHaveBeenCalledWith(5000);
    expect(mockSetMaxTraversalNodes).toHaveBeenCalledWith(500);
    expect(mockSetMaxItems).toHaveBeenCalledWith(5000);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('--max-rows <n> calls setMaxRows with the parsed value', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--max-rows', '10', 'run']);
    expect(mockSetMaxRows).toHaveBeenCalledWith(10);
  });

  it('--max-nodes <n> calls setMaxTraversalNodes with the parsed value', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--max-nodes', '7', 'run']);
    expect(mockSetMaxTraversalNodes).toHaveBeenCalledWith(7);
  });

  it('--max-items <n> calls setMaxItems with the parsed value', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--max-items', '3', 'run']);
    expect(mockSetMaxItems).toHaveBeenCalledWith(3);
  });

  it('--no-caps sets all three caps to Infinity and warns', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--no-caps', 'run']);
    expect(mockSetMaxRows).toHaveBeenCalledWith(Infinity);
    expect(mockSetMaxTraversalNodes).toHaveBeenCalledWith(Infinity);
    expect(mockSetMaxItems).toHaveBeenCalledWith(Infinity);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toMatch(/no-caps/i);
  });

  it('--unbounded behaves the same as --no-caps', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--unbounded', 'run']);
    expect(mockSetMaxRows).toHaveBeenCalledWith(Infinity);
    expect(mockSetMaxTraversalNodes).toHaveBeenCalledWith(Infinity);
    expect(mockSetMaxItems).toHaveBeenCalledWith(Infinity);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('--no-caps takes precedence over an explicit --max-rows (caps stay disabled)', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--no-caps', '--max-rows', '10', 'run']);
    expect(mockSetMaxRows).toHaveBeenCalledWith(Infinity);
  });
});

describe('runCommand fail-safe when no command context is recorded (getInvokedCommand() === null)', () => {
  // These tests never call setInvokedCommand, so getInvokedCommand() returns null,
  // mirroring an in-process caller that invokes runCommand without going through the
  // CLI's preAction hook.

  it('on a PRODUCTION env, warns and requires confirmation instead of silently allowing', async () => {
    mockGetActiveEnv.mockReturnValue({ isProduction: true, name: 'my-prod' });
    await makeProgram().parseAsync(['node', 'zdf', '--yes', 'run']);
    expect(mockConfirmProduction).toHaveBeenCalledWith('my-prod', { assumeYes: true });
    expect(mockWarn).toHaveBeenCalled();
    expect(mockWarn.mock.calls.some((c) => /production/i.test(String(c[0])))).toBe(true);
  });

  it('on a non-production env, proceeds silently (no confirmation)', async () => {
    mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'sandbox' });
    await makeProgram().parseAsync(['node', 'zdf', 'run']);
    expect(mockConfirmProduction).not.toHaveBeenCalled();
  });
});

describe('runCommand zuora-version wiring', () => {
  it('runCommand applies --zuora-version from program opts and resets it to undefined when absent', async () => {
    await makeProgram().parseAsync(['node', 'zdf', '--zuora-version', '330.0', 'run']);
    expect(mockSetZuoraVersion).toHaveBeenLastCalledWith('330.0');
    await makeProgram().parseAsync(['node', 'zdf', 'run']);
    expect(mockSetZuoraVersion).toHaveBeenLastCalledWith(undefined);
  });
});

describe('runCommand active environment announcement (AC-9)', () => {
  it('prints Active environment before a write verb', async () => {
    mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
    setInvokedCommand('post', 'debit-memo');
    await makeProgram().parseAsync(['node', 'zdf', 'run']);
    expect(mockInfo).toHaveBeenCalledWith('Active environment: intQA');
  });

  it('does not print it for pull/list', async () => {
    for (const verb of ['pull', 'list']) {
      setInvokedCommand(verb, 'account');
      await makeProgram().parseAsync(['node', 'zdf', 'run']);
    }
    expect(mockInfo).not.toHaveBeenCalledWith(expect.stringContaining('Active environment'));
  });
});

describe('runCommand --debug error dump is sanitized (fix wave D2)', () => {
  it('prints a sanitized description, never the raw AxiosError (Authorization header / client secret)', async () => {
    const p = new Command();
    p.option('--debug');
    p.command('boom').action(() => runCommand(p, async () => {
      throw Object.assign(new Error('Request failed with status code 401'), {
        isAxiosError: true,
        code: 'ERR_BAD_REQUEST',
        response: { status: 401, data: {} },
        config: {
          method: 'post',
          url: 'https://rest.test.zuora.com/oauth/token',
          headers: { Authorization: 'Bearer RAW-BEARER' },
          data: 'grant_type=client_credentials&client_id=cid&client_secret=RAW-SECRET',
        },
        request: { _header: 'POST /oauth/token\r\nAuthorization: Bearer RAW-BEARER' },
      });
    })());
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as never);
    await p.parseAsync(['node', 'zdf', '--debug', 'boom']).catch(() => undefined);
    const out = errSpy.mock.calls.map((c) => c.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
    errSpy.mockRestore();
    exitSpy.mockRestore();
    expect(out).toContain('[zdf:debug]');
    expect(out).toContain('status=401');
    expect(out).toContain('request=POST https://rest.test.zuora.com/oauth/token');
    expect(out).not.toMatch(/RAW-BEARER|RAW-SECRET|_header/);
  });
});
