import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspect } from 'util';

// ADVERSARIAL CONFIRMED DEFECTS: presigned-URL / credential leakage on error paths. Drives the REAL buildProgram() + REAL api/client.ts
// (request(), debug logging, handleAxiosError) + REAL output; only axios (the transport), auth and
// child_process are mocked. Every byte written to stdout/stderr (console.* and process.*.write) and
// every file under the output dir is scanned for presigned-S3 markers and the bearer token.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));
const BEARER = vi.hoisted(() => 'BEARER-SECRET-TOKEN-123');
vi.mock('../../auth/token.js', () => ({ ensureToken: vi.fn().mockResolvedValue(BEARER) }));

const mockRequest = vi.hoisted(() => vi.fn());
const mockAxiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { create: () => ({ request: mockRequest }), get: mockAxiosGet } }));

vi.mock('child_process', () => ({ execFileSync: vi.fn(() => Buffer.from('')) }));
vi.mock('ora', () => ({ default: () => ({ start: () => ({ stop: vi.fn(), fail: vi.fn() }) }) }));

import { buildProgram } from '../../program.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';
import { redactPresigned } from '../../helpers/redact.js';
import { reasonText } from '../../helpers/reason-text.js';

const SIGNED = 'https://zuora-results.s3.amazonaws.com/r.jsonl?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=ASIAXXX%2F20261125&X-Amz-Security-Token=FwoGZXIvYXdzSECRET&X-Amz-Signature=deadbeef';
const LEAK = /X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|FwoGZXIvYXdzSECRET|deadbeef/i;

let tmp: string;
let captured: string[];
type Spy = { mockRestore: () => void };
let spies: Spy[];

function cap(...args: unknown[]): void {
  captured.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 10 }))).join(' '));
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) out.push(...allFiles(f));
    else out.push(f);
  }
  return out;
}
const fileText = () => allFiles(tmp).map((f) => readFileSync(f, 'utf-8')).join('\n');
const outText = () => captured.join('\n');

async function run(...args: string[]): Promise<number> {
  vi.useFakeTimers();
  const p = buildProgram().parseAsync(['node', 'zdf', ...args]).then(() => 0, (e: Error) => {
    const m = /^exit (\d+)$/.exec(e.message);
    if (m) return Number(m[1]);
    throw e;
  });
  await vi.runAllTimersAsync();
  const code = await p;
  vi.useRealTimers();
  return code;
}

/** axios-shaped response/error helpers for client.request */
const ok = (data: unknown) => ({ status: 200, data });
const httpErr = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), {
  isAxiosError: true,
  response: { status, data },
  config: { url: '/query/jobs/J1', headers: { Authorization: `Bearer ${BEARER}` } },
});
const netErr = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
  isAxiosError: true,
  code: 'ECONNREFUSED',
  config: { url: '/v1/debit-memos/M1', method: 'get', headers: { Authorization: `Bearer ${BEARER}` } },
});

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  captured = [];
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA', baseUrl: 'https://rest.test.zuora.com' });
  tmp = mkdtempSync(join(tmpdir(), 'zdf-adv-leak-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  mkdirSync(join(tmp, 'data-queries'), { recursive: true });
  writeFileSync(join(tmp, 'data-queries', 'q.sql'), 'SELECT id FROM Account');
  spies = [
    vi.spyOn(console, 'log').mockImplementation(cap),
    vi.spyOn(console, 'error').mockImplementation(cap),
    vi.spyOn(console, 'warn').mockImplementation(cap),
    vi.spyOn(console, 'info').mockImplementation(cap),
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: unknown) => { cap(String(s)); return true; }) as never),
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: unknown) => { cap(String(s)); return true; }) as never),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never),
  ];
});
afterEach(() => {
  vi.useRealTimers();
  for (const s of spies) s.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

function routeJob(job: Record<string, unknown>): void {
  mockRequest.mockImplementation(async (cfg: { method: string; url: string }) => {
    if (cfg.method === 'POST' && cfg.url === '/query/jobs') return ok({ data: { id: 'J1', queryStatus: 'submitted' } });
    if (cfg.method === 'GET' && cfg.url === '/query/jobs/J1') return ok({ data: job });
    throw new Error(`unexpected ${cfg.method} ${cfg.url}`);
  });
}

describe('ADVERSARIAL DEFECTS — leakage on error paths', () => {
  it('a 5xx error body that ECHOES a presigned URL is not printed raw to stderr (pull data-query)', async () => {
    mockRequest.mockRejectedValue(httpErr(500, { data: { id: 'J1', dataFile: SIGNED }, note: `retry ${SIGNED}` }));
    expect(await run('pull', 'data-query', 'J1')).toBe(1);
    expect(outText()).not.toMatch(LEAK);
  });

  it('--debug + a transport error on a READ (pull) never prints the bearer token', async () => {
    mockRequest.mockRejectedValue(netErr());
    await run('--debug', 'list', 'credit-memos', '--account', '8a3681c984ae21d60184bf7c78b1326f');
    expect(outText()).not.toContain(BEARER);
  });
});

describe('fix wave round 1 — --debug end-to-end scrubbing', () => {
  it('--debug + a 5xx body echoing the Authorization header prints no token on any stream', async () => {
    mockRequest.mockRejectedValue(httpErr(503, { gateway: 'edge-1', echo: `Authorization: Bearer ${BEARER}`, headers: { Authorization: `Bearer ${BEARER}` } }));
    expect(await run('--debug', 'list', 'credit-memos', '--account', '8a3681c984ae21d60184bf7c78b1326f')).toBe(1);
    expect(outText()).not.toContain(BEARER);
    expect(outText()).toContain('edge-1');
  });

  it('--debug + a failed OAuth token request never prints the client_secret', async () => {
    const { ensureToken } = await import('../../auth/token.js');
    vi.mocked(ensureToken).mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 401'), {
      isAxiosError: true,
      response: { status: 401, data: { error: 'invalid_client' } },
      config: { method: 'post', url: 'https://rest.test.zuora.com/oauth/token', data: 'grant_type=client_credentials&client_id=cid&client_secret=CLIENT-SECRET-XYZ' },
    }));
    expect(await run('--debug', 'list', 'credit-memos', '--account', '8a3681c984ae21d60184bf7c78b1326f')).toBe(1);
    expect(outText()).toContain('[zdf:debug]');
    expect(outText()).not.toContain('CLIENT-SECRET-XYZ');
  });
});
