import { Command } from 'commander';
import { apiGet, apiPut } from '../api/client.js';
import { output } from '../helpers/output.js';
import { runCommand } from '../helpers/command-runner.js';
import { assertSuccess, assertReadSuccess, ZuoraWriteResponse } from '../helpers/zuora-response.js';
import { getOrCreate } from '../helpers/upsert-command.js';
import { reasonText } from '../helpers/reason-text.js';
import type { MemoKind } from '../helpers/memo-standalone.js';
import {
  fmtMoney, parseAmount, planApplication, planUnapplication,
  type CreditMemoState, type TargetKind, type TargetState,
} from '../helpers/memo-apply.js';

type Rec = Record<string, unknown>;

const KINDS: MemoKind[] = ['debit-memo', 'credit-memo'];
const numberField = (kind: MemoKind): string => (kind === 'debit-memo' ? 'debitMemoNumber' : 'creditMemoNumber');
/** The memo's display number. Live GETs carry it as `number` (task 13 F6); older shapes are fallbacks. */
const memoNumber = (kind: MemoKind, memo: Rec, fallback: string): string => {
  const n = [memo['number'], memo[numberField(kind)], memo['memoNumber']].find((v) => typeof v === 'string' && v !== '');
  return (n as string | undefined) ?? fallback;
};

/** GET a memo by id OR memo number. Throws "<kind> <key> not found" when the body carries no id. */
export async function resolveMemo(kind: MemoKind, key: string): Promise<Rec> {
  const memo = await apiGet<Rec>(`/v1/${kind}s/${encodeURIComponent(key)}`);
  assertReadSuccess(memo as { success?: boolean }, `${kind} fetch`);
  if (!memo || typeof memo['id'] !== 'string' || !memo['id']) {
    throw new Error(`${kind} ${key} not found`);
  }
  return memo;
}

/**
 * PUT for a NON-IDEMPOTENT write (post / apply / unapply). A definite refusal — a 4xx response
 * other than 408 (client.ts throws `{ statusCode, message, errors }`) or a 200 `success:false`
 * (left to the caller's `assertSuccess`) — is rethrown/returned untouched. Anything else thrown (a
 * transport error with no response, a timeout incl. HTTP 408, or an HTTP 5xx) means Zuora may have committed the write,
 * so the error is rethrown with the original reason plus `hint`, telling the user what to
 * re-check before re-running (a blind re-run could double-apply or hit an already-Posted memo).
 */
export async function putNonIdempotent(path: string, body: unknown, hint: string): Promise<ZuoraWriteResponse> {
  try {
    return await apiPut<ZuoraWriteResponse>(path, body);
  } catch (e) {
    const status = (e as { statusCode?: unknown } | null)?.statusCode;
    // 408 is the exception: a proxy/gateway can send it after the backend already committed.
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) throw e;
    throw new Error(`${reasonText(e)}\n${hint}`);
  }
}

function describeMemo(kind: MemoKind, memo: Rec, fields: string[]): string {
  const num = memoNumber(kind, memo, String(memo['id']));
  const show = (v: unknown): string => (v === undefined || v === null ? 'n/a' : String(v));
  return `${kind} ${num}: ` + fields.map(f => `${f}=${show(memo[f])}`).join(', ');
}

async function postMemo(kind: MemoKind, key: string): Promise<void> {
  const memo = await resolveMemo(kind, key);
  const id = memo['id'] as string;
  const num = memoNumber(kind, memo, key);
  const status = String(memo['status']);
  if (status !== 'Draft') {
    throw new Error(`${kind} ${num} is already ${status}; nothing changed`);
  }
  output.info(`About to post — ${describeMemo(kind, memo, ['status', 'amount', 'taxAmount'])}`);

  const res = await putNonIdempotent(
    `/v1/${kind}s/${id}/post`,
    {},
    `The post request may have been recorded by Zuora even though no response was received. ` +
    `Re-check ${kind} ${num} status before retrying (a Posted memo cannot be unposted).`,
  );
  assertSuccess(res, `${kind} post`);

  try {
    const after = await resolveMemo(kind, id);
    // Live shapes (task 13 F6): credit memos carry `unappliedAmount` and no `balance`; debit memos `balance`.
    const fields = ['status', 'amount', 'taxAmount', kind === 'credit-memo' ? 'unappliedAmount' : 'balance'];
    output.success(`Posted — ${describeMemo(kind, after, fields)}`);
  } catch (e) {
    output.warn(`memo was posted; could not re-read it: ${reasonText(e)}`);
  }
  output.warn('Posted memos cannot be unposted or deleted on this tenant.');
}

// ---------------------------------------------------------------------------
// apply / unapply credit-memo (AC-3)
// ---------------------------------------------------------------------------

type ApplyOpts = { invoice?: string; debitMemo?: string; amount?: string };
type Doc<S> = { id: string; state: S };

/** A balance field must be a finite number — never assume 0 or "full" when it is missing. */
function money(rec: Rec, field: string, what: string): number {
  const v = rec[field];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`${what} has no numeric ${field} (got ${JSON.stringify(v ?? null)}); refusing to guess`);
  }
  return v;
}

async function fetchCreditMemo(key: string): Promise<Doc<CreditMemoState>> {
  const rec = await resolveMemo('credit-memo', key);
  const number = String(rec['number'] ?? rec['creditMemoNumber'] ?? rec['memoNumber'] ?? key);
  const what = `credit memo ${number}`;
  const unapplied = rec['unappliedAmount'];
  if (typeof unapplied !== 'number' || !Number.isFinite(unapplied)) {
    throw new Error(`${what} has no numeric unapplied amount (unappliedAmount=${JSON.stringify(unapplied ?? null)}); refusing to guess`);
  }
  return { id: rec['id'] as string, state: { number, status: String(rec['status']), unappliedAmount: unapplied } };
}

async function fetchTarget(kind: TargetKind, key: string): Promise<Doc<TargetState>> {
  let rec: Rec;
  let number: string;
  if (kind === 'invoice') {
    rec = await apiGet<Rec>(`/v1/invoices/${encodeURIComponent(key)}`);
    assertReadSuccess(rec as { success?: boolean }, 'invoice fetch');
    if (!rec || typeof rec['id'] !== 'string' || !rec['id']) throw new Error(`invoice ${key} not found`);
    number = String(rec['invoiceNumber'] ?? rec['number'] ?? key);
  } else {
    rec = await resolveMemo('debit-memo', key);
    number = String(rec['number'] ?? rec['debitMemoNumber'] ?? rec['memoNumber'] ?? key);
  }
  const label = kind === 'invoice' ? 'invoice' : 'debit memo';
  const balance = money(rec, 'balance', `${label} ${number}`);
  return { id: rec['id'] as string, state: { kind, number, status: String(rec['status']), balance } };
}

function stateLine(cm: CreditMemoState, t: TargetState): string {
  const label = t.kind === 'invoice' ? 'Invoice' : 'Debit memo';
  return `Credit memo ${cm.number}: unapplied ${fmtMoney(cm.unappliedAmount)} | ${label} ${t.number}: open balance ${fmtMoney(t.balance)}`;
}

/** Flag validation — runs before ANY network call. */
function parseApplyOpts(verb: 'apply' | 'unapply', opts: ApplyOpts): { kind: TargetKind; key: string; amount?: number } {
  const hasInv = opts.invoice !== undefined;
  const hasDm = opts.debitMemo !== undefined;
  if (hasInv === hasDm) {
    throw new Error(`${verb} credit-memo requires exactly one of --invoice or --debit-memo`);
  }
  if (verb === 'unapply' && opts.amount === undefined) throw new Error('unapply requires --amount <n>');
  const amount = opts.amount === undefined ? undefined : parseAmount(opts.amount);
  return hasInv
    ? { kind: 'invoice', key: opts.invoice as string, amount }
    : { kind: 'debit-memo', key: opts.debitMemo as string, amount };
}

async function applyOrUnapply(verb: 'apply' | 'unapply', cmKey: string, opts: ApplyOpts): Promise<void> {
  const { kind, key, amount: requested } = parseApplyOpts(verb, opts);

  const cm = await fetchCreditMemo(cmKey);
  const target = await fetchTarget(kind, key);
  output.info(stateLine(cm.state, target.state));

  const { amount } = verb === 'apply'
    ? planApplication(cm.state, target.state, requested)
    : planUnapplication(requested);
  if (verb === 'apply' && requested === undefined) {
    const label = kind === 'invoice' ? 'invoice' : 'debit memo';
    output.info(
      `No --amount given: applying ${fmtMoney(amount)} (the lesser of credit memo unapplied ` +
      `${fmtMoney(cm.state.unappliedAmount)} and ${label} ${target.state.number} open balance ${fmtMoney(target.state.balance)})`
    );
  }

  const body = kind === 'invoice'
    ? { invoices: [{ invoiceId: target.id, amount }] }
    : { debitMemos: [{ debitMemoId: target.id, amount }] };
  const tLabel = kind === 'invoice' ? 'invoice' : 'debit memo';
  const res = await putNonIdempotent(
    `/v1/credit-memos/${cm.id}/${verb}`,
    body,
    `The ${verb} request may have been recorded by Zuora even though no response was received. ` +
    `Before retrying, re-check credit memo ${cm.state.number} unapplied amount and ${tLabel} ` +
    `${target.state.number} open balance (before this request: unapplied ` +
    `${fmtMoney(cm.state.unappliedAmount)}, open balance ${fmtMoney(target.state.balance)}; ` +
    `requested ${fmtMoney(amount)}).`,
  );
  assertSuccess(res, `credit-memo ${verb}`);

  const done = verb === 'apply' ? 'Applied' : 'Unapplied';
  try {
    const cmAfter = await fetchCreditMemo(cm.id);
    const targetAfter = await fetchTarget(kind, target.id);
    output.success(`${done} ${fmtMoney(amount)} — ${stateLine(cmAfter.state, targetAfter.state)}`);
  } catch (e) {
    output.warn(`${verb === 'apply' ? 'application' : 'unapplication'} succeeded; could not re-read the documents: ${reasonText(e)}`);
  }
}

export function register(program: Command): void {
  const postCmd = getOrCreate(program, 'post', 'Post a Draft memo (irreversible on this tenant)');
  for (const kind of KINDS) {
    postCmd
      .command(`${kind} <idOrNumber>`)
      .description(`Post a Draft ${kind.replace('-', ' ')} by id or number (cannot be undone)`)
      .action((key: string) => runCommand(program, () => postMemo(kind, key))());
  }

  const applyCmd = getOrCreate(program, 'apply', 'Apply a Posted credit memo to an invoice or debit memo');
  applyCmd
    .command('credit-memo <creditMemo>')
    .description('Apply a credit memo (id or number) to exactly one of --invoice / --debit-memo; refuses over-application')
    .option('--invoice <invoice>', 'target invoice (id or number)')
    .option('--debit-memo <debitMemo>', 'target debit memo (id or number)')
    .option('--amount <n>', 'amount to apply (default: lesser of CM unapplied and target open balance)')
    .action((cmKey: string, opts: ApplyOpts) => runCommand(program, () => applyOrUnapply('apply', cmKey, opts))());

  const unapplyCmd = getOrCreate(program, 'unapply', 'Reverse a credit memo application');
  unapplyCmd
    .command('credit-memo <creditMemo>')
    .description('Unapply an amount of a credit memo from exactly one of --invoice / --debit-memo')
    .option('--invoice <invoice>', 'target invoice (id or number)')
    .option('--debit-memo <debitMemo>', 'target debit memo (id or number)')
    .option('--amount <n>', 'amount to unapply (required)')
    .action((cmKey: string, opts: ApplyOpts) => runCommand(program, () => applyOrUnapply('unapply', cmKey, opts))());
}
