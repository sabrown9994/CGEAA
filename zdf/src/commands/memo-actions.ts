import { Command } from 'commander';
import { apiGet, apiPut } from '../api/client.js';
import { output } from '../helpers/output.js';
import { runCommand } from '../helpers/command-runner.js';
import { assertSuccess, assertReadSuccess, ZuoraWriteResponse } from '../helpers/zuora-response.js';
import { getOrCreate } from '../helpers/upsert-command.js';
import { reasonText } from '../helpers/reason-text.js';
import type { MemoKind } from '../helpers/memo-standalone.js';

type Rec = Record<string, unknown>;

const KINDS: MemoKind[] = ['debit-memo', 'credit-memo'];
const numberField = (kind: MemoKind): string => (kind === 'debit-memo' ? 'debitMemoNumber' : 'creditMemoNumber');

/** GET a memo by id OR memo number. Throws "<kind> <key> not found" when the body carries no id. */
export async function resolveMemo(kind: MemoKind, key: string): Promise<Rec> {
  const memo = await apiGet<Rec>(`/v1/${kind}s/${encodeURIComponent(key)}`);
  assertReadSuccess(memo as { success?: boolean }, `${kind} fetch`);
  if (!memo || typeof memo['id'] !== 'string' || !memo['id']) {
    throw new Error(`${kind} ${key} not found`);
  }
  return memo;
}

function describeMemo(kind: MemoKind, memo: Rec, fields: string[]): string {
  const num = String(memo[numberField(kind)] ?? memo['id']);
  return `${kind} ${num}: ` + fields.map(f => `${f}=${String(memo[f])}`).join(', ');
}

async function postMemo(kind: MemoKind, key: string): Promise<void> {
  const memo = await resolveMemo(kind, key);
  const id = memo['id'] as string;
  const num = String(memo[numberField(kind)] ?? key);
  const status = String(memo['status']);
  if (status !== 'Draft') {
    throw new Error(`${kind} ${num} is already ${status}; nothing changed`);
  }
  output.info(`About to post — ${describeMemo(kind, memo, ['status', 'amount', 'taxAmount'])}`);

  const res = await apiPut<ZuoraWriteResponse>(`/v1/${kind}s/${id}/post`, {});
  assertSuccess(res, `${kind} post`);

  try {
    const after = await resolveMemo(kind, id);
    const fields = ['status', 'amount', 'taxAmount', 'balance'];
    if (kind === 'credit-memo') fields.push('unappliedAmount');
    output.success(`Posted — ${describeMemo(kind, after, fields)}`);
  } catch (e) {
    output.warn(`memo was posted; could not re-read it: ${reasonText(e)}`);
  }
  output.warn('Posted memos cannot be unposted or deleted on this tenant.');
}

export function register(program: Command): void {
  const postCmd = getOrCreate(program, 'post', 'Post a Draft memo (irreversible on this tenant)');
  for (const kind of KINDS) {
    postCmd
      .command(`${kind} <idOrNumber>`)
      .description(`Post a Draft ${kind.replace('-', ' ')} by id or number (cannot be undone)`)
      .action((key: string) => runCommand(program, () => postMemo(kind, key))());
  }
  // Task 9: register 'apply' / 'unapply' verbs here the same way.
}
