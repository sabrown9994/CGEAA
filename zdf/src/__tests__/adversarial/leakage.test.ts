import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspect } from 'util';

// ADVERSARIAL: presigned-URL / credential leakage. Drives the REAL buildProgram() + REAL api/client.ts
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

describe('ADVERSARIAL presigned-URL leakage — create/pull data-query', () => {
  it('create data-query --debug: no presigned marker in ANY stdout/stderr byte or ANY written file (AC-7.2)', async () => {
    routeJob({ id: 'J1', queryStatus: 'completed', dataFile: SIGNED, outputs: [{ url: SIGNED }], note: `see ${SIGNED}` });
    mockAxiosGet.mockResolvedValue({ data: '{"id":"a"}\n{"id":"b"}\n' });
    expect(await run('--debug', 'create', 'data-query', 'q')).toBe(0);
    expect(outText()).toMatch(/zdf:debug/); // debug really was on
    expect(outText()).not.toMatch(LEAK);
    expect(fileText()).not.toMatch(LEAK);
    expect(readFileSync(join(tmp, 'data-queries', 'J1.jsonl'), 'utf-8')).toBe('{"id":"a"}\n{"id":"b"}\n');
  });

  it('the S3 download never carries the bearer token and the URL is used only for the GET', async () => {
    routeJob({ id: 'J1', queryStatus: 'completed', dataFile: SIGNED });
    mockAxiosGet.mockResolvedValue({ data: '' });
    await run('create', 'data-query', 'q');
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    const [url, cfg] = mockAxiosGet.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe(SIGNED);
    expect(JSON.stringify(cfg ?? {})).not.toContain(BEARER);
    expect(JSON.stringify(cfg ?? {})).not.toMatch(/authorization/i);
  });

  it.each([
    ['403 with S3 XML body echoing the signature', () => Object.assign(new Error('Request failed with status code 403'), { isAxiosError: true, response: { status: 403, data: `<Error><Code>SignatureDoesNotMatch</Code><CanonicalQueryString>${SIGNED}</CanonicalQueryString></Error>` }, config: { url: SIGNED } })],
    ['network error carrying config.url', () => Object.assign(new Error(`getaddrinfo ENOTFOUND for ${SIGNED}`), { isAxiosError: true, code: 'ENOTFOUND', config: { url: SIGNED } })],
    ['maxContentLength exceeded', () => Object.assign(new Error('maxContentLength size of 524288000 exceeded'), { code: 'ERR_BAD_RESPONSE', config: { url: SIGNED } })],
    ['a plain string throw containing the URL', () => `failed ${SIGNED}`],
  ])('download failure (%s) with --debug: exit 1, sanitized, nothing leaks', async (_l, mk) => {
    routeJob({ id: 'J1', queryStatus: 'completed', dataFile: SIGNED });
    mockAxiosGet.mockRejectedValue(mk());
    expect(await run('--debug', 'create', 'data-query', 'q')).toBe(1);
    expect(outText()).toMatch(/Data query result download failed/);
    expect(outText()).not.toMatch(LEAK);
    expect(fileText()).not.toMatch(LEAK);
  });

  it('pull data-query with --debug: nested/array/case-variant presigned strings are redacted on disk and in logs', async () => {
    mockRequest.mockResolvedValue(ok({ data: { id: 'J1', queryStatus: 'completed', dataFile: SIGNED, files: [SIGNED, { u: SIGNED.toLowerCase() }] } }));
    expect(await run('--debug', 'pull', 'data-query', 'J1')).toBe(0);
    expect(fileText()).not.toMatch(LEAK);
    expect(outText()).not.toMatch(LEAK);
    expect(fileText()).toContain('<redacted>');
  });

  it('a FAILED job surfaces errorMessage and exits 1 without leaking (AC-7.4)', async () => {
    routeJob({ id: 'J1', queryStatus: 'failed', errorMessage: 'Column foo not found', dataFile: SIGNED });
    expect(await run('--debug', 'create', 'data-query', 'q')).toBe(1);
    expect(outText()).toMatch(/Column foo not found/);
    expect(outText()).not.toMatch(LEAK);
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('redactPresigned: X-Amz- in any case, at any depth, inside arrays; dataFile key always; input not mutated', () => {
    const input = { a: [{ b: [SIGNED.toUpperCase()] }], dataFile: 'https://plain.example/x', nested: { dataFile: SIGNED }, n: 1, z: null };
    const copy = JSON.parse(JSON.stringify(input));
    const out = redactPresigned(input);
    expect(JSON.stringify(out)).not.toMatch(LEAK);
    expect(out.dataFile).toBe('<redacted>');
    expect(out.nested.dataFile).toBe('<redacted>');
    expect(out.n).toBe(1);
    expect(out.z).toBeNull();
    expect(input).toEqual(copy);
  });
});

describe('ADVERSARIAL credential leakage — error paths through the real client', () => {
  it('reasonText never prints [object Object] for nested causes / circular / weird throws', () => {
    const a = new Error('outer') as Error & { cause?: unknown };
    const b = new Error('inner') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    for (const v of [a, circ, { toString: null }, Object.create(null), Symbol('s'), 10n, () => 1, [{ x: 1 }], { statusCode: 500, message: 'm', errors: [{ code: { c: 1 }, message: { m: 2 } }] }]) {
      expect(reasonText(v)).not.toContain('[object Object]');
    }
  });

  it('--debug + a transport error (no HTTP response) on a memo write never prints the bearer token', async () => {
    mockRequest.mockImplementation(async (cfg: { method: string }) => {
      if (cfg.method === 'GET') return ok({ id: 'M1', status: 'Draft' });
      throw netErr();
    });
    expect(await run('--debug', 'post', 'debit-memo', 'M1')).toBe(1);
    expect(outText()).toMatch(/may have been recorded/);
    expect(outText()).not.toContain(BEARER);
  });

  it('--debug request logging never prints the Authorization header', async () => {
    mockRequest.mockResolvedValue(ok({ id: 'M1', status: 'Posted' }));
    await run('--debug', 'post', 'credit-memo', 'M1');
    expect(outText()).toMatch(/zdf:debug/);
    expect(outText()).not.toContain(BEARER);
  });
});
