import { Command } from 'commander';
import { apiGet } from '../api/client.js';
import { output } from './output.js';
import { runCommand } from './command-runner.js';
import { getMaxItems } from './dependency-graph.js';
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
  credit: { kind: 'credit', listKey: 'creditMemos', dateParam: 'creditMemoDate', numberField: 'number', lastColumn: { header: 'unapplied', field: 'unappliedAmount' } },
  debit: { kind: 'debit', listKey: 'debitMemos', dateParam: 'debitMemoDate', numberField: 'number', lastColumn: { header: 'balance', field: 'balance' } },
};

interface Opts { account?: string; date?: string; sourceId?: string; status?: string }

async function resolveAccountId(key: string): Promise<string> {
  if (HEX32.test(key)) return key;
  const res = await apiGet<{ basicInfo?: { id?: string } }>(`/v1/accounts/${encodeURIComponent(key)}`);
  const id = res?.basicInfo?.id;
  if (!id) throw new Error(`Could not resolve account "${key}" to an id (no basicInfo.id in response).`);
  return id;
}

async function resolveBillRunId(key: string): Promise<string> {
  if (HEX32.test(key)) return key;
  const res = await apiGet<{ id?: string }>(`/v1/bill-runs/${encodeURIComponent(key)}`);
  if (!res?.id) throw new Error(`Could not resolve bill run "${key}" to an id.`);
  return res.id;
}

const cell = (v: unknown): string => (v === undefined || v === null ? '-' : String(v));

async function listMemos(k: MemoKind, opts: Opts): Promise<void> {
  if (!opts.account) throw new Error(`list ${k.kind}-memos requires --account <account number or id>.`);
  if (opts.date !== undefined && !DATE.test(opts.date)) {
    throw new Error(`Invalid --date "${opts.date}": expected yyyy-mm-dd.`);
  }
  const accountId = await resolveAccountId(opts.account);
  const sourceId = opts.sourceId ? await resolveBillRunId(opts.sourceId) : undefined;

  const max = getMaxItems();
  const memos: Rec[] = [];
  let scanned = 0;
  let truncated = false;
  let url: string | undefined =
    `/v1/${k.kind}-memos?accountId=${encodeURIComponent(accountId)}` +
    (opts.date ? `&${k.dateParam}=${encodeURIComponent(opts.date)}` : '') +
    '&pageSize=40';
  const seen = new Set<string>();
  while (url) {
    seen.add(url);
    const res: Rec = await apiGet<Rec>(url);
    // Zuora's list key casing is not uniform (e.g. `debitmemos`); match case-insensitively.
    // Task 13 verifies the real casing live.
    const wanted = k.listKey.toLowerCase();
    const key = Object.keys(res).find((x) => x.toLowerCase() === wanted);
    const page = (key ? (res[key] as Rec[] | undefined) : undefined) ?? [];
    for (const m of page) {
      if (scanned >= max) { truncated = true; break; }
      scanned += 1;
      if (sourceId && m['sourceId'] !== sourceId) continue;
      if (opts.status && m['status'] !== opts.status) continue;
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
    .option('--source-id <id>', 'only memos created from this bill run (number or id)')
    .option('--status <status>', 'only memos with this status')
    .action((opts: Opts) => runCommand(program, async () => { await listMemos(k, opts); })());
}
