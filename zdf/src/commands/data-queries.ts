import { Command } from 'commander';
import { readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import axios from 'axios';
import ora from 'ora';
import { apiGet, apiPost, apiDelete } from '../api/client.js';
import { readResourceFile, writeResourceFile, writeResourceFileAs, resolveFilePath, getOutputDir } from '../helpers/file-io.js';
import { output } from '../helpers/output.js';
import { redactPresigned } from '../helpers/redact.js';
import { runCommand } from '../helpers/command-runner.js';
import { assertSuccess, assertReadSuccess, ZuoraWriteResponse } from '../helpers/zuora-response.js';

const RESOURCE = 'data-query';
const ENDPOINT = '/query/jobs';

const POLL_INTERVAL_MS = 3000;
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;

/** Strip leading whitespace and SQL comments (-- line, /* block *\/), then require SELECT or WITH. */
function assertSelectOnly(sql: string): void {
  let t = sql;
  for (;;) {
    const next = t.replace(/^\s+/, '').replace(/^--[^\n]*(\n|$)/, '').replace(/^\/\*[\s\S]*?\*\//, '');
    if (next === t) break;
    t = next;
  }
  if (!/^(select|with)\b/i.test(t)) {
    throw new Error('Only SELECT queries (optionally starting with WITH) are allowed for data-query jobs.');
  }
}

/** Best-effort warning if the written file isn't git-ignored. Silent if git is absent / not a repo. */
function warnIfNotGitIgnored(path: string): void {
  try {
    execFileSync('git', ['check-ignore', '-q', path], { stdio: 'ignore' });
  } catch (e) {
    if ((e as { status?: number }).status === 1) {
      output.warn(`${path} is not git-ignored; query results may contain sensitive data — add it to .gitignore before committing.`);
    }
  }
}

function getOrCreate(program: Command, name: string, description: string): Command {
  return program.commands.find((c) => c.name() === name) ?? program.command(name).description(description);
}

async function pollUntilComplete(jobId: string): Promise<Record<string, unknown>> {
  const spinner = ora(`Waiting for data query job ${jobId} to complete…`).start();
  try {
    while (true) {
      // The Data Query GET wraps the job under `data`: { data: { queryStatus, dataFile, … } }.
      const res = await apiGet<{ data?: Record<string, unknown> }>(`${ENDPOINT}/${jobId}`);
      const job = res.data ?? {};
      const status = job['queryStatus'];
      if (typeof status !== 'string') throw new Error(`Unexpected queryStatus value: ${JSON.stringify(status)}`);
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        spinner.stop();
        return job;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
  } catch (e) {
    spinner.fail('Data query job polling failed.');
    throw e;
  }
}

export function register(program: Command): void {
  const pullCmd = getOrCreate(program, 'pull', 'Fetch a resource from Zuora');
  const createCmd = getOrCreate(program, 'create', 'Create a resource in Zuora from a local file');
  const deleteCmd = getOrCreate(program, 'delete', 'Delete a resource in Zuora');

  pullCmd
    .command('data-query <id>')
    .description('Fetch a data query job status from Zuora by job ID')
    .action((id: string) =>
      runCommand(program, async () => {
        const data = await apiGet<Record<string, unknown>>(`${ENDPOINT}/${id}`);
        assertReadSuccess(data, 'data query job fetch');
        writeResourceFile(RESOURCE, id, redactPresigned(data));
        output.success(`Data query job ${id} written to ${resolveFilePath(RESOURCE, id)}`);
      })()
    );

  createCmd
    .command('data-query <name>')
    .description('Submit a data query job to Zuora from a local .sql file and download the result')
    .option('-f, --file <path>', `path to SQL file (defaults to ${getOutputDir()}/data-queries/<name>.sql)`)
    .option('--format <format>', 'result format: JSON (default, written as .jsonl) or CSV', 'JSON')
    .action((name: string, opts: { file?: string; format?: string }) =>
      runCommand(program, async () => {
        const format = (opts.format ?? 'JSON').toUpperCase();
        if (format !== 'JSON' && format !== 'CSV') throw new Error(`Unsupported --format "${opts.format}": use JSON or CSV.`);
        const sql: string = opts.file
          ? readFileSync(opts.file, 'utf-8')
          : (readResourceFile(RESOURCE, name, 'sql') as string);
        // Reject non-SELECT SQL before any HTTP call: this is what makes `create data-query` a
        // read-only invocation (READ_ONLY_INVOCATIONS) that needs no production confirmation.
        assertSelectOnly(sql);
        // Body shape — LIVE-VERIFIED against intQA 2026-11-16 (job submitted + polled to
        // `completed` with a `dataFile` URL returned). Required: `query`, `outputFormat`
        // (JSON|CSV|TSV), `compression` (NONE|GZIP), `retries`, and `output.target` ('s3' =
        // Zuora's own managed result store — NOT a customer S3 bucket; Zuora returns a pre-signed
        // `dataFile` URL). Omitting `output` OR `retries` yields `400 Unable to process JSON`
        // (both verified to fail), so do NOT drop either.
        // The POST response also wraps the job under `data`: { data: { id, queryStatus, … } }.
        const res = await apiPost<{ data?: { id?: string } }>(`${ENDPOINT}`, {
          query: sql,
          outputFormat: format,
          compression: 'NONE',
          retries: 3,
          output: { target: 's3' },
        });
        const jobId = res.data?.id;
        if (!jobId) throw new Error(`Data query submission returned no job id: ${JSON.stringify(res)}`);
        const job = await pollUntilComplete(jobId);
        if (job['queryStatus'] === 'failed') {
          let reason = job['errorMessage'];
          if (typeof reason !== 'string' || !reason) {
            const fresh = await apiGet<{ data?: Record<string, unknown> }>(`${ENDPOINT}/${jobId}`);
            reason = fresh.data?.['errorMessage'];
          }
          throw new Error(`Data query job ${jobId} failed: ${typeof reason === 'string' && reason ? reason : '(no errorMessage returned)'}`);
        }
        if (job['queryStatus'] !== 'completed') {
          throw new Error(`Data query job ${jobId} ended with status: ${String(job['queryStatus'])}`);
        }
        const dataFile = job['dataFile'];
        if (typeof dataFile !== 'string' || !dataFile) throw new Error(`Data query job ${jobId} completed but returned no dataFile.`);
        // Presigned S3 URL: plain GET with NO Authorization header (never send the bearer token to
        // S3), and never logged/persisted (does not go through the debug-logging request() path).
        // Failures are rethrown sanitized: an AxiosError carries config.url (the presigned URL) and
        // the runner dumps raw errors under --debug, so the original must never propagate.
        let dl: { data: unknown };
        try {
          dl = await axios.get<string>(dataFile, {
            responseType: 'text',
            transformResponse: (d: unknown) => d,
            maxContentLength: MAX_DOWNLOAD_BYTES,
            maxBodyLength: MAX_DOWNLOAD_BYTES,
            validateStatus: (st: number) => st >= 200 && st < 300,
          });
        } catch (e) {
          const ax = e as { response?: { status?: number }; code?: string };
          throw new Error(`Data query result download failed: ${ax.response?.status ?? ax.code ?? 'unknown error'}`);
        }
        const text = typeof dl.data === 'string' ? dl.data : String(dl.data ?? '');
        const ext = format === 'CSV' ? 'csv' : 'jsonl';
        const resultPath = writeResourceFileAs(RESOURCE, jobId, text, ext);
        const lines = text.split('\n').filter((l) => l.trim() !== '').length;
        const rows = format === 'CSV' ? Math.max(0, lines - 1) : lines;
        // Job JSON is written REDACTED: dataFile is a presigned URL carrying temporary AWS credentials.
        writeResourceFile(RESOURCE, jobId, redactPresigned(job));
        if (rows === 0) output.warn(`Data query job ${jobId} completed but returned 0 rows (empty result written to ${resultPath}).`);
        else output.success(`Data query job ${jobId} completed: ${rows} rows written to ${resultPath}`);
        warnIfNotGitIgnored(resultPath);
      })()
    );

  deleteCmd
    .command('data-query <id>')
    .description('Cancel/delete a data query job in Zuora')
    .action((id: string) =>
      runCommand(program, async () => {
        const res = await apiDelete<ZuoraWriteResponse>(`${ENDPOINT}/${id}`);
        assertSuccess(res, 'data query delete');
        output.success(`Data query job ${id} deleted.`);
      })()
    );
}
