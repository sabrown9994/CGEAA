import { Command } from 'commander';
import { readFileSync } from 'fs';
import { apiPost } from '../api/client.js';
import { readResourceFile, renameResourceFile, resolveFilePath, getOutputDir } from '../helpers/file-io.js';
import { output } from '../helpers/output.js';
import { runCommand } from '../helpers/command-runner.js';
import { assertSuccess, ZuoraWriteResponse } from '../helpers/zuora-response.js';
import { waitForBillRun, isTerminalStatus, listBillRunDocuments, type DocRef } from '../helpers/bill-run-documents.js';
import { reasonText } from '../helpers/reason-text.js';
import { runNonIdempotent } from '../helpers/non-idempotent.js';
import { resolveAndSync, getLastPulledPath } from '../helpers/dependency-graph.js';

const RESOURCE = 'bill-run';
const ENDPOINT = '/v1/bill-runs';

/**
 * How to find a run's debit memos. They cannot be attributed to a bill run on this tenant (no
 * sourceId / bill-run link on debit memos; verified live on intQA, task 13), so point the user at
 * `list debit-memos --account --date`, filled from the run record when it names exactly one account
 * and an invoice date.
 */
export function debitMemoHint(run: Record<string, unknown>): string {
  const filters = [run['filters'], run['billRunFilters']].find(Array.isArray) as unknown[] | undefined;
  const accounts = new Set(
    (filters ?? [])
      .map((f) => (f && typeof f === 'object' ? (f as Record<string, unknown>)['accountId'] : undefined))
      .filter((a): a is string => typeof a === 'string' && a !== '')
  );
  const account = accounts.size === 1 ? [...accounts][0] : '<acct>';
  const date = typeof run['invoiceDate'] === 'string' && run['invoiceDate'] ? run['invoiceDate'] : '<invoice date>';
  return `list debit-memos --account ${account} --date ${date}`;
}

function getOrCreate(program: Command, name: string, description: string): Command {
  return program.commands.find((c) => c.name() === name) ?? program.command(name).description(description);
}

export function register(program: Command): void {
  const pullCmd = getOrCreate(program, 'pull', 'Fetch a resource from Zuora');
  const createCmd = getOrCreate(program, 'create', 'Create a resource in Zuora from a local file');
  const pushCmd = getOrCreate(program, 'push', 'Update a resource in Zuora from a local file');

  pullCmd
    .command('bill-run <id>')
    .description('Fetch a bill run from Zuora by ID')
    .action((id: string) =>
      runCommand(program, async () => {
        const fetched = await resolveAndSync(RESOURCE, id, 'pull');
        if (!fetched) {
          throw new Error(`Failed to pull bill-run ${id} (see error above).`);
        }
        output.success(`Bill run ${id} written to ${getLastPulledPath() ?? resolveFilePath(RESOURCE, id)}`);
      })()
    );

  createCmd
    .command('bill-run <name>')
    .description('Create a bill run in Zuora from a local file (WARNING: executes real billing)')
    .option('-f, --file <path>', `path to JSON file (defaults to ${getOutputDir()}/bill-runs/<name>.json)`)
    .option('--no-wait', 'do not wait for the bill run to finish or list the documents it generated')
    .action((name: string, opts: { file?: string; wait?: boolean }) =>
      runCommand(program, async () => {
        const body: unknown = opts.file
          ? JSON.parse(readFileSync(opts.file, 'utf-8')) as unknown
          : readResourceFile(RESOURCE, name);
        output.warn(
          'Creating a bill run EXECUTES BILLING in the target tenant: it generates real invoices ' +
          'and/or credit memos for the accounts/subscriptions in scope. This is not a dry run.'
        );
        // NON-IDEMPOTENT (it bills): a 5xx / 408 / gateway timeout / transport error may follow a
        // committed run, so the failure carries a "do NOT re-run" hint (4xx refusals do not).
        const res = await runNonIdempotent(
          () => apiPost<ZuoraWriteResponse & { id?: unknown; billRunNumber?: string }>(ENDPOINT, body),
          'The bill run may have executed even though no definitive response was received — do NOT re-run ' +
          '`create bill-run`; check bill runs in Zuora first.'
        );
        assertSuccess(res, 'bill-run create');
        if (typeof res.id !== 'string' || !res.id) {
          throw new Error(
            'Zuora reported success for the bill-run create but returned no id. The bill run may have executed — ' +
            'do NOT re-run `create bill-run`; check bill runs in Zuora first.'
          );
        }
        const billRunId = res.id;
        // Print the id BEFORE any local file work: billing has run, and an FS error must not hide it.
        output.success(`Bill run created. Zuora ID: ${billRunId}`);
        if (!opts.file) {
          try {
            renameResourceFile(RESOURCE, name, billRunId);
          } catch (e) {
            output.warn(`Bill run ${billRunId} was created, but renaming the local ${RESOURCE} file "${name}" failed: ${reasonText(e)}.`);
          }
        }
        if (opts.wait === false) return;

        const run = await waitForBillRun(billRunId);
        const status = String(run['status'] ?? '');
        const number = String(run['billRunNumber'] ?? res.billRunNumber ?? billRunId);
        // Case-insensitive, like isTerminalStatus — an `ERROR` variant must fail, not count as settled.
        if (status.toLowerCase() === 'error') {
          const text = (run['errorMessage'] ?? run['message'] ?? run['errorCode']) as unknown;
          throw new Error(`Bill run ${number} failed: ${text !== undefined ? reasonText(text) : reasonText(run)}`);
        }
        // The bill run has EXECUTED by now: a failed document lookup must not look like a failed
        // command (a CI retry / user re-run would bill again). Warn loudly and exit 0.
        const debitHint = debitMemoHint(run);
        let docs: Awaited<ReturnType<typeof listBillRunDocuments>>;
        try {
          docs = await listBillRunDocuments(billRunId, number === billRunId ? undefined : number);
        } catch (e) {
          output.warn(
            `Bill run ${number} (id ${billRunId}) WAS created and executed; could not list the documents it generated ` +
            `(${reasonText(e)}). Do NOT re-run \`create bill-run\`. Find them with ` +
            `\`list credit-memos --account <account> --source-id ${number}\`, the bill run's invoices in Zuora, ` +
            `and (debit memos cannot be attributed to a bill run on this tenant) \`${debitHint}\`.`
          );
          return;
        }
        const fmt = (label: string, d: DocRef[]) =>
          `${d.length} ${label}(s)${d.length ? `: ${d.map((x) => x.number || x.id).join(', ')}` : ''}`;
        const debitLine = `debit memos: not attributable to a bill run on this tenant — list them with: ${debitHint}`;
        const settled = isTerminalStatus(status);
        if (!settled) {
          output.warn(
            `Bill run ${number} was still ${status || 'unknown'} when waiting stopped; document counts may be incomplete. ` +
            `Re-check later with \`list credit-memos --account … --source-id ${number}\`.`
          );
        }
        if (settled && !docs.invoices.length && !docs.creditMemos.length) {
          const target = (body as { targetDate?: string } | null)?.targetDate ?? (run['targetDate'] as string | undefined) ?? 'unspecified';
          output.warn(
            `Bill run ${number} generated no invoices or credit memos (debit memos cannot be attributed on this tenant); ` +
            `target date ${target}`
          );
          output.info(debitLine);
          return;
        }
        output.success(`Bill run ${number} (${status || 'unknown'}) generated${settled ? '' : ' (partial)'}:`);
        output.success(fmt('invoice', docs.invoices));
        output.success(fmt('credit memo', docs.creditMemos));
        output.info(debitLine);
      })()
    );

  pushCmd
    .command('bill-run <id>')
    .description('Re-fetch a bill run from Zuora (no PUT endpoint; overwrites local file with latest data)')
    .action((id: string) =>
      runCommand(program, async () => {
        const fetched = await resolveAndSync(RESOURCE, id, 'pull');
        if (!fetched) {
          throw new Error(`Failed to re-fetch bill-run ${id} (see error above).`);
        }
        output.success(`Bill run ${id} re-fetched and written to ${getLastPulledPath() ?? resolveFilePath(RESOURCE, id)}`);
      })()
    );

  // No `delete bill-run`: Zuora only allows deleting Pending/Canceled bill runs, and a bill run
  // created via the API runs to Completed almost immediately, so a delete would always be rejected.
  // The command was removed rather than left as a guaranteed-failure stub.
}
