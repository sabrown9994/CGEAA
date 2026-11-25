# ZDF memo enhancements (FINT-17214) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the FINT-17214 parent/child memo correction reproducible with `cgeaa zuora` only: standalone memo create, post, apply/unapply, API-version header, bill-run output reporting, safe cross-tenant snapshots, data-query download with credential redaction, and a packaging fix.

**Architecture:** Extend the existing Commander command modules in `zdf/src/commands/` and the shared helpers in `zdf/src/helpers/`. New memo verbs live in one new command file (`memo-actions.ts`); shared standalone-create logic lives in one new helper (`memo-standalone.ts`). Global behaviour (`--zuora-version`, `--output-dir`, `--force`, active-env announcement) goes through `program.ts` + `runCommand`, so every command inherits it.

**Tech Stack:** TypeScript (CJS, Node16 resolution — internal imports use `.js`), Commander 12, axios, Vitest 1 (`vi.hoisted` mocks), tsup.

**Spec:** `docs/superpowers/specs/2026-11-25-zdf-dm-enhancements-design.md` (which cites the gap analysis `/Users/rpinto/Documents/FinSys/Zuora/zdf-output/fint-17214/ZDF-GAP-ANALYSIS-FINT-17214.md` — read both; AC numbers below refer to it). Conventions: `zdf/CLAUDE.md`.

## Global Constraints

- Work only in `/Users/rpinto/Documents/CGEAA/zdf` on branch `zdf-dm-enhancements`. Commit per task, message ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Every task: `cd zdf && npm run build && npm test` must pass before the task is done.
- **NEVER modify StagingUAT or Production — by any command, by any agent, for any reason.** Live testing (Tasks 12–13 only) is **intQA only**, on records the test run itself created; never touch a pre-existing intQA record. Unit-test tasks (1–10) make no network calls.
- Live runs use an intQA-only config: `ZDF_CONFIG_PATH=/tmp/zdf-intqa/config.json` (a filtered copy of `~/.zdf/config.json` containing only the `intQA` environment, `activeEnvironment` = intQA, mode 600, deleted afterwards) and `ZDF_OUTPUT_DIR=/tmp/zdf-intqa/out`.
- New write verbs on a Production env: blocked without `--allow-prod-financial` / `ZDF_ALLOW_PROD_FINANCIAL=true`, then confirmation (`--yes` non-interactive); each prints `ℹ Active environment: <name>` before acting.
- Tenant facts to honour (from the gap analysis): default API version uses charge fields `chargeId` + `memoItemAmount`; `zuora-version: 330.0` uses `productRatePlanChargeId` + `amount`; `taxItems` and `taxAutoCalculation` are rejected on charge-based memos; the tenant cannot unpost/delete Posted memos; tax is calculated by the tax engine and never forced.
- Existing invoice-scoped `create credit-memo|debit-memo --invoice` behaviour (body sent as-is, including `taxItems`, `autoPost`, `autoApplyToInvoiceUponPosting`) must not change.
- Presigned S3 URLs/credentials must never be written to disk.

## Review Focus

- `--zuora-version` unset → request headers are exactly `{Authorization, Content-Type}` (byte-identical to today). Test in Task 1.
- Over-application (`--amount` > CM unapplied or > target open balance), zero/negative amounts, and float noise (`87.19 − 86.67 = 0.52`, `2600 − 86.67 = 2513.33`) — compare in integer cents. Task 9.
- A charge body written in the *other* API-version's field shape, a body with both account flag and body accountId that disagree, and a body with `taxItems` nested inside `charges[]`: must fail/normalise before any network call. Task 7.
- `pull` of a natural key that already exists on disk from a different env must not silently overwrite, but the normal same-env re-pull and the cross-tenant push re-fetch must keep working. Task 10.
- The presigned URL may reappear in a *failed* job, in `pull data-query`, or under keys other than `dataFile` — redaction must be value-based (`X-Amz-`), not key-based only. Task 3.

---

### Task 1: `--zuora-version` header (AC-4)

**Files:** Modify `src/api/client.ts`, `src/program.ts`, `src/helpers/command-runner.ts`; Test `src/__tests__/api/client.test.ts`, `src/__tests__/helpers/command-runner.test.ts`.

**Interfaces:**
- Produces (`client.ts`): `setZuoraVersion(v: string | undefined): void`; `getZuoraVersion(): string | undefined` (override ?? `process.env.ZDF_ZUORA_VERSION`, empty string → undefined); `zuoraVersionAtLeast(min: number): boolean` (false when unset; parses leading number of `"330.0"`).
- `request()` adds header `zuora-version: <v>` only when set; otherwise headers stay exactly `{ Authorization, Content-Type }`.

- [ ] **Step 1: Write failing tests** — client: `'sends no zuora-version header when unset (headers exactly Authorization+Content-Type)'`, `'sends zuora-version from setZuoraVersion'`, `'falls back to ZDF_ZUORA_VERSION env'`, `'override beats env'`, `'zuoraVersionAtLeast(330) true for "330.0", false for "300.0" and unset'`. command-runner: `'runCommand applies --zuora-version from program opts and resets it to undefined when absent'`.
- [ ] **Step 2: Run** `npx vitest run src/__tests__/api/client.test.ts` → FAIL (functions undefined).
- [ ] **Step 3: Implement** the three functions + header in `request()`; register `.option('--zuora-version <v>', 'send a zuora-version header (e.g. 330.0) on every request')` in `buildProgram`; call `setZuoraVersion(opts.zuoraVersion)` unconditionally at the top of `runCommand` (same leak-prevention rationale as `setDebug`).
- [ ] **Step 4: Run** full `npm run build && npm test` → PASS.
- [ ] **Step 5: Commit** `feat(zdf): global --zuora-version / ZDF_ZUORA_VERSION header (AC-4)`.

---

### Task 2: Production-safety plumbing for new write verbs (AC-9)

**Files:** Modify `src/helpers/command-policy.ts`, `src/helpers/command-runner.ts`; Test `src/__tests__/helpers/command-policy.test.ts`, `src/__tests__/helpers/command-runner.test.ts`, `src/__tests__/integration/prod-policy-wiring.test.ts`.

**Interfaces:**
- Produces (`command-policy.ts`): `export const READ_ONLY_INVOCATIONS: Set<string>` (entries `"<verb>:<resource>"`, initially empty — Task 3 adds `create:data-query`); `export function isWriteInvocation(verb: string, resource: string): boolean` = `classifyVerb(verb)==='write' && !READ_ONLY_INVOCATIONS.has(\`${verb}:${resource}\`)`. `decideProductionPolicy` returns `allow` for any read-only invocation.
- `runCommand` calls `output.info(\`Active environment: ${env.name}\`)` before `fn()` when `invoked && isWriteInvocation(...)`.

- [ ] **Step 1: Write failing tests** — policy table: for `post|apply|unapply` × `credit-memo|debit-memo` on production without allow flag → `block`; with flag → `confirm`; non-prod → `allow`. runner: `'prints Active environment before a write verb'` and `'does not print it for pull/list'`. wiring test: `buildProgram()` driven `post debit-memo X` on a production env without the flag exits 1 before any apiPut (these commands don't exist yet — register a throwaway stub or write this one in Task 8; note it there).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** as above. **Step 4:** build+test PASS (update any existing runner assertions that now see the extra info line). **Step 5: Commit** `feat(zdf): announce active env on writes; classify new memo verbs (AC-9)`.

---

### Task 3: Data-query download, redaction, failure reasons (AC-7) — security fix, done early

**Files:** Modify `src/commands/data-queries.ts`, `src/helpers/command-policy.ts` (add `'create:data-query'` to `READ_ONLY_INVOCATIONS`); Create `src/helpers/redact.ts`; Test `src/__tests__/commands/data-queries.test.ts`, `src/__tests__/helpers/redact.test.ts`, `src/__tests__/helpers/command-policy.test.ts`; Modify `docs`-free: add `zdf-output/` check only (repo `.gitignore` already ignores it).

**Interfaces:**
- Produces (`redact.ts`): `redactPresigned<T>(value: T): T` — deep copy; every string containing `X-Amz-` (case-insensitive) becomes `"<redacted>"`; the `dataFile` key is always `"<redacted>"` when present and non-empty.
- `create data-query <name> [-f file] [--format JSON|CSV]` (default JSON → `.jsonl` file; CSV → `.csv`): after completion, download `job.dataFile` with a **plain axios GET with no Authorization header**, write `<outputDir>/data-queries/<jobId>.<jsonl|csv>`, print row count (non-empty lines; CSV minus header), write the job JSON **redacted**. On `failed`: `GET /query/jobs/{id}` → print `errorMessage` and throw (exit 1). Warn (never fail) if `git check-ignore -q <path>` exits 1 ("not git-ignored"); silent if git absent / not a repo. `pull data-query` also redacts.
- Policy decision (document in code comment + test): `create data-query` is a read-only invocation → no production confirmation; non-`SELECT` SQL is rejected client-side before any request. `delete data-query` keeps today's `utility` → `confirm`.

- [ ] **Step 1: Write failing tests** — `redactPresigned` removes `dataFile`, a nested `X-Amz-Security-Token=…` string, and arrays; leaves other values; `create data-query` test asserts: no file under the temp output dir matches `/X-Amz-(Signature|Security-Token)/`, the download request carries no Authorization header, row count printed, failed job prints errorMessage and exits 1, `INSERT …` rejected with zero HTTP calls, `decideProductionPolicy({isProduction:true, verb:'create', resource:'data-query', …})` → `allow` while `delete data-query` → `confirm`.
- [ ] **Step 2–4:** run (FAIL) → implement → build+test PASS. **Step 5: Commit** `feat(zdf): data-query result download, presigned-URL redaction, error surfacing (AC-7)`.

---

### Task 4: Packaging — keep `.bin` symlinks (AC-8)

**Files:** Modify `cgeaa-setup` (repo root, `install_zdf_globally`, and `install_ndf_globally` for the same bug) — change `sudo cp -r` to `sudo cp -R`; check any other copy of zdf/ndf in `cgeaa`, `cgeaa-lib/update*.sh`, `scripts/`; Test: new `scripts/test-install-symlinks.sh` (bash) that copies a temp dir containing a symlink with the exact `cp` flags the installer uses and asserts `[ -L copy/node_modules/.bin/tsx ]`.

- [ ] **Step 1:** `grep -rn "cp -r" cgeaa cgeaa-setup cgeaa-lib scripts` to list every copy site; write the bash test first and watch it FAIL against `cp -r` on macOS (it flattens symlinks).
- [ ] **Step 2: Implement** `cp -R` at each site. **Step 3:** run the script → PASS; `cd zdf && npm run build && npm test`. **Step 4: Commit** `fix(setup): copy zdf/ndf with cp -R so node_modules/.bin symlinks survive (AC-8)`.

---

### Task 5: Readable dependency-failure reasons + `list credit-memos|debit-memos` (AC-5.2, AC-5.3)

**Files:** Modify `src/helpers/dependency-graph.ts` (`recordDependencyFailure`, ~line 56), `src/commands/credit-memos.ts`, `src/commands/debit-memos.ts`; Create `src/helpers/reason-text.ts`; Test `src/__tests__/helpers/reason-text.test.ts`, `dependency-graph.test.ts`, `commands/credit-memos.test.ts`, `commands/debit-memos.test.ts`.

**Interfaces:**
- Produces: `reasonText(err: unknown): string` — `Error` → message; Zuora error object (`{statusCode, message, errors[]}`) → `HTTP <statusCode>: <message>` plus `; <code>: <message>` per extra error; string → itself; anything else → `JSON.stringify` (never `[object Object]`). `recordDependencyFailure` uses it.
- `list credit-memos|debit-memos --account <key> [--date <yyyy-mm-dd>] [--source-id <BR number or id>] [--status <s>]` — read-only (`list` verb). Account number → id via `GET /v1/accounts/{n}` (`basicInfo.id`); 32-hex used as id. List with `GET /v1/{credit|debit}-memos?accountId=…` (+`creditMemoDate`/`debitMemoDate` when `--date`), follow `nextPage`; `--source-id` filtered client-side on `sourceId` (resolve a BR number to its id when not 32-hex). Print one line per memo: number, status, amount, taxAmount, unapplied (credit: `unappliedAmount`; debit: `balance`, header labelled "balance").

- [ ] **Steps:** failing tests (`reasonText` for Error / Zuora object / string / `{a:1}` ; dependency-graph warning text contains the server message and not `[object Object]`; list output lines & filters with mocked `apiGet`) → FAIL → implement → build+test → commit `feat(zdf): list memos by account/date/source; readable dependency-failure reasons (AC-5.2/5.3)`.

---

### Task 6: `create bill-run` waits and reports generated documents (AC-5.1)

**Files:** Create `src/helpers/bill-run-documents.ts`; Modify `src/commands/bill-runs.ts`, `src/helpers/dependency-graph.ts` (reuse lookups, do not duplicate); Test `src/__tests__/helpers/bill-run-documents.test.ts`, `commands/bill-runs.test.ts`.

**Interfaces:**
- Produces: `type DocRef = { id: string; number: string }`; `waitForBillRun(billRunId: string, opts?: { intervalMs?: number; timeoutMs?: number }): Promise<Record<string, unknown>>` — polls `GET /v1/bill-runs/{id}` until `status` ∈ {`Completed`,`Posted`,`Error`,`Canceled`} (default interval 3000, timeout 600000; timeout → returns last record with a warning); `listBillRunDocuments(billRunId: string, billRunNumber?: string): Promise<{ invoices: DocRef[]; creditMemos: DocRef[]; debitMemos: DocRef[] }>` using the same lookups as `rulesBillRun` (invoice ZOQL `BillRunId`; credit memos `GET /v1/credit-memos?sourceId=<billRunNumber>`). **Debit memos:** the existing `SELECT Id FROM DebitMemo WHERE BillRunId` is rejected by intQA (INVALID_TYPE); discover a working lookup against intQA in Task 13 (REST `GET /v1/debit-memos?…` filtered client-side by `sourceId`) and use it in both places.
- `create bill-run <name> [-f file] [--no-wait]`: after POST, unless `--no-wait`, wait, then print counts+numbers per type; if all zero → `output.warn("Bill run <number> generated no documents (target date <body.targetDate>)")`; `status === 'Error'` → throw with the run's error text.

- [ ] **Steps:** failing tests (poll sequence Pending→Completed with fake timers; zero-doc warning includes target date; counts printed; `--no-wait` skips polling; Error status throws) → FAIL → implement → build+test → commit `feat(zdf): bill-run create waits and reports generated documents (AC-5.1)`.

---

### Task 7: Standalone (charge-based) memo create (AC-1, G1, G4-dependent)

**Files:** Create `src/helpers/memo-standalone.ts`; Modify `src/commands/debit-memos.ts`, `src/commands/credit-memos.ts`; Test `src/__tests__/helpers/memo-standalone.test.ts`, `commands/debit-memos.test.ts`, `commands/credit-memos.test.ts`.

**Interfaces:**
- Consumes: `zuoraVersionAtLeast` (Task 1), `setEnvEntry`/`activeEnvName`/`stripEnvMap` (`env-map.ts`), `apiPost`/`apiGet`.
- Produces (`memo-standalone.ts`), `type MemoKind = 'debit-memo' | 'credit-memo'`:
  - `normalizeChargeLines(charges: Rec[]): Rec[]` — accepts either shape per line; emits `productRatePlanChargeId`+`amount` when `zuoraVersionAtLeast(330)`, else `chargeId`+`memoItemAmount`; all other keys (serviceStartDate, serviceEndDate, …) untouched; never mutates input.
  - `assertNoTaxOverrides(body: Rec): void` — throws `"Charge-based <kind>s are always tax-calculated by the tax engine; remove taxItems/taxAutoCalculation from the body"` if `taxItems` or `taxAutoCalculation` appears at top level **or inside any `charges[]` line**.
  - `buildStandaloneBody(kind: MemoKind, raw: Rec, opts: { account?: string; autoPay?: boolean; post?: boolean }): Rec` — `--account` becomes `accountId` (32-hex) or `accountNumber`; conflicting body account → throw; `autoPost`: `opts.post` → true, else body value if present, else **false**; debit memo `autoPay`: `opts.autoPay` → true, else body value if present, else **false** (credit memos never get `autoPay`); strips `_zdf`; normalises charges; runs `assertNoTaxOverrides` first.
  - `formatMemoSummary(kind: MemoKind, memo: Rec, taxLines: Rec[]): string[]` — lines for number, status, total (`totalAmount ?? amount`), `taxAmount`, and per tax line name, jurisdiction, rate, amount, tax date.
- Commands: `create debit-memo|credit-memo <name> [-f file] [--invoice <id> | --account <key>] [--auto-pay] [--post]`. Exactly one of `--invoice`/`--account` (neither → error naming both; both → error). `--account` path: validate → `POST /v1/{debit|credit}-memos` → `assertSuccess` → read the memo back (`GET /v1/{…}-memos/{id}`) and, for debit memos, verify `autoPay` equals what was requested (warn loudly if the tenant overrode it) → fetch tax lines (taxation-items endpoint — discover the exact path in Task 13 and encode it here) → print `formatMemoSummary`. `_zdf[<activeEnv>] = {id, key: memoNumber}` is written **also when `-f` is used**, into that `-f` file (rewriting it with the map added; `stripEnvMap` keeps it out of outbound bodies). `--auto-pay`/`--post` are rejected with `--invoice` (credit memo: `--auto-pay` rejected always).

- [ ] **Step 1: Failing tests** — normalise both shapes under default and `330.0`; tax fields rejected (top-level, nested, `taxAutoCalculation:false`) with **zero** `apiPost` calls; autoPost/autoPay defaults and flag overrides; account conflict; ticket body from `/Users/rpinto/Documents/FinSys/Zuora/zdf-output/fint-17214/create-bodies/04-debit-memo-child-offset-replica.json` produces `POST /v1/debit-memos` with `chargeId:'8a3684e48a649c0e018a696c084f1e09'`, `memoItemAmount:86.67`, `autoPay:false`, `autoPost:false`; `_zdf` written on `-f`; regression: invoice-scoped create still posts the body verbatim (incl. `taxItems`) to `/invoice/{id}` and existing "requires --invoice" tests updated to the new either/or message.
- [ ] **Step 2–4:** FAIL → implement (credit-memo command mirrors debit-memo via the shared helper) → build+test. **Step 5: Commit** `feat(zdf): standalone charge-based debit/credit memo create (AC-1)`.

---

### Task 8: `post debit-memo|credit-memo` (AC-2)

**Files:** Create `src/commands/memo-actions.ts` (also holds Task 9); Modify `src/program.ts` (register); Test `src/__tests__/commands/memo-actions.test.ts`, `src/__tests__/integration/prod-policy-wiring.test.ts` (add the Task 2 production-block case).

**Interfaces:**
- Produces: `resolveMemo(kind: MemoKind, key: string): Promise<Rec>` — `GET /v1/{kind}s/{key}` (id or number), `assertReadSuccess`, throws not-found. `register(program)` adds verb `post` with resources `debit-memo <idOrNumber>` and `credit-memo <idOrNumber>`.
- Behaviour: status ≠ `Draft` → throw `"<kind> <number> is already <status>; nothing changed"` with **no PUT**; else `PUT /v1/{kind}s/{id}/post` body `{}` → `assertSuccess` → re-GET and print status, amount, taxAmount, balance, plus the warning that Posted memos cannot be unposted or deleted on this tenant.

- [ ] **Steps:** failing tests (Draft→PUT once; Posted→throws with zero PUT calls; output includes balance; prod without flag blocked via real `buildProgram()`) → implement → build+test → commit `feat(zdf): post debit-memo / credit-memo (AC-2)`.

---

### Task 9: `apply` / `unapply credit-memo` (AC-3)

**Files:** Modify `src/commands/memo-actions.ts`; Create `src/helpers/memo-apply.ts`; Test `src/__tests__/helpers/memo-apply.test.ts`, `commands/memo-actions.test.ts`.

**Interfaces:**
- Produces (`memo-apply.ts`): `toCents(n: number): number` (`Math.round(n*100)`); `planApplication(cm: { number: string; status: string; unappliedAmount: number }, target: { kind: 'invoice' | 'debit-memo'; number: string; status: string; balance: number }, requested?: number): { amount: number }` — requires both `Posted`; default amount = lesser of the two (in cents); throws (no partial) when `requested` > CM unapplied **or** > target balance, or amount ≤ 0, with a message naming both figures, e.g. `"Cannot apply 100.00: credit memo CM… has 86.67 unapplied and invoice INV… has 0.52 open"`.
- Commands: `apply credit-memo <cm> (--invoice <inv> | --debit-memo <dm>) [--amount <n>]` and `unapply credit-memo <cm> (--invoice <inv> | --debit-memo <dm>) --amount <n>` (amount required, > 0). Exactly one target flag. `apply`: resolve CM (`resolveMemo`) and target (`GET /v1/invoices/{key}` → `id`,`balance`,`status`; or `resolveMemo('debit-memo',…)`), print `CM unapplied: x | target open balance: y` **before any write**, `planApplication`, then `PUT /v1/credit-memos/{id}/apply` with `{ invoices: [{ invoiceId, amount }] }` or `{ debitMemos: [{ debitMemoId, amount }] }` → re-GET both and print new CM unapplied + target balance. `unapply`: same body shape to `/unapply`; print before/after.
- Fixtures encoded as unit tests (mocked API): CM 86.67 → DM 87.19 gives CM unapplied 0, DM balance 0.52; CM 86.67 → invoice open 2600 gives 2513.33; `--amount 100` from an 86.67 CM refused with exit code 1 and zero PUT; invoice open 0.52 vs default → applies 0.52 (cap) and the printed message names the open balance.

- [ ] **Steps:** failing tests → implement → build+test → commit `feat(zdf): apply/unapply credit memos with balance checks (AC-3)`.

---

### Task 10: Safe cross-tenant snapshots (AC-6)

**Files:** Modify `src/helpers/file-io.ts`, `src/helpers/dependency-graph.ts` (`fetchAndWrite`), `src/program.ts`, `src/helpers/command-runner.ts`, `src/commands/debit-memos.ts`, `src/commands/credit-memos.ts`; Test `file-io.test.ts`, `dependency-graph.test.ts`, memo command tests, `integration/cross-tenant-env-map.test.ts` (must stay green).

**Interfaces:**
- Produces (`file-io.ts`): `setOutputDirOverride(dir: string | undefined): void` — `getOutputDir()` precedence: override → `ZDF_OUTPUT_DIR` → default. Global options in `program.ts`: `--output-dir <path>`, `--force`; `runCommand` calls `setOutputDirOverride(opts.outputDir)` and `setForceOverwrite(opts.force === true)` unconditionally.
- Produces (`dependency-graph.ts`): `setForceOverwrite(b: boolean): void`; in `fetchAndWrite`, **only for `action === 'pull'`** and a CROSS_TENANT resource: if the target file exists, has a `_zdf` map, its own `id` equals `_zdf[X].id` for some env `X ≠ active`, and has no `_zdf[active]` entry → throw `"<file> holds <X> data; pulling from <active> would overwrite it. Use --output-dir <path> or --force."` unless forced. Push/create re-fetches (cross-tenant flow) are unaffected.
- `create debit-memo|credit-memo … -f <file> --map-to <resource-or-path>`: after success writes `_zdf[activeEnv] = {id, key}` onto the named local snapshot (a path, or a memo number resolved via `readResourceFileByIdOrName`), preserving its other env entries (`setEnvEntry` merges); missing snapshot → error before any network call.

- [ ] **Steps:** failing tests (guard refuses prod-file ← StagingUAT pull; allows same-env re-pull; `--force` allows; `--output-dir` redirects; `--map-to` merges without losing other env; push-path regression) → implement → build+test → commit `feat(zdf): output-dir/force overwrite guard and --map-to for memo create (AC-6)`.

---

### Task 11: Internal docs and skills

**Files:** Modify `zdf/CLAUDE.md` (resource-coverage matrix, "Credit-memo / debit-memo creates", Production write policy, data-query body section — remove the "does not yet download" limitation, new verbs `post/apply/unapply`, global flags `--zuora-version/--output-dir/--force`, data-query policy decision, update-notes), `zdf/README-ZDF.md` (commands, flags, limitations, FINT-17214 walkthrough; note the interim manual payment-unapply steps for AC-3.5), `zdf/TODO.md` (mark gap items done; record AC-3.5 as deferred), root `CLAUDE.md` ("Shipping state" now says ZDF/NDF are merged to `main`; mention new ZDF verbs), `skills/zuora/SKILL.md` (teach the new verbs, Draft-first flow, apply/unapply refusal rules, `--zuora-version`, tax-lines review, never post in prod without the flags), and the dev-flow contract section in `zdf/TODO.md` (live testing now writes to intQA on self-created records only; never StagingUAT/Production). **Do not** touch external-facing/Confluence docs — those wait for the merge (memory `zdf-post-merge-external-docs`).

- [ ] **Steps:** edit; `grep -rn "does not yet download\|requires --invoice <invoiceId>\|read-only" zdf/CLAUDE.md zdf/README-ZDF.md zdf/TODO.md skills/zuora` to find stale statements; run `cd zdf && npm run build && npm test`; commit `docs(zdf): document memo post/apply/unapply, standalone create, version header, data-query download`.

---

### Task 12: Adversarial verification (controller dispatches a dedicated agent)

- [ ] Dispatch one agent whose only job is to break Tasks 1–10 starting from "they are wrong": hostile bodies (nested tax keys, wrong-shape charges, non-numeric/NaN/negative/huge amounts, 0.005 rounding, memo numbers with odd characters), double-post, apply to a Draft, unapply more than applied, `--map-to` on a missing/foreign file, `X-Amz-` strings in unexpected job fields, `--zuora-version` leakage between consecutive in-process runs, production-block bypass attempts through each new verb, and unit-level fuzz via Vitest. It writes failing tests for every confirmed defect; implementers fix; re-review. No network, no Zuora writes.

### Task 13: Live intQA verification — writes allowed ONLY in intQA, only on records this run creates

- [ ] **Step 1: Isolate.** Create `/tmp/zdf-intqa/config.json` from `~/.zdf/config.json` keeping only `intQA`; `chmod 600`; export `ZDF_CONFIG_PATH`, `ZDF_OUTPUT_DIR=/tmp/zdf-intqa/out`. Run `cgeaa zuora auth env` and confirm the name is `intQA` and `isProduction=false` before any write. Abort if not.
- [ ] **Step 2: Recreate the FINT-17214 fixtures in intQA** (all new records, no existing record used): own product + charge via `template product`/`create product` (Commerce body, see `zdf/CLAUDE.md`), a parent account and a child account (`parentId`), a Posted invoice on the parent (`create invoice --post`, accounting fields in body) with an item amount 2600, a credit memo on the parent (invoice-scoped, 86.67), and a child-account replica credit memo (standalone, 86.67). Use a `TestRecord`-style name prefix `ZDF-DM-<date>` on everything.
- [ ] **Step 3: Exercise every AC end to end:** standalone DM Draft (AC-1.1–1.6, record tax lines printed + autoPay read-back + `_zdf` on `-f`, and under `--zuora-version 330.0` with the other charge shape), standalone CM (AC-1.8), `post` (AC-2 incl. already-posted refusal), `apply` CM→invoice and CM→DM, over-application refusal, `unapply` then re-`apply`, `list credit-memos/debit-memos` (AC-5.2), a bill run on the test account (AC-5.1 counts, zero-doc warning with a past target date, working debit-memo lookup — record the endpoint for Task 6), `data-query` SELECT on the test account (AC-7: file downloaded, `grep -r "X-Amz-Signature\|X-Amz-Security-Token" $ZDF_OUTPUT_DIR` returns nothing), `pull` overwrite guard (AC-6.1) and `--map-to` (AC-6.2). Note: the 0.52 tax figure in AC-1.7 depends on StagingUAT's Avalara configuration; in intQA assert instead that the printed total/tax equal the API's returned values.
- [ ] **Step 4: Feed discoveries back** (taxation-items path, debit-memo bill-run lookup, whether memo GET accepts numbers) to implementers as fix tasks; re-run affected steps.
- [ ] **Step 5: Clean up** what is deletable (Draft memos: cancel then delete; invoices/products/accounts per `zdf/CLAUDE.md`), delete `/tmp/zdf-intqa`, and write the list of undeletable leftovers (Posted memos, accounts) with ids into the final report. Confirm in the report that no StagingUAT/Production call was made (check `--debug` logs / config contained only intQA).
- [ ] **Step 6:** whole-branch final review on the most capable model; one fix wave; push branch (no PR/merge unless the user asks).

---

## Self-review (spec coverage)

AC-1→T7 (+T1), AC-2→T8, AC-3→T9, AC-4→T1, AC-5.1→T6, AC-5.2/5.3→T5, AC-6→T10, AC-7→T3, AC-8→T4, AC-9→T2 (+T7–T9 wiring tests), docs/skills→T11, adversarial + live flow→T12/T13. AC-3.5 optional payment-unapply: deliberately deferred (documented in T11). Types checked: `MemoKind`, `Rec`, `resolveMemo`, `zuoraVersionAtLeast`, `isWriteInvocation`, `READ_ONLY_INVOCATIONS` are each defined once and referenced consistently.
