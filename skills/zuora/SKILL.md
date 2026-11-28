---
name: zuora
description: >-
  Use for ANY Zuora billing / subscription development work in this repo — accounts,
  subscriptions, invoices, credit & debit memos, bill runs, products & rate plans/charges,
  Zuora workflows (e.g. Delinquency, change-order), orders, data queries, and HTML billing
  templates (invoice, credit-memo, AND debit-memo templates) — via the CGEAA `cgeaa zuora ...`
  CLI (the bundled Zuora Development Framework, "ZDF"). Covers three use cases: (1) editing Zuora
  config (workflows, HTML billing/invoice/credit-memo templates) locally; (2) promoting test data
  across tenants (pull from one, push/upsert into a lower environment); (3) creating product
  catalog objects from a ticket. Trigger on: Zuora, ZDF, `cgeaa zuora`, Zuora Billing / Revenue /
  RevPro, billing, invoice or credit-memo HTML templates, credit/debit memo, subscription, rate
  plan, product catalog, bill run, payment gateway / AutoPay, Zuora workflow, or moving/creating
  any of these between Zuora tenants (IntQA / StagingUAT / Production), or any work in the
  FinSys / FinTech repo's `Zuora/` folder. (For NetSuite-side work — SuiteScript, SDF, custom
  objects — use the `netsuite` skill instead.)
---

# Using ZDF (`cgeaa zuora`)

ZDF is a developer CLI that pulls Zuora objects to local JSON, lets you edit them, and pushes
them back. It talks to **one active tenant at a time** (the selected `auth` environment).
Every command is `cgeaa zuora <args>`.

## Before running anything

- Confirm the CLI is available: `cgeaa zuora --help`. If `cgeaa` isn't found, tell the user to
  run the repo's `./cgeaa-setup` (or `cd zdf && npm install && npm run build`) first — this skill
  does **not** install the binary.
- Check the active tenant before any write: `cgeaa zuora auth env`. Switch with
  `cgeaa zuora auth use <name>`. Add a tenant with `cgeaa zuora auth add` (interactive: prompts for
  name → region → environment type → client id → secret).
- Pulled files land in `./zdf-output/<resource>/` (override with `ZDF_OUTPUT_DIR`). Files are named
  by natural key (accountNumber, invoiceNumber, SKU, …); you may reference a record by its natural
  key **or** its internal id.
- Verbs: `pull`, `push` (update-or-create upsert), `create` (from a local file), `delete`, `list`,
  `template`, plus the memo actions `post`, `apply`, `unapply`. Useful flags: `--no-dependency` (skip
  the child-object tree — essential for large accounts), `--debug` (print every HTTP call),
  `--zuora-version <v>` (send a `zuora-version` header, e.g. `330.0`; env `ZDF_ZUORA_VERSION`),
  `--output-dir <path>` (use a separate output folder for this run).
- Every write prints `Active environment: <name>` first — check it.

## Use case 1 — Config editing (workflow, billing-template)

Pull to local JSON, edit (by hand or with the user), push back to the **same** tenant.

```
cgeaa zuora list workflows                # list all workflows (id, name, status, active version)
cgeaa zuora pull workflow <id>            # full definition via export
cgeaa zuora push workflow <id>            # re-imports edited logic as a new active version
cgeaa zuora pull billing-template <id>    # auto-detects invoice / credit-memo / debit-memo template; decodes HTML design JSON
cgeaa zuora push billing-template <id>    # routes by the local `_zdfTemplateType` marker
```

`billing-template` handles all three HTML template families (invoice, credit-memo, debit-memo):
`pull` auto-detects the type and records it in a local-only `_zdfTemplateType` marker;
`push`/`create`/`delete` use that marker to hit the right Settings API endpoint.

> **Config editing is SAME-TENANT only.** Pulling a workflow or billing-template from one tenant
> and pushing it to another is **not** in ZDF's scope. **Promoting config between environments
> (IntQA → StagingUAT → Production) is done with Zuora's native Deployment Manager, outside ZDF**
> — Deployment Manager promotes at the component-type level (whole `workflows`, whole
> `productCatalog`, etc.), which is the supported path; see `zdf/docs/promotion-deployment-manager.md`.
> ZDF's cross-tenant `push`/upsert (use case 2 below) applies only to **test/financial data** into
> **lower** environments, never to config promotion. (Object-level cross-tenant sync for
> workflow/billing-template is only a roadmap idea — see `zdf/TODO.md` — not a current capability.)

## Use case 2 — Test-data promotion across tenants

Copy data from a source tenant into a lower one. `push` is an **upsert**: it finds the record in the
active (target) tenant via the in-file `_zdf` id map or a natural-key search and updates it, or
creates it net-new if absent. Re-pushing is idempotent. Do NOT strip the `_zdf` block from files —
it maps the record's id per tenant and is stripped automatically before each Zuora call.

```
cgeaa zuora auth use <source>
cgeaa zuora pull account <accountId>          # also pulls its invoices, memos, etc.

cgeaa zuora auth use <target>                 # switch active tenant
cgeaa zuora push account <accountNumber>      # account first (invoices/memos FK to it)
cgeaa zuora push invoice <invoiceNumber>
cgeaa zuora push credit-memo <memoNumber>
cgeaa zuora push debit-memo  <memoNumber>
```

Credit/debit-memo **invoice-scoped** create (`--invoice <id>`) needs a Posted source invoice whose
items carry a SKU (subscription-billed invoices) and lands the memo on the invoice's owner. To put a
memo on a *different* account, use the standalone path below.

**Cross-tenant snapshots.** Natural keys can coincide across tenants, so `pull` **refuses** to overwrite
a local file that holds another environment's data. Pull the second tenant into its own folder with
`--output-dir <path>` (or `--force` to overwrite deliberately), and link a new replica memo to its
source snapshot with `create … --map-to <snapshot-file-or-memo-number>`, which writes
`_zdf.<activeEnv> = {id, key}` for you.

## Use case 2b — Memos: standalone create, post, apply (Draft first)

```
# 1. Create a standalone, charge-based memo on an account. Default = DRAFT, autoPay=false.
cgeaa zuora create debit-memo  <name> --account <acct> [--auto-pay] [--post] [-f body.json] [--map-to <snapshot>]
cgeaa zuora create credit-memo <name> --account <acct> [--post] [-f body.json]
#    -> prints status, total, tax total and the tax lines, plus the next-step hint
# 2. Review the tax. Wrong? discard the Draft:  cgeaa zuora delete debit-memo <id>
# 3. Post it (irreversible):
cgeaa zuora post debit-memo|credit-memo <idOrNumber>
# 4. Offset: apply a Posted credit memo to a Posted invoice or debit memo
cgeaa zuora apply   credit-memo <cm> (--invoice <inv> | --debit-memo <dm>) [--amount <n>]
cgeaa zuora unapply credit-memo <cm> (--invoice <inv> | --debit-memo <dm>) --amount <n>
# Find documents: memos for an account, or what a bill run generated
cgeaa zuora list credit-memos --account <acct> [--date yyyy-mm-dd] [--source-id <billRun>] [--status <s>]
cgeaa zuora list debit-memos  --account <acct> [--date …] [--status <s>]   # no --source-id (refused)
```

Rules to respect (the CLI enforces them; explain them to the user):
- **Draft first.** The tax engine always calculates tax on charge-based memos — `taxItems` /
  `taxAutoCalculation` in the body are rejected — so create Draft, read the tax lines, then post.
  Use `--post` only when the user explicitly accepts not seeing the tax first. **A Posted memo can
  never be unposted or deleted** on this tenant, so keep posting minimal on test runs.
- The body needs `charges[]` (`productRatePlanChargeId` + `amount`; the older `chargeId` +
  `memoItemAmount` is also accepted). ZDF sends the shape the API version wants — new shape iff
  `--zuora-version` is `330.0`+, the old one when no version is set, and any other version is sent as
  written with a warning (unverified for most versions; live-verified: unset → old shape, 330.0 → new shape, and 257.0 accepts the new shape written as-is). Pulled memo files (with `id`, `status`, `items`, …) are
  rejected as a body; build a clean `charges[]` file.
- `--auto-pay` is explicit and debit-memo only (default off, so an offsetting memo cannot trigger a
  card charge). A body `autoPost:true`/`autoPay:true` is refused without the matching flag.
- Re-running a create whose file already has `_zdf.<activeEnv>.id` is refused (duplicate guard).
- `apply` needs both documents **Posted**, shows both balances, and **refuses** (never caps) an
  `--amount` above the credit memo's unapplied amount or the target's open balance; without `--amount`
  it applies the lesser of the two. A paid invoice has little open balance, so expect refusals there.
- If post/apply/unapply fails without a definite Zuora refusal (network/timeout/5xx), the error says
  the request "may have been recorded" — re-check balances/status before retrying.
- **Payment unapply is not implemented** (deferred): do it in the Zuora UI (unapply the payment from
  the invoice), then `apply credit-memo`.
- *Tenant facts, live-verified on intQA 2026-11-25 (code behaviour re-verified 2026-11-27):* tax lines come from `…/items/{itemId}/taxation-items`; memo and
  invoice GETs accept the **number**, but `GET /v1/bill-runs/{number}` does not (use the id); list keys
  are lowercase; credit memos link to a bill run by its **number** in `sourceId`; debit memos have no
  bill-run link (so `list debit-memos --source-id` is refused; use `--account` + `--date`).
- `list … --status` is case-insensitive. `delete account` on intQA is asynchronous and cascade-deletes
  that account's Posted invoices/memos (observed on intQA, not documented Zuora behavior; the "Posted memos
  can't be deleted" rule is for the memo/invoice `delete` verbs); production stays gated.
- Observed once on intQA (2026-11-27): posting a bill-run credit memo also posted a separate Draft invoice
  from an earlier run on the account (server-side, undocumented) — verify before relying on it.
- Invoice-scoped `create … --invoice -f` writes no `_zdf` into the file (use the standalone path with
  `--map-to`). Known limitations: see `zdf/TODO.md`.

`create bill-run` executes real billing, then waits for the run and prints the invoices and credit memos
it generated (`--no-wait` to skip; use `list credit-memos … --source-id <billRunNumber>` later). Debit
memos cannot be attributed to a bill run on this tenant; the output says so and suggests
`list debit-memos --account … --date …`.

`create data-query <name> [-f file.sql] [--format JSON|CSV]` submits a SELECT, downloads the result to
`data-queries/<jobId>.jsonl|.csv` and writes the job JSON with the presigned URL redacted. Result files
may hold tenant data — do not commit them. A read-only SELECT needs no production confirmation.

## Use case 3 — Product-catalog automation

Scaffold a create-shaped file with `template`, fill in tenant-specific values (pricing, accounting
codes, required custom fields), then create.

```
cgeaa zuora template product                  # also: product-rate-plan, product-rate-plan-charge
cgeaa zuora create product <name>             # Commerce API: product + plan + charge
cgeaa zuora pull   product <SKU>              # product files are SKU-named
cgeaa zuora push   product <SKU>
```

## Safety

- Writes to a **Production** tenant are blocked for financial resources unless `--allow-prod-financial`
  is passed, and prompt for confirmation otherwise. This includes `post`, `apply` and `unapply` on memos
  — **never post or apply in production without `--allow-prod-financial` and explicit user approval.** In CI / non-interactive shells add `-y`/`--yes`
  (or `ZDF_ASSUME_YES=true`). Sandboxes need none of this. Always confirm the target with
  `cgeaa zuora auth env` before a write, and prefer a lower environment for test data.
- For CI, authenticate via `ZDF_CLIENT_ID` / `ZDF_CLIENT_SECRET` / `ZDF_BASE_URL` instead of `auth add`.

## Full reference

For every resource, verb, endpoint, flag, and limitation, read `zdf/README-ZDF.md` in the repo.
