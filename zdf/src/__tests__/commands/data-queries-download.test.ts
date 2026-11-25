import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockGet = vi.hoisted(() => vi.fn());
const mockPost = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ apiGet: mockGet, apiPost: mockPost, apiDelete: vi.fn(), apiQuery: vi.fn(), setDebug: vi.fn(), setZuoraVersion: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000 }));

const mockAxiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get: mockAxiosGet } }));

const mockExec = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFileSync: mockExec }));

vi.mock('ora', () => ({ default: () => ({ start: () => ({ stop: vi.fn(), fail: vi.fn() }) }) }));

import { register } from '../../commands/data-queries.js';

const SIGNED = 'https://zuora-s3.example/result.jsonl?X-Amz-Signature=SIG123&X-Amz-Security-Token=TOK456&X-Amz-Credential=CRED';

function makeProgram() {
  const p = new Command();
  p.option('--debug');
  register(p);
  return p;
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

let tmp: string;
beforeEach(() => {
  vi.clearAllMocks();
  tmp = mkdtempSync(join(tmpdir(), 'zdf-dq-'));
  process.env.ZDF_OUTPUT_DIR = tmp;
  mkdirSync(join(tmp, 'data-queries'), { recursive: true });
  writeFileSync(join(tmp, 'data-queries', 'q.sql'), 'SELECT id FROM Account');
  mockExec.mockImplementation(() => Buffer.from(''));
});
afterEach(() => {
  delete process.env.ZDF_OUTPUT_DIR;
  rmSync(tmp, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function run(args: string[]) {
  vi.useFakeTimers();
  const p = makeProgram().parseAsync(['node', 'zdf', ...args]);
  const settled = p.then(() => null, (e) => e);
  await vi.runAllTimersAsync();
  return settled;
}

describe('create data-query download (AC-7)', () => {
  it('downloads without Authorization, writes jsonl, prints row count, persists no presigned data', async () => {
    mockPost.mockResolvedValue({ data: { id: 'job-1' } });
    mockGet.mockResolvedValue({ data: { id: 'job-1', queryStatus: 'completed', dataFile: SIGNED, outputRows: 2 } });
    mockAxiosGet.mockResolvedValue({ data: '{"id":"a"}\n{"id":"b"}\n' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const err = await run(['create', 'data-query', 'q']);
    expect(err).toBeNull();

    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    const [url, cfg] = mockAxiosGet.mock.calls[0];
    expect(url).toBe(SIGNED);
    expect(JSON.stringify(cfg?.headers ?? {})).not.toMatch(/authorization/i);
    expect(cfg.responseType).toBe('text');

    expect(readFileSync(join(tmp, 'data-queries', 'job-1.jsonl'), 'utf-8')).toBe('{"id":"a"}\n{"id":"b"}\n');
    const job = JSON.parse(readFileSync(join(tmp, 'data-queries', 'job-1.json'), 'utf-8'));
    expect(job.dataFile).toBe('<redacted>');
    for (const f of allFiles(tmp)) {
      if (f.endsWith('.jsonl')) continue;
      expect(readFileSync(f, 'utf-8')).not.toMatch(/X-Amz-(Signature|Security-Token)/i);
    }
    const printed = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(printed).toMatch(/2 rows/);
    expect(printed).not.toMatch(/X-Amz/i);
  });

  it('CSV format: sends outputFormat CSV, writes .csv, row count excludes header', async () => {
    mockPost.mockResolvedValue({ data: { id: 'job-2' } });
    mockGet.mockResolvedValue({ data: { id: 'job-2', queryStatus: 'completed', dataFile: SIGNED } });
    mockAxiosGet.mockResolvedValue({ data: 'id,name\n1,a\n2,b\n3,c\n' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await run(['create', 'data-query', 'q', '--format', 'CSV'])).toBeNull();
    expect(mockPost.mock.calls[0][1].outputFormat).toBe('CSV');
    expect(readFileSync(join(tmp, 'data-queries', 'job-2.csv'), 'utf-8')).toContain('1,a');
    expect(logSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/3 rows/);
  });

  it('failed job: prints errorMessage and rejects (non-zero exit)', async () => {
    mockPost.mockResolvedValue({ data: { id: 'job-3' } });
    mockGet.mockResolvedValue({ data: { id: 'job-3', queryStatus: 'failed', errorMessage: "Column 'ci.skuname' cannot be resolved" } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await run(['create', 'data-query', 'q']);
    expect(err).toBeTruthy();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain("Column 'ci.skuname' cannot be resolved");
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('failed job without errorMessage in poll: falls back to a fresh GET', async () => {
    mockPost.mockResolvedValue({ data: { id: 'job-4' } });
    mockGet
      .mockResolvedValueOnce({ data: { id: 'job-4', queryStatus: 'failed' } })
      .mockResolvedValueOnce({ data: { id: 'job-4', queryStatus: 'failed', errorMessage: 'bad timestamp compare' } });
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await run(['create', 'data-query', 'q']);
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('bad timestamp compare');
  });

  it('rejects non-SELECT SQL before any HTTP call', async () => {
    writeFileSync(join(tmp, 'data-queries', 'bad.sql'), '-- c\n  INSERT INTO x VALUES (1)');
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await run(['create', 'data-query', 'bad']);
    expect(err).toBeTruthy();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('accepts WITH ... SELECT and comments before SELECT', async () => {
    writeFileSync(join(tmp, 'data-queries', 'w.sql'), '/* hi */\n-- x\nwith t as (select 1) select * from t');
    mockPost.mockResolvedValue({ data: { id: 'job-5' } });
    mockGet.mockResolvedValue({ data: { id: 'job-5', queryStatus: 'completed', dataFile: SIGNED } });
    mockAxiosGet.mockResolvedValue({ data: '{"a":1}\n' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['create', 'data-query', 'w'])).toBeNull();
    expect(mockPost).toHaveBeenCalled();
  });

  it('warns when the output path is not git-ignored (exit 1), silent when git is unavailable', async () => {
    mockPost.mockResolvedValue({ data: { id: 'job-6' } });
    mockGet.mockResolvedValue({ data: { id: 'job-6', queryStatus: 'completed', dataFile: SIGNED } });
    mockAxiosGet.mockResolvedValue({ data: '{"a":1}\n' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mockExec.mockImplementation(() => { throw Object.assign(new Error('x'), { status: 1 }); });
    await run(['create', 'data-query', 'q']);
    expect(warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/not git-ignored/);

    warnSpy.mockClear();
    mockExec.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    await run(['create', 'data-query', 'q']);
    expect(warnSpy).not.toHaveBeenCalled();
    mockExec.mockImplementation(() => { throw Object.assign(new Error('not a repo'), { status: 128 }); });
    await run(['create', 'data-query', 'q']);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('download hardening (fix round 1)', () => {
  const setup = () => {
    mockPost.mockResolvedValue({ data: { id: 'job-7' } });
    mockGet.mockResolvedValue({ data: { id: 'job-7', queryStatus: 'completed', dataFile: SIGNED } });
  };

  it('passes size bounds and a 2xx validateStatus to axios', async () => {
    setup();
    mockAxiosGet.mockResolvedValue({ data: '{"a":1}\n' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await run(['create', 'data-query', 'q']);
    const cfg = mockAxiosGet.mock.calls[0][1];
    expect(cfg.maxContentLength).toBe(500 * 1024 * 1024);
    expect(cfg.maxBodyLength).toBe(500 * 1024 * 1024);
    expect(cfg.validateStatus(403)).toBe(false);
    expect(cfg.validateStatus(200)).toBe(true);
  });

  it('failed download (AxiosError holding presigned URL) is sanitized, incl. --debug output', async () => {
    setup();
    mockAxiosGet.mockRejectedValue(Object.assign(new Error(`Request failed for ${SIGNED}`), {
      response: { status: 403 }, config: { url: SIGNED },
    }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await run(['--debug', 'create', 'data-query', 'q']);
    expect(err).toBeTruthy();
    const text = errSpy.mock.calls.map((c) => c.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : JSON.stringify(x))).join(' ')).join('\n');
    expect(text).toContain('Data query result download failed: 403');
    expect(text).not.toMatch(/X-Amz-/i);
  });

  it('empty result still writes the file but warns instead of succeeding', async () => {
    setup();
    mockAxiosGet.mockResolvedValue({ data: '' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await run(['create', 'data-query', 'q'])).toBeNull();
    expect(readFileSync(join(tmp, 'data-queries', 'job-7.jsonl'), 'utf-8')).toBe('');
    expect(warnSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/0 rows/);
    expect(logSpy.mock.calls.map((c) => c.join(' ')).join('\n')).not.toMatch(/completed: 0 rows/);
  });
});

describe('pull data-query redaction', () => {
  it('redacts dataFile and X-Amz- strings before writing', async () => {
    mockGet.mockResolvedValue({ data: { id: 'job-9', queryStatus: 'completed', dataFile: SIGNED, note: SIGNED } });
    expect(await run(['pull', 'data-query', 'job-9'])).toBeNull();
    const txt = readFileSync(join(tmp, 'data-queries', 'job-9.json'), 'utf-8');
    expect(txt).not.toMatch(/X-Amz/i);
    expect(JSON.parse(txt).data.dataFile).toBe('<redacted>');
  });
});
