import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// ADVERSARIAL: `create debit-memo|credit-memo <name> --account <key>` driven through the REAL
// buildProgram() + runCommand + memo-standalone + file-io + env-map against a real temp dir. Only the
// network verbs (apiGet/apiPost), the active-env selector and the output sink are mocked; the
// client's version helpers (setZuoraVersion / zuoraVersionAtLeast) are the REAL ones so the
// charge-shape mapping is exercised end to end.

const mockGetActiveEnv = vi.hoisted(() => vi.fn());
vi.mock('../../auth/config.js', () => ({ getActiveEnv: mockGetActiveEnv }));

const mockApiGet = vi.hoisted(() => vi.fn());
const mockApiPost = vi.hoisted(() => vi.fn());
const mockApiPut = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client.js')>();
  return { ...actual, apiGet: mockApiGet, apiPost: mockApiPost, apiPut: mockApiPut, apiDelete: vi.fn(), apiQuery: vi.fn().mockResolvedValue([]) };
});

const mockOutput = vi.hoisted(() => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock('../../helpers/output.js', () => ({ output: mockOutput }));

import { buildProgram } from '../../program.js';
import { setZuoraVersion } from '../../api/client.js';
import { resetInvokedCommand } from '../../helpers/command-policy.js';

const ACCT = '8a3681c984ae21d60184bf7c78b1326f';
type Kind = 'debit-memo' | 'credit-memo';
const KINDS: Kind[] = ['debit-memo', 'credit-memo'];

let tmpDir: string;
type Spy = { mock: { calls: unknown[][] }; mockRestore: () => void };
let exitSpy: Spy;

async function run(...args: string[]): Promise<number> {
  try {
    await buildProgram().parseAsync(['node', 'zdf', ...args]);
    return 0;
  } catch (e) {
    const m = /^exit (\d+)$/.exec((e as Error).message);
    if (m) return Number(m[1]);
    throw e;
  }
}
const errText = () => mockOutput.error.mock.calls.map((c) => String(c[0])).join('\n');
const warnText = () => mockOutput.warn.mock.calls.map((c) => String(c[0])).join('\n');

function bodyFile(content: unknown, raw = false): string {
  const p = join(tmpDir, `body-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, raw ? String(content) : JSON.stringify(content, null, 2));
  return p;
}

function routeOk(kind: Kind, readBack: Record<string, unknown> = {}): void {
  mockApiPost.mockResolvedValue({ success: true, id: 'new-1', number: 'MEMO-9' });
  mockApiGet.mockImplementation(async (url: string) => {
    if (url === `/v1/${kind}s/new-1`) return { success: true, id: 'new-1', number: 'MEMO-9', status: 'Draft', autoPay: false, ...readBack };
    if (url === `/v1/${kind}s/new-1/items`) return { success: true, items: [] };
    throw new Error(`unexpected GET ${url}`);
  });
}

const good = (extra: Record<string, unknown> = {}) => ({
  accountId: ACCT,
  reasonCode: 'Correcting invoice error',
  comment: 'FINT-17214',
  charges: [{ productRatePlanChargeId: 'prpc-1', amount: 86.67, serviceStartDate: '2026-11-30' }],
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetInvokedCommand();
  setZuoraVersion(undefined);
  delete process.env.ZDF_ZUORA_VERSION;
  mockGetActiveEnv.mockReturnValue({ isProduction: false, name: 'intQA' });
  tmpDir = mkdtempSync(join(tmpdir(), 'zdf-adv-standalone-'));
  process.env.ZDF_OUTPUT_DIR = tmpDir;
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.ZDF_OUTPUT_DIR;
  setZuoraVersion(undefined);
  try { chmodSync(tmpDir, 0o755); } catch { /* ignore */ }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe.each(KINDS)('ADVERSARIAL standalone create %s — hostile bodies never reach the network', (kind) => {
  const hostile: Array<[string, unknown]> = [
    ['taxItems nested 4 deep inside a charge extra object', good({ charges: [{ productRatePlanChargeId: 'p', amount: 1, x: { y: [{ z: { taxItems: [] } }] } }] })],
    ['taxAutoCalculation:false at top level (presence alone)', good({ taxAutoCalculation: false })],
    ['taxItems inside a customFields object (not a __c key)', good({ customFields: { taxItems: [{ amount: 0 }] } })],
    ['taxItems inside an array of arrays', good({ extra: [[[{ taxItems: null }]]] })],
    ['taxItems inside a charge', good({ charges: [{ productRatePlanChargeId: 'p', amount: 1, taxItems: [] }] })],
    ['items[] array (invoice-scoped shape)', good({ items: [] })],
    ['invoiceItems[]', good({ invoiceItems: [] })],
    ['debitMemoItems[]', good({ debitMemoItems: [] })],
    ['creditMemoItems[]', good({ creditMemoItems: [] })],
    ['read-only id (pulled memo)', good({ id: 'x' })],
    ['read-only number', good({ number: 'DM-1' })],
    ['read-only status', good({ status: 'Draft' })],
    ['read-only balance', good({ balance: 0 })],
    ['autoPost "true" (string)', good({ autoPost: 'true' })],
    ['autoPost 1', good({ autoPost: 1 })],
    ['autoPost null', good({ autoPost: null })],
    ['autoPost "false" (string)', good({ autoPost: 'false' })],
    ['autoPost true without --post', good({ autoPost: true })],
    ['charges missing', { accountId: ACCT }],
    ['charges empty', good({ charges: [] })],
    ['charges an object, not an array', good({ charges: { productRatePlanChargeId: 'p', amount: 1 } })],
    ['charges [null]', good({ charges: [null] })],
    ['charges ["x"]', good({ charges: ['x'] })],
    ['charges [[...]] (array line)', good({ charges: [[{ productRatePlanChargeId: 'p', amount: 1 }]] })],
    ['amount 0', good({ charges: [{ productRatePlanChargeId: 'p', amount: 0 }] })],
    ['amount -0.01', good({ charges: [{ productRatePlanChargeId: 'p', amount: -0.01 }] })],
    ['amount "86.67" (string)', good({ charges: [{ productRatePlanChargeId: 'p', amount: '86.67' }] })],
    ['amount null', good({ charges: [{ productRatePlanChargeId: 'p', amount: null }] })],
    ['amount missing', good({ charges: [{ productRatePlanChargeId: 'p' }] })],
    ['amount true', good({ charges: [{ productRatePlanChargeId: 'p', amount: true }] })],
    ['both shapes on one line', good({ charges: [{ productRatePlanChargeId: 'p', memoItemAmount: 1 }] })],
    ['both shapes (chargeId + amount)', good({ charges: [{ chargeId: 'p', amount: 1 }] })],
    ['neither shape (lower-cased keys)', good({ charges: [{ productrateplanchargeid: 'p', Amount: 1 }] })],
    ['blank charge id', good({ charges: [{ productRatePlanChargeId: '   ', amount: 1 }] })],
    ['numeric charge id', good({ charges: [{ productRatePlanChargeId: 123, amount: 1 }] })],
    ['second line bad, first good', good({ charges: [{ productRatePlanChargeId: 'p', amount: 1 }, { productRatePlanChargeId: 'p', amount: -5 }] })],
    ['body accountId of ANOTHER account', good({ accountId: 'ffffffffffffffffffffffffffffffff' })],
  ];

  it.each(hostile)('%s → exit 1, zero POST', async (_label, body) => {
    const code = await run('create', kind, 'adv', '--account', ACCT, '-f', bodyFile(body));
    expect(code).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockApiGet).not.toHaveBeenCalled();
    expect(mockOutput.error).toHaveBeenCalled();
  });

  it('Infinity (JSON 1e400) and huge exponent amounts are rejected pre-network', async () => {
    const f = bodyFile(`{"accountId":"${ACCT}","charges":[{"productRatePlanChargeId":"p","amount":1e400}]}`, true);
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    const f2 = bodyFile(`{"accountId":"${ACCT}","charges":[{"productRatePlanChargeId":"p","amount":-1e400}]}`, true);
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f2)).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('taxItems hidden under an own "__proto__" JSON key is still found (raw JSON text)', async () => {
    const f = bodyFile(`{"accountId":"${ACCT}","__proto__":{"taxItems":[]},"charges":[{"productRatePlanChargeId":"p","amount":1}]}`, true);
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(errText()).toMatch(/__proto__\.taxItems/);
  });

  it('a "__proto__": {"autoPost": true} JSON key does not pollute the prototype nor turn autoPost on', async () => {
    routeOk(kind);
    const f = bodyFile(`{"accountId":"${ACCT}","__proto__":{"autoPost":true,"autoPay":true},"constructor":{"prototype":{"autoPost":true}},"charges":[{"productRatePlanChargeId":"p","amount":1}]}`, true);
    await run('create', kind, 'adv', '--account', ACCT, '-f', f);
    expect(({} as Record<string, unknown>)['autoPost']).toBeUndefined();
    expect(({} as Record<string, unknown>)['autoPay']).toBeUndefined();
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    const sent = mockApiPost.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sent, 'autoPost')).toBe(true);
    expect(sent['autoPost']).toBe(false);
    if (kind === 'debit-memo') expect(sent['autoPay']).toBe(false);
  });

  it('--account blank / whitespace → exit 1, zero POST', async () => {
    expect(await run('create', kind, 'adv', '--account', '   ', '-f', bodyFile(good()))).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('account number conflict (body A-2 vs --account A-1) → exit 1; case-variant number is treated as a conflict (fail-closed)', async () => {
    expect(await run('create', kind, 'adv', '--account', 'A-1', '-f', bodyFile({ ...good(), accountId: undefined, accountNumber: 'A-2' }))).toBe(1);
    expect(await run('create', kind, 'adv', '--account', 'A-1', '-f', bodyFile({ ...good(), accountId: undefined, accountNumber: 'a-1' }))).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('accountId case/whitespace variants of the SAME id are accepted and exactly ONE account field is sent', async () => {
    routeOk(kind);
    const code = await run('create', kind, 'adv', '--account', `  ${ACCT.toUpperCase()} `, '-f', bodyFile({ ...good(), accountId: ` ${ACCT} `, accountNumber: 'A-1' }));
    expect(code).toBe(0);
    const sent = mockApiPost.mock.calls[0][1] as Record<string, unknown>;
    expect(sent['accountId']).toBe(ACCT.toUpperCase());
    expect('accountNumber' in sent).toBe(false);
  });

  it('-f edge cases fail pre-network: missing file, a directory, invalid JSON, array/string/null JSON', async () => {
    const dir = join(tmpDir, 'adir.json');
    mkdirSync(dir);
    const cases = [
      join(tmpDir, 'nope.json'),
      dir,
      bodyFile('{"accountId":', true),
      bodyFile('[]', true),
      bodyFile('"x"', true),
      bodyFile('null', true),
      bodyFile('', true),
    ];
    for (const f of cases) {
      expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    }
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'intQA'],
    ['an entry without id', { intQA: { key: null } }],
    ['an entry for another env only', { Production: { id: 'p-1', key: 'DM-P' } }],
  ])('_zdf as %s: create proceeds, _zdf never sent to Zuora', async (_l, zdf) => {
    routeOk(kind);
    const code = await run('create', kind, 'adv', '--account', ACCT, '-f', bodyFile({ ...good(), _zdf: zdf }));
    expect(code).toBe(0);
    const sent = mockApiPost.mock.calls[0][1] as Record<string, unknown>;
    expect('_zdf' in sent).toBe(false);
    expect(JSON.stringify(sent)).not.toContain('_zdf');
  });

  it('duplicate re-run guard: second run with the same -f file makes NO second POST (no override flag)', async () => {
    routeOk(kind);
    const f = bodyFile(good());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(0);
    const rec = JSON.parse(readFileSync(f, 'utf-8')) as Record<string, unknown>;
    expect(rec['_zdf']).toEqual({ intQA: { id: 'new-1', key: 'MEMO-9' } });
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(await run('--force', 'create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(errText()).toMatch(/already created in intQA/);
  });

  it('duplicate guard also covers the default file (no -f): the file is renamed and a re-run cannot POST again', async () => {
    routeOk(kind);
    const dir = join(tmpDir, `${kind}s`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'adv.json'), JSON.stringify(good()));
    expect(await run('create', kind, 'adv', '--account', ACCT)).toBe(0);
    expect(await run('create', kind, 'adv', '--account', ACCT)).toBe(1);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('unwritable -f: memo is created once, the user is told to add _zdf by hand, exit 0 (no throw after the money moved)', async () => {
    routeOk(kind);
    const f = bodyFile(good());
    chmodSync(f, 0o444);
    const code = await run('create', kind, 'adv', '--account', ACCT, '-f', f);
    chmodSync(f, 0o644);
    expect(code).toBe(0);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
    expect(warnText()).toMatch(/was created, but recording _zdf\.intQA locally failed/);
    expect(warnText()).toContain('"id": "new-1"');
  });

  it('POST success:false → exit 1 and NO _zdf recorded (so a fixed re-run is not blocked)', async () => {
    mockApiPost.mockResolvedValue({ success: false, reasons: [{ code: 1, message: 'bad charge' }] });
    const f = bodyFile(good());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(JSON.parse(readFileSync(f, 'utf-8'))['_zdf']).toBeUndefined();
    expect(errText()).toMatch(/bad charge/);
  });

  it('POST success but no id → exit 1 telling the user to check before retrying', async () => {
    mockApiPost.mockResolvedValue({ success: true });
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', bodyFile(good()))).toBe(1);
    expect(errText()).toMatch(/before retrying/);
  });

  it('read-back failure (plain object throw) → exit 1 "WAS created … Do NOT re-run", _zdf still recorded so a re-run is refused; never [object Object]', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'new-1', number: 'MEMO-9' });
    mockApiGet.mockRejectedValue({ statusCode: 503, message: 'busy', errors: [{ code: 'X', message: 'later' }] });
    const f = bodyFile(good());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(errText()).toMatch(/WAS created/);
    expect(errText()).toMatch(/Do NOT re-run/);
    expect(errText()).not.toContain('[object Object]');
    expect(JSON.parse(readFileSync(f, 'utf-8'))['_zdf']).toEqual({ intQA: { id: 'new-1', key: 'MEMO-9' } });
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('POST network failure (non-object throw) → exit 1, readable, no _zdf', async () => {
    mockApiPost.mockRejectedValue('socket hang up');
    const f = bodyFile(good());
    expect(await run('create', kind, 'adv', '--account', ACCT, '-f', f)).toBe(1);
    expect(errText()).toContain('socket hang up');
    expect(JSON.parse(readFileSync(f, 'utf-8'))['_zdf']).toBeUndefined();
  });

  it('reasonCode / comment / custom fields pass through; Draft by default', async () => {
    routeOk(kind);
    await run('create', kind, 'adv', '--account', ACCT, '-f', bodyFile(good({ Region__c: 'US' })));
    const sent = mockApiPost.mock.calls[0][1] as Record<string, unknown>;
    expect(mockApiPost.mock.calls[0][0]).toBe(`/v1/${kind}s`);
    expect(sent['reasonCode']).toBe('Correcting invoice error');
    expect(sent['comment']).toBe('FINT-17214');
    expect(sent['Region__c']).toBe('US');
    expect(sent['autoPost']).toBe(false);
  });
});

describe('ADVERSARIAL standalone create — charge shape vs --zuora-version (real client version helpers)', () => {
  const line = { productRatePlanChargeId: 'prpc-1', amount: 86.67, description: 'keep me' };

  it.each([
    [[], 'old'],
    [['--zuora-version', '330.0'], 'new'],
    [['--zuora-version', '330'], 'new'],
    [['--zuora-version', '331.5'], 'new'],
    // Live intQA (task 13 F3): versions other than unset / >= 330 are unverified → sent as written.
    [['--zuora-version', '329.0'], 'as-written'],
    [['--zuora-version', 'abc'], 'as-written'],
  ])('%j → %s shape, other line keys untouched', async (flags, shape) => {
    routeOk('debit-memo');
    const code = await run(...(flags as string[]), 'create', 'debit-memo', 'adv', '--account', ACCT, '-f', bodyFile({ accountId: ACCT, charges: [line] }));
    expect(code).toBe(0);
    const c = (mockApiPost.mock.calls[0][1] as { charges: Record<string, unknown>[] }).charges[0];
    if (shape === 'new' || shape === 'as-written') expect(c).toEqual({ productRatePlanChargeId: 'prpc-1', amount: 86.67, description: 'keep me' });
    else expect(c).toEqual({ chargeId: 'prpc-1', memoItemAmount: 86.67, description: 'keep me' });
    expect(/charge field names for this version are not verified/.test(warnText())).toBe(shape === 'as-written');
  });

  it('old-shape input is mapped to the new shape under 330.0 (both directions)', async () => {
    routeOk('credit-memo');
    await run('--zuora-version', '330.0', 'create', 'credit-memo', 'adv', '--account', ACCT, '-f', bodyFile({ accountId: ACCT, charges: [{ chargeId: 'c', memoItemAmount: 5 }] }));
    expect((mockApiPost.mock.calls[0][1] as { charges: unknown[] }).charges[0]).toEqual({ productRatePlanChargeId: 'c', amount: 5 });
  });

  it('a 330 run followed in-process by a bare run reverts to the OLD shape (no version leak)', async () => {
    routeOk('debit-memo');
    await run('--zuora-version', '330.0', 'create', 'debit-memo', 'a1', '--account', ACCT, '-f', bodyFile({ accountId: ACCT, charges: [line] }));
    await run('create', 'debit-memo', 'a2', '--account', ACCT, '-f', bodyFile({ accountId: ACCT, charges: [line] }));
    expect((mockApiPost.mock.calls[0][1] as { charges: Record<string, unknown>[] }).charges[0]).toHaveProperty('productRatePlanChargeId');
    expect((mockApiPost.mock.calls[1][1] as { charges: Record<string, unknown>[] }).charges[0]).toHaveProperty('chargeId');
  });
});

describe('ADVERSARIAL standalone create — autoPost / autoPay', () => {
  it('debit memo: autoPay false sent explicitly by default; body autoPay:true without --auto-pay refused', async () => {
    routeOk('debit-memo');
    await run('create', 'debit-memo', 'a', '--account', ACCT, '-f', bodyFile(good()));
    expect((mockApiPost.mock.calls[0][1] as Record<string, unknown>)['autoPay']).toBe(false);
    expect(await run('create', 'debit-memo', 'b', '--account', ACCT, '-f', bodyFile(good({ autoPay: true })))).toBe(1);
    for (const v of ['true', 1, null, 'false', 0]) {
      expect(await run('create', 'debit-memo', 'c', '--account', ACCT, '--auto-pay', '-f', bodyFile(good({ autoPay: v })))).toBe(1);
    }
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  });

  it('debit memo: --auto-pay with body autoPay:false → true (flag forces), warning printed', async () => {
    routeOk('debit-memo', { autoPay: true });
    await run('create', 'debit-memo', 'a', '--account', ACCT, '--auto-pay', '-f', bodyFile(good({ autoPay: false })));
    expect((mockApiPost.mock.calls[0][1] as Record<string, unknown>)['autoPay']).toBe(true);
    expect(warnText()).toMatch(/autoPay: true/);
  });

  it('debit memo: tenant read-back autoPay:true while false was requested → MISMATCH warning naming the card-charge risk', async () => {
    routeOk('debit-memo', { autoPay: true });
    expect(await run('create', 'debit-memo', 'a', '--account', ACCT, '-f', bodyFile(good()))).toBe(0);
    expect(warnText()).toMatch(/autoPay MISMATCH/);
    expect(warnText()).toMatch(/charge the customer/);
  });

  it('debit memo: read-back without autoPay → "Could not confirm autoPay" warning', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'new-1', number: 'MEMO-9' });
    mockApiGet.mockImplementation(async (url: string) => (url.endsWith('/items') ? { items: [] } : { id: 'new-1', number: 'MEMO-9', status: 'Draft' }));
    await run('create', 'debit-memo', 'a', '--account', ACCT, '-f', bodyFile(good()));
    expect(warnText()).toMatch(/Could not confirm autoPay/);
  });

  it('--post is required for autoPost true and prints the irreversibility warning', async () => {
    routeOk('credit-memo', { status: 'Posted' });
    await run('create', 'credit-memo', 'a', '--account', ACCT, '--post', '-f', bodyFile(good({ autoPost: true })));
    expect((mockApiPost.mock.calls[0][1] as Record<string, unknown>)['autoPost']).toBe(true);
    expect(warnText()).toMatch(/created POSTED/);
  });

  it('flag matrix: --invoice+--account, --invoice --post, --invoice --auto-pay, credit --auto-pay, neither → all exit 1, zero network', async () => {
    const f = bodyFile(good());
    const bad: string[][] = [
      ['create', 'debit-memo', 'a', '--invoice', 'INV1', '--account', ACCT, '-f', f],
      ['create', 'debit-memo', 'a', '--invoice', 'INV1', '--post', '-f', f],
      ['create', 'debit-memo', 'a', '--invoice', 'INV1', '--auto-pay', '-f', f],
      ['create', 'credit-memo', 'a', '--account', ACCT, '--auto-pay', '-f', f],
      ['create', 'credit-memo', 'a', '--invoice', 'INV1', '--auto-pay', '-f', f],
      ['create', 'debit-memo', 'a', '-f', f],
      ['create', 'credit-memo', 'a', '--post', '-f', f],
    ];
    for (const argv of bad) expect(await run(...argv)).toBe(1);
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockApiGet).not.toHaveBeenCalled();
  });
});

describe('ADVERSARIAL standalone create — tax-line display never prints [object Object]', () => {
  it('weird taxation-item values render without [object Object] crashes; tax-line fetch failure is only a warning', async () => {
    mockApiPost.mockResolvedValue({ success: true, id: 'new-1', number: 'MEMO-9' });
    mockApiGet.mockImplementation(async (url: string) => {
      if (url === '/v1/debit-memos/new-1') return { id: 'new-1', number: 'MEMO-9', status: 'Draft', autoPay: false, totalAmount: 87.19, taxAmount: 0.52 };
      if (url === '/v1/debit-memos/new-1/items') return { items: [{ id: 'i1' }] };
      if (url === '/v1/debit-memos/new-1/items/i1/taxation-items') throw { statusCode: 500, message: 'tax svc down', errors: [] };
      throw new Error(url);
    });
    const code = await run('create', 'debit-memo', 'a', '--account', ACCT, '-f', bodyFile(good()));
    expect(code).toBe(0);
    expect(warnText()).toMatch(/Could not fetch tax lines: HTTP 500: tax svc down/);
    const all = [...mockOutput.info.mock.calls, ...mockOutput.warn.mock.calls, ...mockOutput.success.mock.calls].map((c) => String(c[0])).join('\n');
    expect(all).not.toContain('[object Object]');
    expect(all).toMatch(/Tax lines: unavailable/);
    expect(existsSync(tmpDir)).toBe(true);
  });
});
