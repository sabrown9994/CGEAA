import { apiGet, apiQuery } from '../api/client.js';
import { output } from './output.js';
import { reasonText } from './reason-text.js';
import { getMaxItems } from './dependency-graph.js';
import { listByKey } from './list-shape.js';

export type DocRef = { id: string; number: string };
type Rec = Record<string, unknown>;

const TERMINAL = new Set(['completed', 'posted', 'error', 'canceled', 'cancelled']);
const DEFAULT_INTERVAL_MS = 3000;
const DEFAULT_TIMEOUT_MS = 600000;
const MAX_PAGES = 10;

export const isTerminalStatus = (s: unknown): boolean => TERMINAL.has(String(s ?? '').toLowerCase());
const MAX_POLL_FAILURES = 3;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls GET /v1/bill-runs/{id} until a terminal status; on timeout returns the last record with a warning. */
export async function waitForBillRun(
  billRunId: string,
  opts: { intervalMs?: number; timeoutMs?: number; retryDelayMs?: number } = {}
): Promise<Record<string, unknown>> {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  const retryDelayMs = opts.retryDelayMs ?? 1000;
  let last: Rec = {};
  let failures = 0;
  for (;;) {
    try {
      last = (await apiGet<Rec>(`/v1/bill-runs/${encodeURIComponent(billRunId)}`)) ?? {};
      failures = 0;
    } catch (err) {
      failures += 1;
      if (failures > MAX_POLL_FAILURES) {
        const num = last['billRunNumber'] ? ` (${String(last['billRunNumber'])})` : '';
        throw new Error(
          `Lost contact with bill run ${billRunId}${num} after ${failures} consecutive poll failures: ${reasonText(err)}. ` +
          'The bill run was created and is still running or has completed in Zuora; check its status there. ' +
          'Do NOT re-run `create bill-run`.'
        );
      }
      await sleep(retryDelayMs);
      continue;
    }
    if (isTerminalStatus(last['status'])) return last;
    if (Date.now() - started + intervalMs > timeoutMs) {
      output.warn(`Timed out after ${timeoutMs}ms waiting for bill run ${billRunId} (last status: ${String(last['status'] ?? 'unknown')}).`);
      return last;
    }
    await sleep(intervalMs);
  }
}

const toRef = (r: Rec, numberFields: string[]): DocRef => {
  const f = numberFields.find((n) => r[n] !== undefined && r[n] !== null);
  return { id: String(r['id'] ?? r['Id']), number: f ? String(r[f]) : '' };
};

function toRelative(next: string): string {
  const m = /^https?:\/\/[^/]+(\/.*)$/.exec(next);
  return m ? m[1] : next;
}

/**
 * Lists the invoices and credit memos a bill run generated. Throws if a lookup fails — including an
 * HTTP-200 `success:false` (listByKey) — and the caller decides how to report it.
 *
 * Debit memos are deliberately NOT looked up: on this tenant they carry no `sourceId` / bill-run link
 * at all, `GET /v1/debit-memos?sourceId=` is rejected (50000020) and ZOQL `DebitMemo` is INVALID_TYPE
 * (all verified live on intQA, task 13). Any count would be fiction; the command prints how to find
 * them by account and date instead.
 */
export async function listBillRunDocuments(
  billRunId: string,
  billRunNumber?: string
): Promise<{ invoices: DocRef[]; creditMemos: DocRef[] }> {
  const source = billRunNumber ?? billRunId;

  // Mirrors rulesBillRun's invoice and credit-memo lookups.
  const invRows = await apiQuery<Rec>(`SELECT Id, InvoiceNumber FROM Invoice WHERE BillRunId = '${billRunId}'`);
  const invoices = (invRows ?? []).map((r) => toRef(r, ['InvoiceNumber', 'invoiceNumber']));

  // Credit memos: the REST list with `sourceId=<bill-run NUMBER>` is honoured server-side (live; an id
  // matches nothing). Each memo still needs a POSITIVE client-side match on its sourceId; memos
  // without one are NOT attributed, with a single aggregate warning.
  let noSource = 0;
  const fromThisRun = (m: Rec): boolean => {
    const sid = m['sourceId'];
    if (sid === undefined || sid === null || sid === '') { noSource += 1; return false; }
    return sid === source || sid === billRunId;
  };
  const cm = await fetchPaged(`/v1/credit-memos?sourceId=${encodeURIComponent(source)}&pageSize=40`, 'creditmemos', fromThisRun);
  const creditMemos = cm.rows.map((r) => toRef(r, ['memoNumber', 'number']));
  if (noSource > 0) {
    output.warn(`${noSource} credit memos had no sourceId and were not attributed to this bill run — verify in Zuora`);
  }
  if (cm.truncated) {
    output.warn(`Bill run ${source}: document lookup was truncated (page/item cap reached); counts may be incomplete.`);
  }
  return { invoices, creditMemos };
}

/** Bounded paginated list read: follows nextPage with a visited-set guard, page cap and getMaxItems. */
async function fetchPaged(
  firstUrl: string,
  listKey: string,
  accept: (r: Rec) => boolean
): Promise<{ rows: Rec[]; truncated: boolean }> {
  const rows: Rec[] = [];
  const seen = new Set<string>();
  const max = getMaxItems();
  let scanned = 0;
  let truncated = false;
  let url: string | undefined = firstUrl;
  let pages = 0;
  while (url) {
    if (seen.has(url)) break;
    if (pages >= MAX_PAGES) { truncated = true; break; }
    seen.add(url);
    pages += 1;
    const res: Rec = await apiGet<Rec>(url);
    const page = listByKey(res, listKey, url);
    for (const r of page) {
      if (scanned >= max) { truncated = true; break; }
      scanned += 1;
      if (accept(r)) rows.push(r);
    }
    if (truncated) break;
    const next = res?.['nextPage'] as string | undefined;
    url = next && page.length > 0 ? toRelative(next) : undefined;
  }
  return { rows, truncated };
}
