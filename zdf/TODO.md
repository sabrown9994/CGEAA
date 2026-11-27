# ZDF — TODO & Known Limitations

This file tracks the standing development process contract, by-design limitations, and
remaining work items. See `CLAUDE.md` for architecture details and `README-ZDF.md` for the
complete user reference.

---

## Required development flow (MUST follow for all substantive work)

**Any substantive change to ZDF (or CGEAA) MUST use this flow** — this is a hard project
requirement, not a suggestion.

**Multi-agent, subagent-driven execution:**
- Break the work into a written plan of discrete tasks.
- Dispatch a **fresh implementer subagent per task** (no shared/inherited context) — give it
  only the task brief, the interfaces it touches, and the global constraints.
- After each task, dispatch an **independent reviewer** that checks both spec compliance and
  code quality. Findings enter a fix loop (resume implementer, re-review) until clean.
- Never let the controller fix code directly — it stays clean for coordination.
- After all tasks, run a **whole-branch final review** on the most capable model, then one
  fix wave + scoped re-review for any findings.

**Dedicated adversarial tester:**
- One agent's sole job is to verify the changes **starting from the assumption they are
  wrong** and actively trying to break them — not to confirm they work.

**Live intQA testing:**
- Verify against the live intQA Zuora sandbox (`rest.test.zuora.com`), which is the active
  environment in `cgeaa zuora auth list` / `~/.zdf/config.json`.
- Reads (`pull`, `list`, `auth`) are always fine. **Writes** (`create`, `push`, `delete`, `post`,
  `apply`, `unapply`) are allowed against **intQA only**, and **only on records the test run itself
  created** (e.g. copies of fixtures made for the run) — **never on pre-existing records, and never
  against StagingUAT or Production**.
- Clean up what is deletable (Draft memos via `delete`, throwaway accounts). **Posted memos cannot be
  unposted or deleted** on this tenant, so keep posting to the minimum needed and apply only to
  documents the run created.
- Set `ZDF_OUTPUT_DIR` (or `--output-dir`) to a temp directory (e.g. `/tmp/zdf-fix-test`) on every live
  invocation — never write test output into the repo or a shared folder. Clean it up after.
- Use `--no-dependency` to isolate single-resource tests and avoid large traversals.

**Verification gates (every task):**
- Ship Vitest tests with every code change (mocks use `vi.hoisted(() => vi.fn())`).
- `cd zdf && npm run build` succeeds and `cd zdf && npm test` passes before a task is done.

---

## FINT-17214 gap items (zdf-dm-enhancements branch)

Source: `ZDF-GAP-ANALYSIS-FINT-17214.md`. Implemented on branch `zdf-dm-enhancements` (pending merge to `main`).

- [x] **G1** Standalone charge-based debit/credit memo create (`create … --account`, `--auto-pay`, `--post`; Draft by default; tax-field/read-only/duplicate guards; version-aware charge shape)
- [x] **G2** `post debit-memo|credit-memo`
- [x] **G3** `apply credit-memo` / `unapply credit-memo` with balance checks (AC-3.1–3.4) — payment unapply (**AC-3.5**) is **deferred**: use the Zuora UI (unapply the payment from the invoice) and then `apply credit-memo`
- [x] **G4** Global `--zuora-version` / `ZDF_ZUORA_VERSION`
- [x] **G5** `create bill-run` waits and reports generated documents (`--no-wait`); `list credit-memos|debit-memos`; readable dependency-failure reasons
- [x] **G6** Pull overwrite guard, global `--output-dir` / `--force`, `create … --map-to`
- [x] **G7** `create data-query` downloads the result (`--format`), redacts presigned URLs, surfaces `errorMessage`; **decision recorded:** a read-only SELECT needs no production confirmation (`READ_ONLY_INVOCATIONS`), `delete data-query` still confirms
- [x] **G8** Installer copies `zdf/` and `ndf/` with `cp -R` so `node_modules/.bin` symlinks survive (`scripts/test-install-symlinks.sh`)
- [x] `Active environment: <name>` printed before every write

### Live verification (intQA)

Verified read/write against **intQA only** (`rest.test.zuora.com`, `isProduction:false`); **no StagingUAT or
Production call was made in either run.**
- **First run, 2026-11-25 (against pre-fix code @5cd2394):** acceptance-criteria checklist **47 PASS, 3 FAIL,
  3 N/A**.
  - The 3 FAILs (all fixed afterwards): AC-5.2 `list … --source-id` (F1), AC-5.1 debit-memo count (F2),
    AC-1.2 version threshold (F3).
  - Separate findings, not among the 3 FAILs: F4 (`pull bill-run` never traversed its credit memos; an extra
    finding), F6 (`post credit-memo` printed `balance=undefined`; a cosmetic PASS), F12 (`--status`
    case-sensitivity; Info).
  - N/A: AC-1.7 (the 0.52 tax figure depends on StagingUAT Avalara; intQA computed 0 tax, so the printed
    values were asserted equal to the API's), AC-2.3 (production block: intQA is the only permitted tenant;
    unit/wiring tests only), AC-7.3 (`.gitignore` check: the output dir was under `/tmp`, not a git repo).
- **Fixes landed** on the branch (commits 8bdcd8b..2dab710).
- **Re-verification run, 2026-11-27 (dist built at 2dab710): 24/24 PASS, 0 FAIL.** Covered live: F1
  (`--source-id` number/id, case-insensitive `--status`, debit `--source-id` fail-fast), F2 (report, debit
  line, zero-document warning, runnable hint), F3 (normalization at unset/330.0, as-written warning at 257.0),
  F4 (pull traversal), F6 (post output), plus regression checks (tax lines, apply/unapply, data-query,
  `--debug` secret scan, `Active environment` line). **Not run live:** re-posting an already-Posted memo
  (blocked; unit-tested only), the production block, 256.0/329.0 as-written behaviour.
- Verified tenant facts (tax endpoint, number lookups, list keys/params, bill-run link, charge-shape matrix)
  are recorded in `CLAUDE.md` and `README-ZDF.md` with provenance "live-verified on intQA 2026-11-25".
- **Leftover test records on intQA (15 in total; cannot be deleted; no business data):**
  - 6 Completed bill runs `BR-00005234`, `BR-00005235`, `BR-00005236` (first run) and `BR-00005237`,
    `BR-00005238`, `BR-00005239` (re-verification). Zuora cannot delete a Completed run; ZDF has no
    `delete bill-run`.
  - 9 data-query jobs: 7 from the first run (Completed/Failed jobs are not deletable) and 2 Completed jobs
    from the re-verification. Job metadata only.
  - Everything else either run created was deleted (Posted documents via the account cascade).

### Known limitations / follow-ups

- **`template product` scaffold is rejected by the Commerce API** (pre-existing, F5, `src/commands/templates.ts`).
  Needed changes (working body is in the live report): add `custom_fields` `Item__c` / `ProductFamily__c` on the
  product (the scaffold's `item__c` is unknown), use `bill_cycle: {type:"default_from_customer",
  period:"bill_cycle_period_month", period_alignment:"align_to_charge", timing:"in_advance"}` instead of
  `"default"`, drop `state`, and use `category: "base"`.
- **`delete` prints a scary `Failed to re-fetch <kind> …: 50000040` before the success line** (F7, pre-existing;
  the expected disappearance is reported as a warning). Deleting a bill-run Draft invoice may also print a
  spurious "Could not cancel invoice" before deleting anyway.
- **PascalCase error keys (`Message` / `Code`) are not parsed** (F8): e.g. `/v1/object` errors print raw JSON
  (`extractZuoraErrors` in `src/api/client.ts`).
- **Payment unapply is not implemented** (AC-3.5): unapply the payment via the Zuora UI/support, outside ZDF.
- **`deleteStaleSourceFile` risk** (pre-existing, `src/helpers/upsert-command.ts`): its any-`_zdf`-id fallback
  can delete the file just written by a push-create on a repeated cross-tenant push-create. Needs a ticket and a test.
- **Invoice-scoped `create credit-memo|debit-memo --invoice … -f` writes no `_zdf` into the file** (F10); use the
  standalone path with `--map-to`.
- **`delete account` on intQA is asynchronous and cascades** to the account's Posted documents (F9);
  observed on intQA, not documented Zuora behavior.
- **Tenant behavior observed once (N1, 2026-11-27) — verify before relying on it:** `post credit-memo` on a
  bill-run-generated credit memo was followed one second later by a separate Draft invoice (earlier bill run,
  same account) becoming Posted. ZDF sent nothing to the invoice; server-side and undocumented; the invoice
  and its order became undeletable (clean up through the account cascade). Consider a `post credit-memo`
  warning when the memo's `source` is `BillRun` (`src/commands/memo-actions.ts`).
- **`list credit-memos|debit-memos --account <unknown>` hides Zuora's reason** (N3): prints `Could not resolve
  account "…" to an id` and the 50000040 "Cannot find entity by key" only shows with `--debug`
  (`src/helpers/list-memos.ts` `resolveAccountId`).
- **Charge-shape "verified" list** could include `257.0 → productRatePlanChargeId+amount` (N2), or 257.0+
  could normalize to the new shape (ruling call; `chargeShapeFor` in `src/helpers/memo-standalone.ts`).
- **`unapply` over-amount is not pre-checked client-side** (F11); Zuora refuses it cleanly (53750030).
- Deferred minors (from per-task reviews and fix waves):
  - Data query: CSV row count wrong for quoted newlines; a cancelled job does not surface `errorMessage`;
    `redact.ts` `X-Amz-` pattern can backtrack on huge keys; JSON-form `access_token` not scrubbed; `ensureToken`
    failures can leave raw AxiosErrors; Bearer scrubber over-redacts.
  - `list`: `toRelative` keeps the base path of `nextPage`; `--source-id` not trimmed/case-normalised and a blank
    credit-memo `--source-id` is silently ignored; `listByKey` `reasonsText` does `String()` on an object message.
  - `reasonText`: no length cap; null `code`/`message` entries print "null"; arrays of Errors render `[{}]`.
  - Bill-run documents: ZOQL quote escaping; `timeoutMs: Infinity` guard; a timed-out run loses its
    still-running context; "WAS created and executed" wording while still processing; `rulesBillRun`
    credit-memo traversal has no pagination.
  - Standalone create: dropped-account-field warning; credit-memo body `autoPay` passthrough; non-atomic `-f`
    rewrite; case-sensitive tax-key/read-only-key matching; no depth cap on the tax walk; no decimal-precision
    check; `parseFloat` accepts `330abc`/`1e3`/`Infinity` as >= 330.
  - post/apply/unapply: PUT id not `encodeURIComponent`'d; no warning if the re-read status is not Posted;
    before-state line omits account/currency; `--amount` rejects `86.670`; the production prompt precedes flag
    validation; the "may have been recorded" hint can be a false positive when auth fails before the PUT.
  - `--map-to` / snapshots: an ambiguous id match silently picks the first; a path-form `--map-to` is not
    kind-checked; snapshot writes are not atomic; no `~` expansion for `--output-dir`; `--force` is accepted
    silently on non-pull verbs.
  - Pulling a `--map-to`-linked replica (its `_zdf[active].id` equals the incoming id) intentionally
    overwrites the other env's snapshot content when the replica lands in the SAME-named file (its natural
    key equals the snapshot's): `guardForeignSnapshot` (`src/helpers/dependency-graph.ts`) deliberately skips
    when `_zdf[active].id` is the incoming record. It is recoverable: `mergeExistingEnvMap` keeps the other
    env's `_zdf` entry (its id), so that snapshot can be re-pulled from its env.
  - Installer test not wired to CI; the symlink test only checks the first `cp` line.


---

## Known limitations (by design)

These are intentional scope boundaries, not defects:

### Resources with limited verb support
- **subscription**: pull + push only (no create/delete) — Orders-enabled tenants block the
  legacy Subscriptions-create API, and Zuora has no DELETE endpoint for subscriptions. Use
  the Orders API (`create order`) for lifecycle operations.
- **order-line-item**: pull + push only (no create/delete) — line items are managed via their
  parent order.
- **bill-run push**: re-fetches the record (same as pull) — Zuora has no PUT endpoint for bill runs.
- **bill-run delete**: not supported — Zuora only deletes Pending/Canceled runs, but an
  API-created run reaches Completed almost immediately, making delete always rejected. Removed
  as a permanently-failing stub.
- **data-query push**: not supported — a data query is a job submission, not a mutable resource.

### Product net-new creation
**Product** cross-tenant push is search-by-SKU + UPDATE only. Creating a net-new product in an
empty target requires `cgeaa zuora template product` + `cgeaa zuora create product` (the Commerce API body
includes plan/charge/pricing/accounting and cannot be reconstructed from the pulled object-GET
shape). See `CLAUDE.md` → "Product create — Commerce API".

### Billing-template format support
**HTML templates only.** WORD-format templates are not pullable — their content is a binary
`.doc` (OLE2 compound file), not editable JSON. `pull billing-template` rejects non-HTML
templates; `create billing-template` always sends `templateFormat: 'HTML'`.

### Order-line-item pull unexercisable on intQA
The `list orders` filters (`--account`/`--status`) use `GET /v1/orders/subscriptionOwner/{accountKey}`,
which returns orders scoped to that account. Order-line-item (`OLI`) child traversal from those
orders works, but a standalone `pull order-line-item <id>` requires an OLI UUID. The intQA
test orders are subscription-based (OLI UUIDs not readily available without a full account
traversal), so direct OLI pull is not regularly exercised live — covered by unit tests only.

---

## Remaining work

### User roll-out feedback — product catalog pull & data-query (reported 2026-11-16)

> **✅ SHIPPED + LIVE-VERIFIED 2026-11-16** on branch `zdf-feedback-fixes` (off `main`@`3900ffb`; merged
> into `rollout`; pushed for a separate `main` PR). All four resolutions done — **A** `pull` natural-key
> resolution (`src/helpers/catalog-resolve.ts`), **B** `list products`, **C** `create data-query` fully
> working (body `{query, outputFormat, compression, retries, output:{target:'s3'}}` + `data`-envelope
> response unwrap — see `CLAUDE.md` "Data Query job creation body"), **D** `list workflows --name`. 517 unit
> tests pass; **live-verified on intQA**: `list products` shows PriceVantage (`8a369dbd…`/`PTL-EDG`),
> `pull product PriceVantage`/`PTL-EDG` resolve→pull (the exact reported commands), and `create data-query`
> submits→polls→`completed` (outputRows=5, dataFile returned). Docs updated (CLAUDE.md + README-ZDF.md).
> The findings below are kept for history. **Correction note:** the first data-query fix (field rename only,
> and a later `retries` removal) 400'd live — `retries` AND `output.target` are both required; fixed in
> `c8fc0e3`. Remaining enhancement (low; **historical — superseded**: `create data-query` now downloads the result and
> redacts the presigned URL, see G7): the CLI wrote the job incl. the `dataFile` URL but did not
> download/parse the result file.

Surfaced during roll-out from a use-case-3 (catalog) read attempt on intQA — pull the PriceVantage
product + its rate plan + charges (`cgeaa zuora pull product PriceVantage`). Three distinct gaps; fix
via the ranked path below. **All three ship via the Required development flow (top of file)** — Vitest
tests with every change, `cd zdf && npm run build && npm test` green, and live intQA **read-only**
verification (resolve + `pull product <SKU>` against the live sandbox; never write).

**Findings**
1. **`pull` has no natural-key resolution — it requires the internal Zuora ID.** `pull product PriceVantage`
   and `pull product PTL-EDG` (the SKU) both fail with `Invalid object id`; `pull product-rate-plan <id>` hits
   `GET /v1/object/product-rate-plan/{id}`, which only accepts the internal ID. This contradicts the README's
   "natural key or internal id" claim (`README-ZDF.md:813-815`) — that only holds for `push`/`delete`, which
   resolve the ID from the local `_zdf`/stored file. On a **first** `pull` there is no local file yet, so the
   internal ID is the only accepted key.
2. **Jira-recorded sandbox IDs are environment-stale.** FINT-14029's intQA rate-plan id
   `f6e6431815f9739fdcd74165f2b2047a` now 404s (`{"size":0,"records":[]}`) — intQA was refreshed since the
   2025 ticket. "Just use the ID from the ticket" can't be trusted → reinforces the need for live name/SKU → ID
   resolution (fix A). (Not itself a code change; context motivating A/B.)
3. **`create data-query` sends the wrong request body — advertised but 100% broken.**
   `src/commands/data-queries.ts:64` posts `apiPost('/query/jobs', { queryString: sql })`. Zuora's **Data
   Query API** expects `query` (not `queryString`), so every job fails `400 Unable to process JSON` — even
   `SELECT Id, SKU, Name FROM Product LIMIT 5`. The field name was copied from the **synchronous** ZOQL helper
   `apiQuery` (`src/api/client.ts:184`, `POST /v1/action/query` with `{ queryString }`) — correct for *that*
   endpoint, but the two endpoints use different schemas.

**Resolution (ranked)**
- **A. PRIMARY — teach `pull` to resolve a natural key via the ZOQL path that already works.** `apiQuery`
  (`src/api/client.ts:184`, `POST /v1/action/query`) is live, fast, and already trusted by dependency
  traversal. In the catalog pull commands (`src/commands/products.ts`, `product-rate-plans.ts`,
  `product-rate-plan-charges.ts`), before the object-GET fallback: if the arg is not a valid internal ID,
  resolve it first —
  - `pull product <key>` → `SELECT Id FROM Product WHERE SKU = '<key>' OR Name = '<key>'`
  - `pull product-rate-plan <key>` → resolve by `Name`
  - `pull product-rate-plan-charge <key>` → resolve by `Name`
  Single-quote-escape the key (reuse the escaping in `upsert.ts` `searchByKey`); 0 rows → clear not-found; >1
  rows → ambiguous error listing the candidate IDs. Makes the documented "natural key or internal id" claim
  true for `pull` and directly fixes the reported command.
- **B. Add a `list products` discovery command** (sibling to `list orders` / `list billing-templates`),
  backed by the same `apiQuery`, printing `Id / SKU / Name / EffectiveStartDate`. Gives operators a way to find
  the current ID without the Zuora UI and without trusting a stale ticket ID (Finding 2).
- **C. Fix the data-query body bug regardless of A/B** (`src/commands/data-queries.ts:64`): send the Data
  Query schema — `{ query: sql, outputFormat: 'JSON', compression: 'NONE', retries: 3 }` — and update the
  assertion in `src/__tests__/commands/data-queries.test.ts:64` (currently pins the wrong `{ queryString }`
  shape). NOTE: Data Query is **async** (returns a result-file URL; historical — the CLI now downloads it, see G7), so
  it's a poor fit for a quick ID lookup anyway — hence A/B are the better primary fixes. Still worth fixing
  since the command is advertised and currently 100% broken. (Full support later = poll the job to `completed`
  + download/parse the result file.)
- **D. Add a `--name <substr>` filter to the already-shipped `list workflows`** (minor enhancement; reported
  2026-11-16 from a workflow-pull-by-name attempt on intQA). The `list workflows` discovery command itself
  **already exists** (`src/commands/workflows.ts:263`, paginated `GET /workflows`) — the roll-out report hit
  the gap only because the installed `cgeaa` bundle predates it (**rebuild to get it**; the same stale-bundle
  cause as the data-query 404s). The one net-new ask is a client-side **case-insensitive substring filter on
  the workflow name** so an operator can run `cgeaa zuora list workflows --name "CoOp Rebate"` to find the
  current tenant workflow-definition ID, then feed it to `pull workflow <id>`. This is a *discovery filter*,
  **not** name→ID resolution — workflow verbs stay ID-only by design (names aren't guaranteed unique; see
  `CLAUDE.md` "Workflows API"). Ship via the ZDF dev flow with a unit test on the filter. (`list products`
  from fix B closes the equivalent catalog gap.)

### Open item
- **Credit/debit-memo cross-tenant create is unit + real-filesystem tested but not yet
  live-confirmed.** Reason: a live A→B run requires a subscription-billed invoice (a standalone
  invoice item has no `skuName`, which the memo item-matcher + invoice-scoped memo create both
  require). This is out of scope for throwaway intQA test data. **Risk:** low — the create body
  is a strict superset of the verified `{ items: [...] }` shape (header fields like
  `comment`/`reasonCode`/`effectiveDate` in `toMemoCreateBody` are additive; a rejected field
  would be a one-line trim).

### Roadmap

- **Default output location: prefer an existing `Zuora/zdf-output` in the FinSys/FinTech repo.**
  Today `getOutputDir()` (`src/helpers/file-io.ts`) resolves the output directory in this order:
  `ZDF_OUTPUT_DIR` env var → `zuora_output_dir` in `~/.cgeaa/config` / `.cgeaa/config` →
  `./zdf-output` relative to the current working directory. Add a smarter default **below** those two
  explicit overrides (both still win): if the repo already has a `Zuora/zdf-output` folder, send
  **all** output there; only create a brand-new `zdf-output` (in the cwd) when no `Zuora/zdf-output`
  exists. Goal: stop scattering a fresh `zdf-output` wherever the command happened to be run when the
  canonical `Zuora/zdf-output` under the repo's `Zuora/` directory already exists.
  - **Design considerations:** locate the repo's `Zuora/` folder (walk up from cwd for a `Zuora/`
    dir, or a repo-root marker) rather than assuming cwd; if `Zuora/` exists but `Zuora/zdf-output`
    does not, that's the one place it's allowed to be auto-created; if no `Zuora/` folder is found,
    fall back to today's `./zdf-output`; `ZDF_OUTPUT_DIR` and `zuora_output_dir` remain explicit
    overrides that take precedence. Ship via the ZDF dev flow with unit tests pinning the full
    resolution order.
  - **Re-reported 2026-11-16 (user roll-out):** running `cgeaa zuora` from inside the repo's `NetSuite/`
    directory created `zdf-output` **under `NetSuite/`** — exactly the cwd-scattering this item fixes. Desired
    behavior: ZDF always resolves to the repo's `FinTech/Zuora/zdf-output` (via the walk-up above) regardless
    of which subdirectory the CLI is invoked from, and reads/writes state there on every session. **Still
    pending — this is unimplemented work, NOT a stale-bundle issue** (unlike the `list workflows` report above).

- **Cross-tenant sync/upsert for `workflow` and `billing-template` via the `_zdf` id-map.**
  Extend the cross-tenant push (today scoped to account/product/invoice/credit-memo/debit-memo) to
  the two config resources, so a *single* workflow or HTML template can be promoted object-by-object
  between tenants (e.g. IntQA → StagingUAT) rather than only edited in place in one tenant.

  **Why it was deliberately left out (design decision 2026-08-19 — see
  `docs/promotion-deployment-manager.md` and CLAUDE.md "Scope & promotion"):** config *promotion*
  was assigned to Zuora's native **Deployment Manager**, and ZDF's `_zdf` cross-tenant upsert was
  limited to use-case-2 financial/test data. The `CROSS_TENANT` registry omits `workflow` and
  `billing-template` for this reason. (The earlier `sync-diff` ZDF-as-pipeline engine was removed.)

  **Why it's still worth doing — the gap Deployment Manager cannot fill:** the DM API is
  **component-type / all-or-nothing** (`workflows: true` deploys *all* workflows; no object-level
  selection), so it cannot promote one workflow or one template. ZDF already has full `workflow`
  CRUD (export/import) and three-type `billing-template` support (`_zdfTemplateType` marker), so
  object-level cross-tenant promotion is a surgical complement to DM's coarse promotion — not a
  replacement. (The promotion doc's own open follow-up also notes it's unconfirmed whether DM
  cleanly promotes billing/invoice *templates* at all.)

  **Design considerations before building:**
  - `workflow` and `billing-template` are NOT ZOQL-queryable billing objects (Workflows API /
    Settings API), so `upsert.ts` `searchByKey` (ZOQL natural-key search) does **not** apply.
    First-time cross-tenant matching (no `_zdf` entry yet) needs a **list-in-target + name match**
    (`list billing-templates`; `cgeaa zuora list workflows` — **now implemented**) — and **workflow names are not guaranteed
    unique** (`resource-registry.ts`), so the id-map is reliable for a known mapping but first-time
    workflow matching is ambiguous and may need an explicit target id / confirmation.
  - Per-tenant internal ids aren't stable cross-environment (`docs/promotion-deployment-manager.md`);
    reuse the existing accumulating `_zdf` map model.
  - Local-only state is already stripped before send (workflow posts its `/export` body;
    billing-template strips `_zdf`/`_zdfTemplateType`), so the marker discipline is in place.
  - Decide create-into-empty vs update-only per resource (workflow create = new definition via
    `POST /workflows/import`; billing-template create = `POST /settings/{type}-templates`).

  Assess against the "Scope & promotion" contract in `CLAUDE.md` before implementing — this is
  additive object-level promotion that sits alongside Deployment Manager, not a new CI/CD pipeline.
