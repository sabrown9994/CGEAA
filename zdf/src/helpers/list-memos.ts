import { Command } from 'commander';
import { apiGet } from '../api/client.js';
import { output } from './output.js';
import { runCommand } from './command-runner.js';
import { getMaxItems } from './dependency-graph.js';
import { listByKey } from './list-shape.js';
import { getOrCreate } from './upsert-command.js';

type Rec = Record<string, unknown>;
const HEX32 = /^[0-9a-f]{32}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

interface MemoKind {
  /** 'credit' | 'debit' */
  kind: 'credit' | 'debit';
  listKey: string; // response array key
  dateParam: string;
  numberField: string;
  lastColumn: { header: string; field: string };
}

const KINDS: Record<'credit' | 'debit', MemoKind> = {
  credit: { kind: 'credit', listKey: 'creditmemos', dateParam: 'creditMemoDate', numberField: 'number', lastColumn: { header: 'unapplied', field: 'unappliedAmount' } },
  debit: { kind: 'debit', listKey: 'debitmemos', dateParam: 'debitMemoDate', numberField: 'number', lastColumn: { header: 'balance', field: 'balance' } },
};

interface Opts { account?: string; date?: string; sourceId?: string; status?: string }

async function resolveAccountId(key: string): Promise<string> {
  if (HEX32.test(key)) return key;
  const res = await apiGet<{ basicInfo?: { id?: string } }>(`/v1/accounts/${encodeURIComponent(key)}`);
  const id = res?.basicInfo?.id;
  if (!id) throw new Error(`Could not resolve account "${key}" to an id (no basicInfo.id in response).`);
  return id;
}

/**
 * The bill-run NUMBER to match memos against. Live intQA (task 13): memos store the bill-run
 * NUMBER (e.g. `BR-00005236`) in `sourceId`, and `GET /v1/bill-runs/{number}` fails (50000040) while
 * `GET /v1/bill-runs/{id}` works. So a value that is not 32-hex IS the number (no lookup); a 32-hex
 * id is resolved to its `billRunNumber`.
 */
async function resolveBillRunNumber(key: string): Promise<string> {
  if (!HEX32.test(key)) return key;
  const res = await apiGet<{ success?: boolean; billRunNumber?: unknown }>(`/v1/bill-runs/${encodeURIComponent(key)}`);
  const num = res?.success === false ? undefined : res?.billRunNumber;
  if (typeof num !== 'string' || !num) {
    throw new Error(`Could not resolve bill run "${key}" to a bill-run number (GET /v1/bill-runs/${key} returned none).`);
  }
  return num;
}

/** Debit memos carry no `sourceId`/bill-run link on this tenant (verified live, task 13), and the
 * list endpoint rejects `?sourceId=` (50000020) — so a bill-run filter can never be correct. */
export const DEBIT_SOURCE_ID_UNSUPPORTED =
  'Zuora does not link debit memos to bill runs on this tenant; filter with --account and --date instead.';

const cell = (v: unknown): string => (v === undefined || v === null ? '-' : String(v));

async function listMemos(k: MemoKind, opts: Opts): Promise<void> {
  if (k.kind === 'debit' && opts.sourceId !== undefined) throw new Error(DEBIT_SOURCE_ID_UNSUPPORTED);
  if (!opts.account) throw new Error(`list ${k.kind}-memos requires --account <account number or id>.`);
  if (opts.date !== undefined && !DATE.test(opts.date)) {
    throw new Error(`Invalid --date "${opts.date}": expected yyyy-mm-dd.`);
  }
  const accountId = await resolveAccountId(opts.account);
  const sourceId = opts.sourceId ? await resolveBillRunNumber(opts.sourceId) : undefined;
  const wantStatus = opts.status?.toLowerCase();

  const max = getMaxItems();
  const memos: Rec[] = [];
  let scanned = 0;
  let truncated = false;
  let url: string | undefined =
    `/v1/${k.kind}-memos?accountId=${encodeURIComponent(accountId)}` +
    (opts.date ? `&${k.dateParam}=${encodeURIComponent(opts.date)}` : '') +
    // Credit memos: `sourceId=<bill-run number>` is honoured server-side (verified live); the
    // client-side positive match below stays as the source of truth.
    (sourceId ? `&sourceId=${encodeURIComponent(sourceId)}` : '') +
    '&pageSize=40';
  const seen = new Set<string>();
  while (url) {
    seen.add(url);
    const res: Rec = await apiGet<Rec>(url);
    // Live list keys are lowercase (`creditmemos` / `debitmemos`); matched case-insensitively.
    // A `success:false` envelope throws (listByKey) instead of reading as an empty page.
    const page = listByKey(res, k.listKey, url);
    for (const m of page) {
      if (scanned >= max) { truncated = true; break; }
      scanned += 1;
      if (sourceId && m['sourceId'] !== sourceId) continue;
      if (wantStatus !== undefined && String(m['status'] ?? '').toLowerCase() !== wantStatus) continue;
      memos.push(m);
    }
    if (truncated) break;
    const next = res['nextPage'] as string | undefined;
    if (!next || page.length === 0) break;
    if (scanned >= max) { truncated = true; break; }
    const nextUrl = toRelative(next);
    if (seen.has(nextUrl)) {
      output.warn(`list ${k.kind}-memos: nextPage repeated (${nextUrl}); stopping pagination.`);
      break;
    }
    url = nextUrl;
  }
  if (truncated) {
    output.warn(`list ${k.kind}-memos: stopped after ${max} memos; more may remain. Re-run with --max-items <n> to raise the cap.`);
  }
  console.log(['number', 'status', 'amount', 'taxAmount', k.lastColumn.header].join('\t'));
  for (const m of memos) {
    console.log([cell(m[k.numberField]), cell(m['status']), cell(m['amount']), cell(m['taxAmount']), cell(m[k.lastColumn.field])].join('\t'));
  }
  output.success(`${memos.length} ${k.kind} memo(s).`);
}

/** nextPage may be an absolute URL; apiGet takes a path. */
function toRelative(next: string): string {
  const m = /^https?:\/\/[^/]+(\/.*)$/.exec(next);
  return m ? m[1] : next;
}

export function registerListMemos(program: Command, kind: 'credit' | 'debit'): void {
  const k = KINDS[kind];
  getOrCreate(program, 'list', 'List resources from Zuora')
    .command(`${kind}-memos`)
    .description(`List ${kind} memos for an account (read-only; does not write local files)`)
    .option('--account <key>', 'account number or id (required)')
    .option('--date <yyyy-mm-dd>', `only memos with ${k.dateParam} on this date`)
    .option('--source-id <billRun>', kind === 'credit'
      ? 'only memos created by this bill run (bill-run number, e.g. BR-00005236, or its 32-hex id)'
      : 'not supported: Zuora does not link debit memos to bill runs on this tenant')
    .option('--status <status>', 'only memos with this status (case-insensitive)')
    .action((opts: Opts) => runCommand(program, async () => { await listMemos(k, opts); })());
}
