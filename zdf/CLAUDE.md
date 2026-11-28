# ZDF — Claude Code Context

ZDF (Zuora Development Framework) is a TypeScript CLI that syncs Zuora billing objects
to local JSON files, edits them, and pushes changes back — with dependency-aware traversal.
See `README-ZDF.md` for the full user-facing reference and `TODO.md` for known limitations and
open work items.

## Tech stack

- TypeScript, CJS output (`"type": "commonjs"`)
- Node16 module resolution — **all internal imports use `.js` extension** even for `.ts` source
- Commander.js with `getOrCreate(program, name, desc)` pattern for nested verb→resource subcommands
- Vitest — `vi.hoisted(() => vi.fn())` for all mock variables
- Build: `tsup bin/zdf.ts --format cjs --out-dir dist`
- Entry point: `bin/zdf.ts` → compiled to `dist/zdf.js`

## Key helpers

| File | Purpose |
|------|---------|
| `src/helpers/dependency-graph.ts` | `resolveAndSync(resource, id, action, visited?)` — fetch + traverse; returns `boolean` (true = top-level resource was fetched). Also exports cap constants and setters. |
| `src/helpers/updatable-fields.ts` | `filterUpdatableFields(resource, data)` — strip read-only fields before PUT |
| `src/helpers/file-io.ts` | `writeResourceFile`, `readResourceFile`, `renameResourceFile`, `deleteResourceFile`, `resolveFilePath`, `getOutputDir` |
| `src/api/client.ts` | `apiGet`, `apiPost`, `apiPut`, `apiDelete`, `apiQuery` (ZOQL via `POST /v1/action/query`); cap constants `APIQUERY_MAX_ROWS`. `setZuoraVersion(v)` / `getZuoraVersion()` / `zuoraVersionAtLeast(n)` — the global `--zuora-version <v>` flag (or `ZDF_ZUORA_VERSION`; the flag wins) adds a `zuora-version` header to **every** request; with neither set, no header is sent and the tenant default API version applies. `extractZuoraErrors`/`handleAxiosError` surface the API error body **by default** (not just under `--debug`): error entries' text is read from `message ?? title ?? detail` (the Workflows API uses `title`), and when the message would be a bare `HTTP {status}` it appends a 500-char raw-body snippet so no error body is ever fully swallowed |
| `src/auth/config.ts` | `getActiveEnv()` — reads `~/.zdf/config.json` or CI env vars (see below) |
| `src/auth/token.ts` | `ensureToken(env, force?)` — fetches/caches OAuth token; `force=true` bypasses expiry |
| `src/helpers/command-runner.ts` | `runCommand(program, fn)` — wraps every action; thrown `Error` → `output.error` + `process.exit(1)` |
| `src/helpers/zuora-response.ts` | `assertSuccess(res, label)` — checks `res.success` (lowercase envelope); `assertReadSuccess(res, label)` — checks for absence of `success:false` / `reasons`/`errors` (used for responses with no `success` field, e.g. Workflows API, Settings API) |
| `src/helpers/delete-guard.ts` | `checkDeleteAllowed(resource)` — throws on Zuora-API-blocked deletes; `checkTenantSupported(resource, verb)` — throws on tenant-config-blocked creates |
| `src/helpers/progress.ts` | `ora`-based progress spinner, inert when stdout is not a TTY |
| `src/helpers/memo-standalone.ts` | Standalone charge-based memo create (`--account`): `resolveCreateMode` (flag matrix), `buildStandaloneBody` (tax/read-only/item-key rejection, account resolution, autoPost/autoPay confirmation, charge normalisation via `normalizeChargeLines`), `createStandaloneMemo` (duplicate-run guard, read-back, autoPay mismatch warning, tax-line display, `_zdf` recording) |
| `src/helpers/memo-apply.ts` | Pure integer-cents money maths for `apply`/`unapply credit-memo`: `parseAmount`, `planApplication` (refuse, never cap, an explicit over-amount; default = lesser of CM unapplied and target open balance), `planUnapplication`, `fmtMoney` |
| `src/commands/memo-actions.ts` | `post debit-memo\|credit-memo`, `apply credit-memo`, `unapply credit-memo`; `resolveMemo` (GET by id or number); `putNonIdempotent` (adds the "may have been recorded … re-check before retrying" hint to non-4xx failures of post/apply/unapply PUTs) |
| `src/helpers/memo-map-to.ts` | `--map-to` for memo create: `prepareMapTo` (resolve/validate before any network call) and `applyMapTo` (never throws; records `_zdf[active] = {id, key}` onto a named snapshot) |
| `src/helpers/list-memos.ts` | `list credit-memos\|debit-memos` (`--account` required; `--date`, `--source-id`, `--status`); case-insensitive response-key match; pagination loop guard; honours `--max-items` |
| `src/helpers/bill-run-documents.ts` | `waitForBillRun` (poll to a terminal status; timeout returns the last record with a warning; tolerates 3 consecutive poll failures) and `listBillRunDocuments` (invoices and credit memos a run generated; debit memos are not attributable on this tenant) |
| `src/helpers/reason-text.ts` | `reasonText(e)` — never-throw conversion of an Error / API reason object / cause chain to readable text (cycle- and depth-guarded); used for dependency-failure messages and the memo flows |
| `src/helpers/redact.ts` | `redactPresigned(value)` — replaces presigned-S3 URLs (any string containing `X-Amz-`) and the `dataFile` key with `<redacted>` before a data-query job is written to disk or debug-logged |
| `src/helpers/snapshot-options.ts` | Per-invocation state for global `--output-dir` / `--force` (dependency-free so `runCommand` can set it without importing mocked modules); re-exported via `file-io.ts` / `dependency-graph.ts` |

## Pagination / traversal caps

Three named, exported constants that can be overridden at runtime via CLI flags
(`--max-rows`, `--max-nodes`, `--max-items`) or the `--no-caps`/`--unbounded` flag:

| Constant | Default | Location | Bounds |
|---|---|---|---|
| `APIQUERY_MAX_ROWS` | 5000 | `src/api/client.ts` | ZOQL `queryMore` pagination |
| `MAX_TRAVERSAL_NODES` | 500 | `src/helpers/dependency-graph.ts` | `resolveAndSync` dependency walk |
| `FETCH_ALL_ITEMS_MAX` | 5000 | `src/helpers/dependency-graph.ts` | `fetchAllItems` pagination |

Each cap emits `output.warn` (never throws) when hit. Passing `--no-caps` sets all three
to `Infinity` with a single warning printed.

## Critical API decisions

### Legacy object endpoints for product catalog

The Zuora v1 REST API does **not** support PUT for products, product rate plans, or
product rate plan charges. The legacy `/v1/object/` endpoints must be used for all writes:

| Resource | pull | push / create / delete |
|----------|------|------------------------|
| product | `GET /v1/object/product/{id}` | push: `PUT /v1/object/product/{id}` · create: `POST /commerce/products` (Commerce API — see below) · delete: `DELETE /v1/object/product/{id}` |
| product-rate-plan | `GET /v1/object/product-rate-plan/{id}` | push: `PUT /v1/object/product-rate-plan/{id}` · create: `POST /v1/object/product-rate-plan` · delete: `DELETE /v1/object/product-rate-plan/{id}` |
| product-rate-plan-charge | `GET /v1/object/product-rate-plan-charge/{id}` | push: `PUT /v1/object/product-rate-plan-charge/{id}` · create: `POST /v1/object/product-rate-plan-charge` · delete: `DELETE /v1/object/product-rate-plan-charge/{id}` |

The object endpoints return **PascalCase** field names (`Name`, `ProductId`,
`EffectiveStartDate`). The `filterUpdatableFields` allowlists are written in PascalCase.
The push response uses `{ Success: boolean; Errors?: [...] }` (PascalCase) — handled
inline in each command (not via `assertSuccess` which checks lowercase `success`).
The delete response returns lowercase `{ success, id }` — handled via `assertSuccess`.

### Product create — Commerce API (not the legacy catalog endpoint)

> Note: the `cgeaa zuora template product` scaffold is currently rejected by the Commerce API on intQA
> (F5, pre-existing; see `TODO.md` "Known limitations / follow-ups"). The body documented below is what
> works.

The legacy `POST /v1/catalog/products` is **disabled (405)** on the intQA tenant. `create product`
instead uses the modern **Commerce API** `POST /commerce/products`, which creates the product, its
plan, and its charge in a single call:
- **Body is snake_case** (`start_date`, `charge_model`, `end_date_condition`, `bill_cycle`, …) — a
  distinct schema from the legacy PascalCase object model. It is posted **verbatim** from the local
  file; `filterUpdatableFields` is NOT applied.
- **Response is the product object directly** — HTTP 200 with `{ id, state, plans: [{ id,
  productRatePlanCharges: [{ id }] }] }` and **no `success` field**. Guarded with
  `assertReadSuccess` (like `contact` create), then read the lowercase `res.id`.
- **Tenant requires** (live-verified 2026-08-14): `pricing` as an object keyed by currency
  (`{ "flatAmounts": { "USD": 10 } }`, not an array); a full `accounting` block with all 8 finance
  accounts non-blank (`accounting_code`, `deferred_revenue_account`, `recognized_revenue_account`,
  `unbilled_receivables_account`, `contract_asset_account`, `contract_liability_account`,
  `contract_recognized_revenue_account`, `adjustment_liability_account`, `adjustment_revenue_account`);
  and required custom fields (product: `item__c`, `productfamily__c`; charge: `pobidentifier__c`,
  `pobname__c`). The caller supplies these in the local JSON file. Valid accounting-code names and
  custom-field values are tenant-specific (query `/v1/accounting-codes` and existing products).
- **Delete** uses the legacy `DELETE /v1/object/product/{id}` (live-verified to remove a
  Commerce-created product) — the Commerce API has no delete endpoint.

### Response envelope patterns

Not all Zuora endpoints return `{ success: boolean }`:

| Pattern | When used | Guard |
|---|---|---|
| `{ success: true/false, reasons?: [...] }` | Most v1 write endpoints | `assertSuccess` |
| `{ Success: true/false, Errors?: [...] }` (PascalCase) | Legacy `/v1/object/` creates and pushes | Inline check in each command |
| Direct resource object (no `success` field) | Workflows API (PUT/DELETE), contact create (`POST /v1/contacts`), Settings API (billing-template PUT/DELETE) | `assertReadSuccess` |
| `{ id, success }` lowercase | Product-rate-plan-charge delete via `/v1/object/` | `assertSuccess` |

Using the wrong guard causes silent failures. When adding a new command, check what the
endpoint actually returns before choosing a guard.

### Tenant-config guards

`src/helpers/delete-guard.ts` exports two guard functions — `checkTenantSupported(resource, verb)`
and `checkDeleteAllowed(resource)`. **Both maps are currently empty** (no resource is blocked): the
formerly-blocked creates were all resolved — `create product` via the Commerce API and
`create invoice` by passing accounting fields in the body — and `create subscription` /
`delete subscription` were removed entirely (see below). The functions and their (empty) maps are
retained so future tenant-blocked resources can be added in one place.

### Subscription: no create / no delete (removed)

`subscription` supports **pull and push only**. `create subscription` and `delete subscription`
were removed as permanently unsupported: Orders-enabled tenants disable the legacy
Subscriptions-API create (`53000010`), and Zuora exposes no DELETE endpoint for subscriptions at
all. Manage subscription lifecycle via the Orders API (`create order`) / the Zuora UI.

### ZOQL queries

Product catalog child lookups use ZOQL via `apiQuery<T>(zoql)`:
- Rate plans for a product: `SELECT Id FROM ProductRatePlan WHERE ProductId = '${id}'`
- Charges for a rate plan: `SELECT Id FROM ProductRatePlanCharge WHERE ProductRatePlanId = '${id}'`
- Contacts for account: `SELECT Id FROM Contact WHERE AccountId = '${id}'`
- Bill runs for account: `SELECT Id FROM BillRun WHERE AccountId = '${id}'`

`apiQuery` does NOT honor ZOQL `LIMIT` clauses — `/v1/action/query` paginates all matching
rows regardless. Use `APIQUERY_MAX_ROWS` / `--max-rows` to bound pagination.

**Natural-key resolution for `pull` (catalog).** `pull product|product-rate-plan|product-rate-plan-charge`
accepts a natural key (SKU/Name) OR an internal id. `resolveCatalogId(resource, keyOrId)`
(`src/helpers/catalog-resolve.ts`) returns the arg unchanged if it matches a Zuora internal id
(`/^[0-9a-f]{32}$/i`), else ZOQL-resolves it: product by `SELECT Id FROM Product WHERE SKU = '…' OR
Name = '…'`, rate-plan/charge by `Name`. 0 rows → clear not-found error; >1 → ambiguous error listing
the candidate ids. Keys are single-quote-escaped via `escapeZoqlString` (extracted from `upsert.ts`
`searchByKey`). **Limitation:** a SKU/Name that is itself 32-hex is treated as an id (the object-GET
then fails loudly — never a silent wrong record). `list products` (`SELECT Id, SKU, Name,
EffectiveStartDate FROM Product`) is the discovery path for finding the current id.

### Invoice / credit-memo / debit-memo items

Sub-items are fetched and **embedded inline** in the pulled file for human reference
(`invoiceItems`, `creditMemoItems`, `debitMemoItems`). They are **stripped from push
bodies** — Zuora rejects them in a PUT request. `filterUpdatableFields` handles this
via the allowlist (items arrays are not in the allowlist).

**Item fetch key difference (live-verified):** `/v1/invoices/{id}/items` returns the array
under `invoiceItems`; `/v1/credit-memos/{id}/items` and `/v1/debit-memos/{id}/items` return
theirs under `items`. The `fetchAllItems` call in `dependency-graph.ts` uses different
`itemsKey` values accordingly.

### Credit-memo / debit-memo creates

`create credit-memo|debit-memo <name>` has **two mutually exclusive paths**; exactly one of
`--invoice <invoiceId>` or `--account <accountNumber|accountId>` is required (neither, or both, throws
before any network call).

**1. Invoice-scoped (`--invoice`)** — `POST /v1/credit-memos/invoice/{invoiceKey}` /
`POST /v1/debit-memos/invoice/{invoiceKey}`. The memo is always created on the **invoice's owner**, so
it cannot land on a different account (e.g. after a subscription ownership change). The invoice must be
**Posted** (a Draft source is rejected: "Invoice is not posted"). The file is posted verbatim and must be
`{ "items": [ { "invoiceItemId, amount, skuName } ] }` — **each item requires `invoiceItemId`,
`amount`, and a non-blank `skuName`** ("SKU name is blank" otherwise). Get `invoiceItemId` from
`GET /v1/invoices/{id}/items`. **Create is live-verified** (Draft memo with items). `--auto-pay` and
`--post` are rejected here (standalone-only). Unlike the standalone path, the invoice-scoped create
writes **no `_zdf` entry into the `-f` file** (live-verified on intQA 2026-11-25, F10); use `--map-to`
(standalone) or record the new id yourself.

**2. Standalone charge-based (`--account`)** — `POST /v1/credit-memos` / `POST /v1/debit-memos` with
`charges[]` (implemented in `src/helpers/memo-standalone.ts`; origin: FINT-17214 gap G1, see
`ZDF-GAP-ANALYSIS-FINT-17214.md`). The memo lands on the named account. Flags: `--account`, `--auto-pay`
(debit memos only), `--post`, `-f/--file`, `--map-to`. Rules (all enforced **before** any network call):
- The body must carry a non-empty `charges[]`; each line needs `productRatePlanChargeId` + positive
  `amount` (or the older `chargeId` + `memoItemAmount`; a line mixing both shapes is rejected). ZDF
  rewrites each line to the shape the active API version expects (`chargeShapeFor` in
  `memo-standalone.ts`): **no version set** → `chargeId`+`memoItemAmount`; **`330.0`** (any version
  >= 330) → `productRatePlanChargeId`+`amount`; **any other version is unverified → lines are sent as
  written, with a warning** (validation still runs). *Tenant matrix, live-verified on intQA 2026-11-25
  (pre-fix run, raw API behaviour):* default, 224.4, 258–310 accept the old shape; 256.0 rejects
  `memoItemAmount`, 257.0 and 329.0 reject `chargeId`+`memoItemAmount` (`53920021 Invalid parameter(s)`);
  330.0 accepts the new shape. The behaviour is **non-monotonic** (so a `>= 330` threshold was wrong for
  256.0–329.x), and numbers like 258–310 are probably not real versions and fall back to the tenant
  default. *Normalization behaviour re-verified live on intQA 2026-11-27 (24/24 checks):* unset + new-shape
  file → sent `chargeId`+`memoItemAmount`, accepted; `330.0` + old-shape file → sent
  `productRatePlanChargeId`+`amount`, accepted; `257.0` → lines sent as written with exactly one warning,
  the new shape **accepted** and the old shape rejected (`53920021`). So as-written mode works below 330
  when the user writes the new shape. Not re-probed: 256.0 / 329.0 in as-written mode. Earlier
  gap-analysis observation (Production API, G1): each shape is rejected by the other's version.
- `taxItems` / `taxAutoCalculation` are **rejected at any depth** (even `false`/`[]`) — the tax engine
  (Avalara) always calculates tax on charge-based memos; Zuora rejects both fields on this path.
- Invoice-scoped item arrays (`items`, `invoiceItems`, `debitMemoItems`, `creditMemoItems`) and
  read-only fields (`id`, `number`, `memoNumber`, `status`, `invoiceId`, `totalAmount`, `taxAmount`,
  `balance`, `createdDate`, `updatedDate` — typically present because the file is a *pulled* memo) are
  rejected with a message naming them. `_zdf` is stripped before send.
- Exactly one account field is sent: `--account` that is 32 hex chars → `accountId`, else
  `accountNumber`; a conflicting same-type body value is an error, the other-type field is dropped.
- **Default = Draft.** `autoPost` is `true` only with `--post`; a body `autoPost:true` without `--post`
  is refused. `autoPay` (debit memo) is `false` unless `--auto-pay`; a body `autoPay:true` without the
  flag is refused (an account's `autoPay:true` is inherited otherwise, risking a real card charge on an
  offsetting memo). After create ZDF reads the memo back and warns on an `autoPay` mismatch.
  `--auto-pay` on a credit memo is an error.
- **Duplicate-run refusal:** if the body file already has `_zdf[<active env>].id`, the create is refused
  (it was already created here). Remove that entry to create another on purpose. There is no override
  flag. On success `_zdf[active] = {id, key}` is written back to the file (to the `-f` file itself when
  `-f` is used).
- After the create ZDF prints status / total / tax total and the **tax lines** (name, jurisdiction, rate,
  amount, tax date) fetched per memo item, then — for a Draft — the next-step hint (`post …` or
  `delete …`; tax-line printing re-verified live 2026-11-27). *Tenant facts, live-verified on intQA 2026-11-25:* the tax-line endpoint is
  `GET /v1/{credit|debit}-memos/{id}/items/{itemId}/taxation-items` with the lines under `data`
  (`fetchTaxLines`); `/v1/{kind}-memo-items/{itemId}/taxation-items` does not exist. The same lines are
  also embedded in `GET /v1/{kind}s/{id}/items` as `creditTaxItems` (credit memos) / `taxItems` (debit
  memos). If the fetch fails the create still succeeds and ZDF prints `Could not fetch tax lines: …`.

**Draft → inspect tax → post flow.** Because tax cannot be dictated, the only safe flow is: create Draft,
review the tax lines, then `post` (or `delete` the Draft). **Posted memos can never be unposted or
deleted on this tenant** (`BILLING_DOCUMENT_UNPOST_DISABLED` — FINT-17214 gap analysis), so `--post` on
create is the exception, and ZDF warns that tax can no longer be inspected. This holds for the
memo/invoice `delete` verbs only: `delete account` on intQA is **asynchronous** (the account shows
`Canceled` for ~10 s, then disappears) and **cascade-deleted the account's Posted invoices and Posted
credit/debit memos (and their applications)** — observed on intQA 2026-11-25 and re-observed 2026-11-27
(task 13 F9); not documented Zuora behavior. `account`
is a financial resource, so this stays gated on production (`--allow-prod-financial` + confirmation).

*Tenant behavior observed once on intQA 2026-11-27 — verify before relying on it:* posting a
bill-run-generated credit memo was followed one second later by a separate Draft invoice (from an earlier
bill run on the same account) becoming Posted. ZDF sent nothing to the invoice; the cause is server-side
and undocumented. The invoice (and its order) then could no longer be deleted, so clean up via the account
cascade. Root cause (core Zuora vs an intQA workflow) was not determined.

**List and bill-run document discovery.** `list credit-memos|debit-memos --account <key>` (account number
or id; required) `[--date yyyy-mm-dd] [--source-id <billRunNumberOrId>] [--status <s>]` prints a
tab-separated table (`number status amount taxAmount unapplied|balance`). `--date` is sent as
`creditMemoDate` / `debitMemoDate` (both honored server-side, as is `accountId`); `--status` is
filtered client-side and is **case-insensitive**. `--source-id` takes the bill-run **number** (credit
memos only): a 32-hex id is resolved to the number via `GET /v1/bill-runs/{id}`, the number is sent as
`?sourceId=` and also matched client-side. `list debit-memos --source-id` is **refused** before any
request — debit memos carry no bill-run link on this tenant. *Behaviour re-verified live on intQA
2026-11-27 (24/24 checks):* `--source-id` by number and by 32-hex id (one `GET /v1/bill-runs/{id}`),
lowercase/uppercase `--status`, wrong-run / bogus-number → 0 rows, unknown bill-run id → clear error, and
the debit-memo refusal with zero requests. Pagination follows `nextPage`, stops at
`--max-items` with a warning. `create bill-run` polls the run to a terminal status (default timeout 10
min, poll 3 s) and prints the **invoices and credit memos** it generated (`--no-wait` skips both); debit
memos are not attributable, so it prints a `debit memos: not attributable …` line with a
`list debit-memos --account … --date …` hint. An `Error` status fails the command with the run's error
text, a timeout prints a partial-result warning, and a completed run with no invoices/credit memos warns
("generated no invoices or credit memos … target date …"). The report, the debit line (and its runnable
hint) and the zero-document warning were re-verified live on intQA 2026-11-27.

*Tenant facts, live-verified on intQA 2026-11-25 (task 13 Q2–Q4):* list response keys are lowercase
(`creditmemos` / `debitmemos`; ZDF reads them case-insensitively); a credit memo from a bill run stores
the bill-run **number** in `sourceId` (`source: "BillRun"`), and `GET /v1/credit-memos?sourceId=` works
only with that number (the 32-hex id returns 0); debit memos have **no `sourceId` field** and
`GET /v1/debit-memos?sourceId=` returns HTTP 200 `success:false` 50000020 "Cannot resolve parameter";
the ZOQL `DebitMemo` table does not exist (`INVALID_TYPE`), so `pull bill-run` traverses invoices and
credit memos only (traversal re-verified live 2026-11-27: the credit memo is pulled, no dependency warning). `sourceType=` is rejected as a list parameter. Data Query: the table is `billingrun`
(number column `billingrunnumber`), `debitmemo` has no bill-run column. `GET /v1/bill-runs/{number}` does
**not** accept the number (use the id). HTTP-200 `success:false` list responses throw (`listByKey`).

**Post / apply / unapply** (`src/commands/memo-actions.ts`):
- `post debit-memo|credit-memo <idOrNumber>` → `PUT /v1/{kind}s/{id}/post`. Refuses a memo that is not
  `Draft` ("is already X; nothing changed"). Re-reads and prints
  `Posted — <kind> <number>: status, amount, taxAmount` plus `balance` (debit memo) or `unappliedAmount`
  (credit memos have no `balance`); the output for both kinds was re-verified live on intQA 2026-11-27.
  The "already Posted; nothing changed" refusal was live-verified 2026-11-25 (pre-fix code); its
  number-in-message form was not re-run live (the re-verification was blocked from re-posting) —
  unit-tested only. *Tenant facts, live-verified on intQA 2026-11-25:* `GET /v1/credit-memos/{key}`,
  `/v1/debit-memos/{key}` and `/v1/invoices/{key}` accept the **number** as well as the id (an unknown
  number → HTTP 200 `success:false` 50000040); `resolveMemo` and apply/unapply rely on it. Bill runs do
  not (`GET /v1/bill-runs/{number}` → 50000040; use the id).
- `apply credit-memo <cm> (--invoice <inv> | --debit-memo <dm>) [--amount <n>]` →
  `PUT /v1/credit-memos/{id}/apply` with `{invoices:[{invoiceId,amount}]}` or
  `{debitMemos:[{debitMemoId,amount}]}`. Exactly one target flag. Both documents must be **Posted**;
  balances (`unappliedAmount` of the CM, `balance` of the target) are read first, a missing/non-numeric
  balance is refused rather than guessed. All comparisons are in integer cents. An explicit `--amount`
  is applied exactly or **refused — never silently capped** — if it exceeds the CM's unapplied amount or
  the target's open balance (the message names both figures). Without `--amount` the default is the
  lesser of the two, announced; a default of 0 is "Nothing to apply". `--amount` accepts a plain decimal
  > 0 with at most 2 decimals (no exponent, sign, or sub-cent). *Tenant fact (FINT-17214 gap analysis):*
  an invoice that is already paid has little open balance (INVCG01597313 had 0.52 open of 2,599.48), so
  a larger credit memo cannot be fully applied without first reversing part of the payment.
- `unapply credit-memo <cm> (--invoice|--debit-memo) --amount <n>` → `PUT …/unapply`; `--amount` is
  required. Same balance-line output.
- **`putNonIdempotent` hint:** for these three non-idempotent PUTs, a 4xx or a 200 `success:false` is a
  definite refusal and is reported as-is; anything else (network error, timeout, 5xx) may have been
  committed by Zuora, so the error is extended with "may have been recorded … re-check before retrying".
- **Payment unapply is NOT implemented (deferred, gap-analysis AC-3.5).** Interim workaround: in the
  Zuora UI, open the payment, unapply it from the invoice, then re-run `apply credit-memo`.

**Delete** (`delete credit-memo` / `delete debit-memo`) — RESOLVED 2026-08-21, status-aware
cancel-then-delete. Zuora only deletes a **Canceled** memo and only cancels a **Draft** one, so
the command GETs the memo first: `Draft` → `PUT /v1/{memo}s/{id}/cancel` → `DELETE`; already
`Canceled` → `DELETE`; any other status (`Posted`, `Error`, `PendingForTax`, `Generating`,
`CancelInProgress`, or missing) → rejected with a clear message (no blind DELETE). No unapply
step is needed — a Draft memo isn't applied to its invoice yet (application happens on posting).
Status spelling is Zuora's single-L `Canceled`. **Live-verified end-to-end (2026-08-21):**
account → Posted invoice → Draft credit + debit memos → `cgeaa zuora delete {memo}` (GET → cancel →
delete) → both confirmed gone, throwaway account cascade-deleted. Branches also unit-tested.

**Known limitations / follow-ups** (template-product scaffold rejected by the Commerce API, scary
"Failed to re-fetch…" after a successful delete, PascalCase error keys, payment unapply, the
`deleteStaleSourceFile` risk, deferred minors, and the 2026-11-25 / 2026-11-27 live-verification record): see
`zdf/TODO.md` "Known limitations / follow-ups".

### Invoice create / delete

**Create** (`create invoice`): `POST /v1/invoices` with a **flat single-invoice object**
(`{ accountNumber, invoiceDate, invoiceItems: [...] }` — NOT an `invoices: [...]` wrapper). The
success response is a flat invoice object that includes `success: true` AND `id` → guarded with
`assertSuccess`, then read `res.id`. The body is posted **verbatim** from the local file. The
tenant does not default the accounting settings, so **each invoice item must carry** (live-verified):
`amount` (the amount field is `amount`, not `chargeAmount`/`unitPrice`); date fields in
`yyyy-MM-dd HH:mm:ss` format; a `revenueRecognitionRuleName` (e.g. `"Recognize upon invoicing"`);
and 8 accounting codes (`deferredRevenueAccountingCode`, `recognizedRevenueAccountingCode`,
`unbilledReceivablesAccountingCode`, `contractAssetAccountingCode`, `contractLiabilityAccountingCode`,
`contractRecognizedRevenueAccountingCode`, `adjustmentLiabilityAccountingCode`,
`adjustmentRevenueAccountingCode`). This is the caller's responsibility in the JSON file — the CLI
injects nothing EXCEPT: the `--post` flag injects `status: "Posted"` into the body so the invoice is
created Posted. Default (no flag) creates a **Draft** invoice. `--post` prints a warning because a
Posted invoice is not deletable (see below). Posting only works at create time — there is no working
endpoint to post an already-existing Draft invoice on this tenant (`PUT status`/`invoiceStatus`
rejected, `/post` 405).

**Invoice lifecycle on this tenant (live-verified — note it's inverted from intuition):**
- `PUT /v1/invoices/{id}/cancel` succeeds ONLY on **Draft** (Draft → Cancelled); it FAILS on Posted
  ("Only invoices with Draft status can be cancelled").
- `DELETE /v1/invoices/{id}` succeeds ONLY on Cancelled/Split.
- Net: **Draft invoices are deletable** (cancel → delete); **Posted invoices are NOT deletable at
  all** (reverse them with a credit memo).

**Delete** (`delete invoice`): first `GET /v1/invoices/{id}` to check status. If not-found
(`success:false`) → throw not-found. If `status === 'Posted'` → throw a clear "cannot delete Posted;
reverse via credit memo" error (no cancel/delete attempted). Otherwise (Draft/Cancelled): (1)
`PUT /v1/invoices/{id}/cancel` — on `success:false` warn and continue (an already-cancelled invoice
still deletes); (2) `DELETE /v1/invoices/{id}`. The DELETE returns a `jobId`, but that job is **NOT**
queryable at `/v1/async-jobs/{jobId}` (live-confirmed: always `success:false` "Cannot find response
for job"). Completion is confirmed by **polling the invoice resource for disappearance** —
`GET /v1/invoices/{id}` every 2s (max 30) until it returns `success:false`. Do NOT reintroduce
async-jobs polling for invoices.

### order push body unwrapping

`GET /v1/orders/{orderNumber}` wraps the data under an `order` key in the response.
The push command unwraps it before filtering: `rawFull['order'] ?? rawFull`. `push order`
only works on orders in Draft or Scheduled status — Completed orders are rejected by Zuora.

### bill-run push / no delete

Zuora has no PUT endpoint for bill runs. `push bill-run` re-fetches (same as pull) rather than
writing anything. **There is no `delete bill-run` command** (removed 2026-08-21): Zuora only
deletes Pending/Canceled runs, but an API-created run reaches Completed almost immediately, so a
delete would always be rejected — the command was removed instead of left as a failing stub.

### Data Query job creation body

`create data-query` posts `{ query, outputFormat: 'JSON', compression: 'NONE', retries: 3,
output: { target: 's3' } }` to `POST /query/jobs`. **LIVE-VERIFIED on intQA 2026-11-16** by probing
each variant: the job submits (200) and polls to `queryStatus: completed` with a pre-signed `dataFile`
URL. **All five fields are required** — `query`, `outputFormat` (JSON|CSV|TSV), `compression`
(NONE|GZIP), `retries`, and `output.target`. `target: 's3'` means **Zuora's own managed result store**
(not a customer S3 bucket); Zuora writes the result there and hands back the `dataFile` URL.
**Every body missing `output` 400s `"Unable to process JSON"`** — verified for `{query,outputFormat,
compression}` (the field-rename-only fix), `{…,retries}` (no output), and `{query}` alone. So do NOT
drop `output` or `retries`. (The original `{ queryString }` was wrong on two counts — field name AND
the missing `output`/`retries`.)

**Result download (FINT-17214 G7).** `create data-query <name> [-f <sql>] [--format JSON|CSV]` (default
JSON) polls the job, then — on `completed` — downloads `dataFile` with a plain GET that sends **no
`Authorization` header** (the bearer token is never sent to S3) and writes the result next to the job
file: `data-queries/<jobId>.jsonl` (JSON lines) or `.csv`, capped by `MAX_DOWNLOAD_BYTES`. The job JSON
is written **redacted** (`redactPresigned`: `dataFile` and any string containing `X-Amz-` →
`<redacted>`) because the presigned URL carries temporary AWS credentials (4-hour expiry; the
FINT-17210 leak). `--debug` request/response logging is redacted the same way and a failed download is
rethrown sanitized (axios errors embed the URL). A failed job surfaces the server's `errorMessage`
(re-fetching the job if the poll response lacked it); `0 rows` is a warning. Only SELECT SQL is
accepted (`assertSelectOnly`, client-side, before any HTTP call): the statement must start with
`SELECT` (or `WITH … SELECT`), more SQL after a `;` (multi-statement) is rejected, and whole-word
DML/DDL keywords (`INSERT UPDATE DELETE DROP ALTER CREATE TRUNCATE MERGE GRANT REVOKE EXEC EXECUTE CALL`)
outside string literals / quoted identifiers / comments are rejected (`deleted_at` is fine).
`create data-query` is therefore a read-only invocation (no production confirmation); `delete data-query`
still confirms. *Live-verified on intQA 2026-11-25 (download, redaction, failed job) and the SELECT download/redaction re-verified 2026-11-27; the pre-network refusals were verified 2026-11-25 only:* `.jsonl` and `--format CSV` downloads work, no
presigned URL reaches disk, no bearer header is sent to S3, a failed job prints `errorMessage` and exits
non-zero, and non-SELECT/multi-statement SQL is refused with zero requests. Completed/failed jobs cannot
be deleted (`not in accepted or in_progress status`). Remaining known gaps and follow-ups are listed in
`TODO.md` "Known limitations / follow-ups".

### Workflows API — export/import model

Base path `/workflows` (not `/v1/api/workflows`). Workflows are handled via the **export/import**
API so the local file is the FULL, recreatable definition, not just metadata:

- **ID resolution (`resolveWorkflow` in `commands/workflows.ts`)** — pull/push/delete accept a
  workflow **definition ID** or a **version ID**. Try definition interp first: `GET
  /workflows/{X}/export` (200 ⇒ X is a definition; `activeVersionId` is read straight from the
  export body's `workflow.id` — no separate `/versions` call). On a definition-not-found 404, try
  version interp: `GET /workflows/{X}` → `{definitionId, version, status}`; `status` compared
  case-insensitively — Active ⇒ target the active version, Inactive ⇒ target that older version
  (exported via `GET /workflows/{defId}/export?version=<number>`). Neither ⇒ throw `No workflow or
  version found for ID <X> in tenant <name>.` Collision precedence: definition interpretation wins.
  `list workflows` uses `GET /workflows/{defId}/versions` (`data:[{id,definitionId,version,status}]`).
- **File naming / round-trip** — `pull` writes `<sanitizedName>_<definitionId>.json` and logs the
  resolution. `push`/`delete` resolve a version ID to its definition, then locate the local file by
  definition ID via `findLocalFile` (accepts `<defId>.json` from `create` AND `<name>_<defId>.json`
  from `pull`) — do NOT revert to `readResourceFile(RESOURCE, id)`, which only finds `<id>.json` and
  breaks the pull→push round-trip (`workflow` has no natural-key id-scan fallback).
- **pull** → `GET /workflows/{id}/export` → writes `{ workflow_definition, workflow, tasks,
  linkages }`. (NOT `GET /workflows/{id}`, which returns only metadata + active_version.)
- **create** → `POST /workflows/import` with the export JSON body → creates a **NEW** workflow
  (new definition id; import never updates in place). Response is the workflow object directly
  (no `{success}` envelope) → `assertReadSuccess`, read `res.definitionId ?? res.id`. An import
  payload must contain **≥1 task and ≥1 linkage** (empty arrays are rejected 400).
- **push** → `POST /workflows/{id}/versions/import?version=<next>&activate=true` with the edited
  `/export` body. This imports the edited definition as a **new active version** of the existing
  workflow, applying **task/linkage logic AND version settings** — Zuora's supported in-place edit.
  The `version` is a **query param** (must be numerically greater than every existing version;
  `nextWorkflowVersion()` bumps the highest major → `<major+1>.0`, override with `--version`);
  `activate=true` (default; `--no-activate` to skip) makes it the active version in the same call.
  Response is the workflow object directly (no `{success}`) → `assertReadSuccess`. Each push adds a
  version (Zuora keeps history). CAUTION: `POST /workflows/import` (no `/{id}/versions`) instead
  creates a whole NEW workflow definition — that's `create`, not `push`.
- **delete** → `DELETE /workflows/{id}` → returns `{ success, id }` → `assertSuccess`.
- **Live-verified end-to-end (2026-08-21):** authored from scratch → create → pull → **push that
  ADDS a task** (re-pull confirmed the new task graph is the active version, version bumped
  1.0→2.0) → delete → confirm-gone. (An earlier note that logic couldn't be edited in place was
  WRONG — it missed the `?version=` query param on the versions/import endpoint.)

### Settings API (billing-template)

**Three template types:** invoice, credit-memo, debit-memo — each accessed via its own endpoint
(`/settings/{invoice|credit-memo|debit-memo}-templates`, NOT `/v1/`-prefixed). Responses have no
`{success}` envelope. HTML templates only — `pull billing-template` base64-decodes
`base64EncodedTemplateFileContent` to the design JSON and writes it as `<sanitizedName>_<id>.json`
with a local-only `_zdfTemplateType` marker (one of `"invoice"`, `"credit-memo"`, `"debit-memo"`).
The marker is **always stripped** before any body is sent to Zuora. Pull auto-detects the type by
trying each endpoint in order (invoice → credit-memo → debit-memo); push/create/delete read the
marker to route to the correct endpoint. The push allowlist is explicit because the Settings API
rejects any unexpected key.

### orders list — account filtering

`list orders --account <key>` uses `GET /v1/orders/subscriptionOwner/{accountKey}`. The
generic `GET /v1/orders?accountId=...` filter is ignored server-side by this tenant.
The account→orders traversal in `dependency-graph.ts rulesAccount` uses the same endpoint.

### orders account key vs. internal id

`resolveAndSync('order', orderNumber, action)` uses the order NUMBER as the identifier
(e.g. `O-01339581`), not an internal UUID. This is different from most resources which use
internal UUIDs.

## Dependency graph rules (summary)

`resolveAndSync` uses a visited-set (`Set<string>`) to prevent loops and returns `true` if
the TOP-LEVEL requested resource was fetched, `false` otherwise. Only the top-level call's
result drives the command's exit code — child traversal failures warn and continue (so a
partial failure in a bill-run's invoice children does not abort the parent pull).

Key traversal rules:
- **account pull** → contacts (ZOQL), orders (subscriptionOwner), subscriptions, invoices, credit-memos, debit-memos, bill-runs
- **account** (always) → parent account if `parentId` set
- **order** (always) → parent account (via `GET /v1/accounts/{accountNumber}` → `basicInfo.id`), order line items, subscriptions
- **product** (always) → product-rate-plans (ZOQL)
- **product-rate-plan** (always) → parent product; pull also → charges (ZOQL)
- **product-rate-plan-charge** (always) → parent product-rate-plan
- **invoice/credit-memo/debit-memo** push/delete → parent account; invoice/credit-memo also → bill-run (invoice via `billRunId`, credit-memo via `sourceId`) on every action
- **bill-run** (always) → parent account, invoices (ZOQL), credit-memos (`GET /v1/credit-memos?sourceId=<billRunNumber>`). No debit-memo traversal (no link on this tenant; ZOQL `DebitMemo` is INVALID_TYPE — live-verified on intQA 2026-11-25; the traversal fix re-verified live 2026-11-27)

**Standalone (no edges, never traversed):** `workflow`, `billing-template`, `data-query`. These
are absent from `ENDPOINTS`/`applyRules` in `dependency-graph.ts` entirely, so they are always
fetched/written alone regardless of `--no-dependency`. This is intentional and matches use
case 1 (config editing pulls a workflow/template without dragging in unrelated objects). Adding
a traversal edge for one of these would be a behavior change, not a bug fix.

**Dependent-pull failure collection.** Every discovery lookup runs through `traverseCategory`
(wraps the ZOQL/GET in try/catch), and individual child fetch failures are attributed via a
`parent: {resource,id}` threaded into `fetchAndWrite`. Both push into a per-pull
`dependencyFailures` collector (reset at each top-level `resolveAndSync`, i.e. `parent ===
undefined`). When the top-level traversal finishes, `emitDependencyFailureSummary()` logs ONE
consolidated `output.warn` per parent: `Some dependent objects of <parent> were not pulled: <cat>
(<reason>); …`. The primary object still succeeds (a failed category never aborts the pull);
`getDependencyFailures()` exposes the structured list (used in tests). This generalizes the old
`rulesBillRun`-only tolerance to ALL parents and makes the omissions visible.

Use `--no-dependency` to skip all traversal. Essential for large accounts.

## Updatable-fields allowlist notes

- `contact`: strips `id`, `accountId`, `accountNumber` (read-only)
- `subscription`: only header-level fields; rate plan changes require the Orders API
- `order`: only `category`, `description`, `orderDate`, `reasonCode`; Draft/Scheduled only
- `product` / `product-rate-plan` / `product-rate-plan-charge`: PascalCase keys; `ChargeType` and `ChargeModel` are NOT updatable on charges
- `invoice`: header fields only (`autoPay`, `comments`, `dueDate`, `invoiceDate`, `paymentTerm`, `transferredToAccounting`); no items arrays
- `credit-memo`: `comment`, `excludeFromAutoApplyRules`, `reasonCode`, `transferredToAccounting` only — `creditMemoDate` and `autoApplyUponPosting` are rejected by Zuora PUT on Posted memos (live-verified; removed from allowlist)
- `debit-memo`: `autoPay`, `comment`, `paymentTerm`, `reasonCode`, `transferredToAccounting` only — `debitMemoDate` and `dueDate` are rejected by Zuora PUT on Posted memos (live-verified; removed from allowlist)
- Custom fields (`__c` suffix) always pass through regardless of allowlist
- Resources with no allowlist entry (`workflow`, `billing-template`) pass through unfiltered

## Resource coverage

| Resource | pull | push | create | delete | list |
|----------|------|------|--------|--------|------|
| account | ✓ | ✓ | ✓ | ✓ | |
| contact | ✓ | ✓ | ✓ (direct object response, no envelope; uses `assertReadSuccess`) | ✓ | |
| subscription | ✓ | ✓ | — (removed; use Orders API) | — (removed; no Zuora DELETE endpoint) | |
| order | ✓ | ✓ (Draft/Scheduled only) | ✓ | ✓ | ✓ |
| order-line-item | ✓ | ✓ | | | |
| product | ✓ (SKU/Name or id) | ✓ | ✓ (Commerce API `POST /commerce/products`) | ✓ (`DELETE /v1/object/product/{id}`) | ✓ (`list products`) |
| product-rate-plan | ✓ (Name or id) | ✓ | ✓ (`POST /v1/object/product-rate-plan`) | ✓ | |
| product-rate-plan-charge | ✓ (Name or id) | ✓ | ✓ (requires `POBIdentifier__c` + `ProductRatePlanChargeTierData`) | ✓ | |
| invoice | ✓ | ✓ | ✓ (`POST /v1/invoices`; accounting fields required in body) | ✓ (cancel-then-delete; disappearance poll) | |
| credit-memo | ✓ | ✓ | ✓ (`--invoice <id>` invoice-scoped, `skuName` per item; OR `--account <key>` standalone charge-based, Draft by default) | ✓ (Draft→cancel→delete; Cancelled direct; Posted rejected) | ✓ (`list credit-memos --account …`) |
| debit-memo | ✓ | ✓ | ✓ (`--invoice <id>` invoice-scoped, `skuName` per item; OR `--account <key>` standalone charge-based, Draft by default) | ✓ (Draft→cancel→delete; Cancelled direct; Posted rejected) | ✓ (`list debit-memos --account …`) |
| bill-run | ✓ | re-fetch (no PUT) | ✓ (⚠ executes real billing; waits and reports generated invoices/credit memos; `--no-wait` to skip) | — (removed; API-created runs reach Completed, undeletable) | |
| workflow | ✓ | ✓ | ✓ | ✓ | ✓ (`GET /workflows`, paginated, read-only) |
| billing-template | ✓ (HTML only) | ✓ | ✓ | ✓ | ✓ |
| data-query | ✓ | | ✓ (submits SELECT job, downloads result; `--format JSON\|CSV`) | ✓ (cancels job) | |

Memo action verbs (not CRUD columns): `post debit-memo|credit-memo <idOrNumber>`,
`apply credit-memo <cm> --invoice|--debit-memo [--amount]`, `unapply credit-memo <cm>
--invoice|--debit-memo --amount` (see "Credit-memo / debit-memo creates"). Payment unapply: not implemented.

See `TODO.md` "Tenant-config limitations" for details on the ✗ blocked entries and what
would need to change to enable them.

## Scope & promotion — why ZDF is NOT a CI/CD pipeline

ZDF is a **developer CLI for interacting with Zuora tenants** (one active tenant at a time — the
selected `auth` environment), not a promotion pipeline. It has exactly three in-scope use cases:

1. **Config editing** — pull/push `workflow` and `billing-template` between Zuora and the IDE,
   so they can be edited with Claude Code or other AI tooling.
2. **Test data** — sync financial/test data (account, contact, subscription, order,
   order-line-item, invoice, credit-memo, debit-memo, bill-run) into **lower** environments for QA
   and bug repro. `push` is a cross-tenant **upsert** for the resources with a stable unique key
   (account, product, invoice, credit-memo, debit-memo): it resolves the record's id in the ACTIVE
   tenant via the in-file `_zdf` env-id map (verify) or a natural-key search, then updates it; if it
   doesn't exist there it creates it. See "Cross-tenant env-id map / upsert" below and
   README-ZDF.md → "Cross-Tenant Sync". Both paths are supported: the create-into-empty-target case
   is handled by per-resource **create-shape adapters** (`src/helpers/create-shape.ts`) that
   transform the *pulled* GET shape into the create-API body (account, invoice, credit/debit-memo) —
   so a net-new record can be created in a lower env from a pulled file. **product** is the
   exception: its net-new creation still needs `cgeaa zuora template product` + `create` (a Commerce body
   can't be reconstructed from the product object-GET — no plan/charge/pricing/accounting), so
   product cross-tenant is search-by-SKU + UPDATE only.
3. **Targeted automation** — scripted one-off tasks such as creating products (and their rate
   plans / charges) in production from a ticket.

**Resource → use case** (see the "Resource coverage" matrix above for verbs per resource):

| Use case | Resources |
|---|---|
| 1 · config editing | `workflow`, `billing-template` |
| 2 · test data | `account`, `contact`, `subscription`, `order`, `order-line-item`, `invoice`, `credit-memo`, `debit-memo`, `bill-run` |
| 3 · automation | `product`, `product-rate-plan`, `product-rate-plan-charge` |
| utility | `data-query` (submits ZOQL export jobs; standalone, no traversal) |

The product catalog (`product`/`product-rate-plan`/`product-rate-plan-charge`) can also serve as
test data (use case 2); its primary listed use here is prod automation (use case 3).

**Promotion between environments (IntQA → StagingUAT → Production) is handled by Zuora's native
Deployment Manager, outside ZDF** — not by ZDF. See `docs/promotion-deployment-manager.md` for
the design rationale and the key constraint that drove this split.

The short version: an earlier design had ZDF host a `git diff → per-object create/push/delete`
CI/CD pipeline (the removed `sync-diff` feature). We dropped it because Zuora's Deployment
Manager API deploys config at the **component-type** level (whole `workflows`, whole
`productCatalog`, etc.) with **no object-level selection** — so a "promote just this feature's
objects" pipeline cannot be built on that API, and per-tenant internal ids aren't stable
cross-environment identifiers anyway. Deployment Manager already does its own tenant-to-tenant
matching, so promotion is its job, and ZDF stays a surgical, object-level developer tool.

> **Historical note:** the `sync-diff` command (`src/{helpers,commands}/sync-diff.ts` + tests)
> was implemented and then **removed** on 2026-08-19 when promotion moved to Deployment Manager.
> If you find lingering references to it, delete them.

## Production write policy

`src/helpers/command-policy.ts` (pure) classifies each command by **verb**
(`pull`/`list`/`auth` = read; `create`/`push`/`delete`/`post`/`apply`/`unapply` = write — the new memo verbs are classified as writes on the financial `credit-memo`/`debit-memo` resources, so they are **blocked in production without `--allow-prod-financial`**, then confirmed) and **resource class**
(`RESOURCE_CLASS`: config = workflow/billing-template; catalog = product/product-rate-plan/
product-rate-plan-charge; financial = account/contact/subscription/order/order-line-item/invoice/
credit-memo/debit-memo/bill-run; utility = data-query). `decideProductionPolicy(...)` returns
`allow | confirm | block`:

- non-production → `allow` (writes proceed, no prompt);
- production + read → `allow`;
- production + write + **financial** → `block` unless `--allow-prod-financial` /
  `ZDF_ALLOW_PROD_FINANCIAL=true` (then `confirm`);
- production + write + config/catalog/utility → `confirm`;
- production + write + **unknown resource** → `block` (unknown treated as financial; safest).

**Data-query decision (FINT-17214 G7 / AC-7.5):** `create data-query` is listed in
`READ_ONLY_INVOCATIONS` (`create:data-query`) because it only submits a SELECT (non-SELECT SQL is
rejected client-side before any request) and mutates nothing in the tenant — so it needs **no
production confirmation** and does not print the active-environment line. `delete data-query` stays a
write (utility → confirm).

**Active environment line:** before every write invocation (as classified above) `runCommand` prints
`Active environment: <name>` (`output.info`). Reads and `create data-query` do not.

**Wiring:** the program is built in `src/program.ts` (`buildProgram()`); `bin/zdf.ts` is a thin
shim that calls `buildProgram().parseAsync(process.argv)`. `buildProgram` registers a Commander
`preAction` hook that records `{verb, resource}` via `setInvokedCommand()` (verb =
`actionCommand.parent.name()`, resource = `actionCommand.name()`). `runCommand`
(`command-runner.ts`) reads it with `getInvokedCommand()`, calls `decideProductionPolicy`, and on
`block` throws (→ exit 1), on `confirm` calls `confirmProduction(envName, { assumeYes })`.

**Fail-safe when context is missing:** if `getInvokedCommand()` returns `null` (an in-process
caller invoked `runCommand` without going through the CLI hook), the policy can't classify the
resource, so it does NOT silently allow: on a **production** env it warns and requires
confirmation (`confirmProduction` — needs `--yes`/`ZDF_ASSUME_YES` or a TTY, fail-fasts in CI);
on non-production it proceeds. The extracted `buildProgram()` lets the integration test
(`src/__tests__/integration/prod-policy-wiring.test.ts`) drive the real program end-to-end so a
regression in the hook/plumbing fails a test.

**Confirmation** (`src/helpers/production-guard.ts`): `assumeYes` (`-y`/`--yes` or
`ZDF_ASSUME_YES=true`) → proceed with a notice; else if `process.stdin.isTTY` is falsy →
**throw** (never hang in CI); else inquirer prompt, declined → `throw new Error('Aborted by
user.')` (runCommand maps that message to exit 0). See README → "Production Safety" for the
user-facing contract.

## Cross-tenant env-id map / upsert

Moves a resource between tenants despite per-tenant internal ids. In-file `_zdf` map keyed by the
active `auth` env name, each `{ id, key }`; ALWAYS stripped before send (`stripEnvMap`). Scope:
account, product, invoice, credit-memo, debit-memo (upsert); bill-run (id-map on pull only,
`upsertable:false`). Config in `resource-registry.ts` `CROSS_TENANT` (zoqlObject/zoqlKeyField).

Key modules/functions:
- `src/helpers/env-map.ts`: `ENV_MAP_KEY='_zdf'`, `stripEnvMap`, `getEnvEntry`, `setEnvEntry`
  (merges, preserves other envs), `activeEnvName()`, `mergeExistingEnvMap(resource,id,record)` (reads
  the existing local file by its **write filename** `fileNameFor(...)` and folds in OTHER envs'
  entries so the map ACCUMULATES rather than being overwritten by a fresh fetch).
- `src/helpers/upsert.ts`: `crossTenantKeyValue(resource,record)` (body natural key), `searchByKey`
  (ZOQL, single-quote-escaped, 1-row-only), `verifyId` (GET, never throws → bool),
  `resolveTargetId(resource,record) → {id,found}` (verify mapped id → else key-search → else not
  found), `matchInvoiceItems(memoItems,targetItems)` (match by skuName+amount; throws on
  no-match/ambiguous).
- `src/helpers/upsert-command.ts`: shared command glue — `getOrCreate`, prior-map capture, and
  `carryForwardEnvMapToFile` (after write, re-read the file and fold the in-memory prior map's
  other-env entries in — needed because id-keyed resources like product can't re-find the old file).
- `src/helpers/create-shape.ts`: **create-shape adapters** — `toAccountCreateBody` /
  `toInvoiceCreateBody` / `toMemoCreateBody` map a *pulled* GET-shape record to the flat create-API
  body (drop read-only/ids/`_zdf` via allowlists; never spread the raw record). Wired into the push
  CREATE (target-not-found) branch. Field-shape notes (live-verified 2026-08-24): the pulled account
  contact nests its postal code under `zipCode` (not `postalCode`); the pulled invoice item exposes
  its amount as `chargeAmount` (mapped → `amount`); a pulled invoice carries `accountId`, NOT
  `accountNumber`. Product has NO create-shape adapter by design (Commerce body unreconstructable
  from the object-GET) — net-new product = `cgeaa zuora template` + `create`.
- `src/helpers/file-io.ts`: `readResourceFileIfExists` (EXACT filename, no id-scan — for the merge
  lookup) and `readResourceFileByIdOrName` (exact name → `findByStoredId` id-scan fallback,
  non-throwing — for locating a sibling file when the ref may be an id OR a natural key, e.g. the
  invoice→account and memo→invoice FK lookups). `findByStoredId` matches `recordId` OR any
  `_zdf[env].id` — so a record stays findable by its id in ANY tenant it's known in (needed because a
  cross-tenant push re-fetches from the target, changing the file's own id to the target's, while
  sibling FKs still hold the source id).
- `pull` populates `_zdf[active]` centrally in `dependency-graph.ts` `fetchAndWrite` for every
  `CROSS_TENANT` resource. `push`/`create` in the account/product/invoice/memo commands do the
  upsert (see R6/R7 rulings in the plan / commit messages).
- **FK remap:** invoice→account resolved by the pulled invoice's `accountId` (a SOURCE-tenant id →
  the sibling account file found via `findByStoredId`'s `_zdf`-aware match → its `_zdf[active].key`
  = target accountNumber, injected on the CREATE branch — accountNumber isn't in the invoice PUT
  allowlist so the update branch skips it); memo→invoiceItemId via the source-invoice file's
  `_zdf[active]` + `matchInvoiceItems`.

**Verification reality (live-verified A→B, 2026-08-24, intQA↔StagingUAT — two real tenants on
rest.test.zuora.com):**
- **account** — create-into-empty via `toAccountCreateBody` (pull in intQA → push in StagingUAT
  where absent → CREATED), plus UPDATE + idempotent re-push (PUT the mapped id, no duplicate); `_zdf`
  accumulated both envs' distinct ids. (An earlier raw-pulled-body push was rejected — the adapter
  is what makes create-into-empty work.)
- **invoice** — create-into-empty via `toInvoiceCreateBody` (CREATED in StagingUAT; item amount
  landed correctly via `chargeAmount`→`amount`; account FK resolved from the sibling account's
  `_zdf[StagingUAT].key`; stale source file cleaned up), plus idempotent re-push (PUT).
- **product** — search-by-SKU → UPDATE the pre-existing StagingUAT product (SKU-named file resolved
  the different target id), idempotent.
- No duplicates created (verified counts); all throwaway data deleted in both tenants afterward.
- **credit/debit-memo** cross-tenant create is NOT live-verifiable here: a standalone
  (non-subscription) invoice item has no `skuName`, which the memo item-matcher + invoice-scoped memo
  create both require. Covered by unit + real-filesystem integration tests
  (`cross-tenant-env-map.test.ts`, `memo-cross-tenant-create.test.ts`). `toMemoCreateBody`'s header
  fields (comment/reasonCode/effectiveDate) are therefore not yet live-confirmed on that endpoint —
  the body is a strict superset of the previously-verified `{ items }`, so a rejected field would be
  a one-line trim.

### Pull overwrite guard, `--output-dir`, `--force`, `--map-to` (FINT-17214 G6)

Natural keys (invoice/memo/account numbers) can coincide across tenants, so a pull from tenant B could
silently replace a tenant-A snapshot (only `_zdf` accumulates). `guardForeignSnapshot`
(`dependency-graph.ts`) now **refuses** a *top-level* `pull` when the existing file at the write path
holds ANOTHER environment's data: it has a `_zdf` map, its own id equals `_zdf[X].id` for some env
X ≠ active, and its `_zdf[active].id` is not the incoming record's id. Files without `_zdf`, and files
whose `_zdf[active].id` *is* the incoming record (same-env re-pull; re-pull after a cross-tenant push
into this tenant), are never blocked; push/delete re-syncs of a parent are not guarded. The error says
`Use --output-dir <path> or --force`.
- Global `--output-dir <path>` overrides `ZDF_OUTPUT_DIR` for the run (keep a second tenant's pulls
  apart). It is passed verbatim (no `~` expansion).
- Global `--force` lets the pull overwrite, with a warning that names the previous holder env; `_zdf`
  entries are kept. It is accepted but ignored on non-pull verbs.
- `create debit-memo|credit-memo … --map-to <resource-or-path>` records `_zdf[<active env>] = {id, key}`
  of the **new** memo onto a named local snapshot (an existing file path, or a memo number/id resolved
  under the output dir), keeping other env entries and not touching the snapshot's own `id`. Resolved
  and validated before any network call (refused if the snapshot already maps the active env). With the
  standalone path the create body file is always annotated, and an invoice-scoped create annotates only
  the default (non-`-f`) file, so `--map-to` pointing at that same file is a no-op. A post-create
  failure to write only warns (with the exact `_zdf` JSON to add by hand).

## Test conventions

```typescript
// All mock variables must use vi.hoisted
const mockGet = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({
  apiGet: mockGet, apiPost: vi.fn(), apiPut: vi.fn(), apiDelete: vi.fn(),
  apiQuery: vi.fn(), setDebug: vi.fn(), setMaxRows: vi.fn(), APIQUERY_MAX_ROWS: 5000,
  setZuoraVersion: vi.fn(), // REQUIRED: runCommand calls it for the global --zuora-version flag,
  // so any factory mock of client.js without it breaks every command test. Code that normalises memo
  // charge lines also needs zuoraVersionAtLeast (e.g. vi.fn().mockReturnValue(false)).
}));

// dependency-graph mock (include all exports commands use)
const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/dependency-graph.js', () => ({
  resolveAndSync: mockResolve,
  setNoDependency: vi.fn(), isNoDependency: vi.fn().mockReturnValue(false),
  setMaxTraversalNodes: vi.fn(), setMaxItems: vi.fn(),
  MAX_TRAVERSAL_NODES: 500, FETCH_ALL_ITEMS_MAX: 5000,
}));

// process.exit testing pattern
const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
await expect(makeProgram().parseAsync([...])).rejects.toThrow('exit');
exitSpy.mockRestore();

// resolveAndSync returns boolean — mock true for success, false to simulate top-level fetch failure
mockResolve.mockResolvedValue(true);   // resource was fetched
mockResolve.mockResolvedValue(false);  // resource was NOT fetched → command throws
```

## CI/CD and automation

ZDF is designed for use in GitHub Actions pipelines that sync Zuora configuration
to/from a git repository as part of a deployment workflow.

### Authentication — environment variables (preferred in CI)

Set three environment variables to bypass `~/.zdf/config.json` entirely:

```yaml
env:
  ZDF_CLIENT_ID: ${{ secrets.ZUORA_CLIENT_ID }}
  ZDF_CLIENT_SECRET: ${{ secrets.ZUORA_CLIENT_SECRET }}
  ZDF_BASE_URL: https://rest.zuora.com   # or your tenant-specific URL
  # Optional:
  ZDF_ENV_NAME: production               # label shown in logs (default: "ci")
  ZDF_IS_PRODUCTION: "true"             # set to trigger the production prompt guard
```

When all three are set, `getActiveEnv()` returns an `EnvironmentConfig` built from them
and ignores any config file. The token is fetched and cached in memory for the duration
of the process — **it is not written to disk in this mode** (no `saveUpdatedEnv` is called).

### Output isolation

Set `ZDF_OUTPUT_DIR` to a workspace path so pulled files land in a predictable location:

```yaml
env:
  ZDF_OUTPUT_DIR: ${{ github.workspace }}/zuora-state
```

Files written there (one JSON per resource) become the "source of truth" artifact.
Commit the directory to capture config state, or use it as an input for push operations.

### Exit codes and output parsing

- Exit `0` = success (`✔` message on stdout)
- Exit `1` = failure (`✖` message + error detail on stdout/stderr; thrown Error surfaced by `runCommand`)
- A tenant-config-blocked command exits `1` immediately with a human-readable message
- The bogus-id / resource-not-found path exits `1` with "Failed to pull … (see error above)"

In a pipeline, check `$?` after every `zdf` invocation. The `✔`/`✖` symbols on stdout
are for human readability — rely on exit codes in scripts, not output scraping.

### Commands safe to run in CI (read-only)

(Also `cgeaa zuora list credit-memos|debit-memos --account <key>`; and `create data-query` of a SELECT,
which changes nothing in the tenant and needs no production confirmation — it does write result files
locally.)

These make no writes to Zuora and are safe in any pipeline stage:
```
cgeaa zuora pull <resource> <id> [--no-dependency]
cgeaa zuora list orders [--account <key>] [--limit <n>]
cgeaa zuora list billing-templates
cgeaa zuora auth env
```

### Commands that write to Zuora

Use with explicit intent in deployment stages. Always gate with env checks:
```
cgeaa zuora push <resource> <id>          # updates a resource
cgeaa zuora create <resource> <name>      # creates a new record
cgeaa zuora delete <resource> <id>        # deletes a record
```

### Commands with side effects

```
cgeaa zuora create bill-run <name>        # EXECUTES BILLING — generates real invoices/memos
cgeaa zuora post debit-memo|credit-memo <idOrNumber>   # irreversible (posted memos cannot be unposted/deleted)
cgeaa zuora apply|unapply credit-memo <cm> --invoice|--debit-memo <x> [--amount <n>]
```

The CLI prints a warning before the network call, but in an automated pipeline that warning
may scroll past. Reserve this for dedicated billing-execution stages with explicit approval.

### Minimal GitHub Actions job sketch

```yaml
jobs:
  sync-zuora-catalog:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Build ZDF
        working-directory: zdf
        run: npm ci && npm run build

      - name: Pull Zuora product catalog
        env:
          ZDF_CLIENT_ID: ${{ secrets.ZUORA_CLIENT_ID }}
          ZDF_CLIENT_SECRET: ${{ secrets.ZUORA_CLIENT_SECRET }}
          ZDF_BASE_URL: ${{ secrets.ZUORA_BASE_URL }}
          ZDF_OUTPUT_DIR: ${{ github.workspace }}/zuora-state
        run: |
          ./cgeaa zuora pull product ${{ env.PRODUCT_ID }} --no-dependency
          ./cgeaa zuora pull product-rate-plan ${{ env.PRP_ID }} --no-dependency

      - name: Push updated config to Zuora
        if: github.ref == 'refs/heads/main'
        env:
          ZDF_CLIENT_ID: ${{ secrets.ZUORA_CLIENT_ID }}
          ZDF_CLIENT_SECRET: ${{ secrets.ZUORA_CLIENT_SECRET }}
          ZDF_BASE_URL: ${{ secrets.ZUORA_BASE_URL }}
          ZDF_OUTPUT_DIR: ${{ github.workspace }}/zuora-state
        run: |
          ./cgeaa zuora push product-rate-plan ${{ env.PRP_ID }} --no-dependency
```

### Token persistence in CI

In env-var mode (`getActiveEnv` returns `fromEnv: true`) there is no config file to write
to, so `ensureToken` does NOT call `saveUpdatedEnv` — instead it caches the token in a
module-level in-memory map (`src/auth/token.ts`, keyed by `clientId`), reused for the life
of the process. Within a single process, repeated API calls reuse that cached token; a new
process re-fetches. (Before this was added, `ensureToken` called `saveUpdatedEnv`
unconditionally, which threw `No ZDF configuration found` in env-var mode after the first
successful token fetch — env-var auth was effectively broken. Fixed 2026-08-21; regression
tests in `src/__tests__/auth/token.test.ts`.) For high-throughput pipelines that issue
hundreds of commands, you can still batch into a single Node.js script — see the caveat
below about the production write policy.

> ⚠️ **Such a batching script bypasses the CLI entirely** (`buildProgram`/`runCommand`/the
> preAction hook), so it also bypasses the **production write policy** (financial-write block +
> confirmation). If you write one, do your own environment/resource gating, or route writes
> through `runCommand` so `decideProductionPolicy` still applies. Prefer per-command
> `node dist/zdf.js …` invocations when writing to production.
