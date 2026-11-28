# Zuora Development Framework (zdf)

A CLI for syncing Zuora configuration and billing objects to local JSON files, editing them, and pushing changes back — with dependency-aware traversal so related records stay consistent.

ZDF is a **developer CLI for interacting with Zuora tenants**, not an environment-promotion pipeline. It covers three use cases: (1) pull/push `workflow` and `billing-template` config for editing in your IDE (incl. with AI tooling); (2) pull/push test/financial data into **lower** environments for QA and bug reproduction; (3) targeted automation such as creating products in production. Promotion between environments (IntQA → StagingUAT → Production) is handled by Zuora's native **Deployment Manager**, outside ZDF — see [`docs/promotion-deployment-manager.md`](docs/promotion-deployment-manager.md).

## Table of Contents

- [Use Cases](#use-cases)
- [Resources & Supported Actions](#resources--supported-actions)
- [Cross-Tenant Sync (env-id map & upsert)](#cross-tenant-sync-env-id-map--upsert)
- [Production Safety](#production-safety)
- [Setup](#setup)
- [Global Flags](#global-flags)
- [Commands](#commands)
  - [auth](#auth)
  - [pull](#pull)
  - [push](#push)
  - [create](#create)
  - [delete](#delete)
  - [list](#list)
  - [template](#template)
- [Resource Reference](#resource-reference)
  - [account](#account)
  - [contact](#contact)
  - [subscription](#subscription)
  - [order / order-line-item](#order--order-line-item)
  - [product](#product)
  - [product-rate-plan](#product-rate-plan)
  - [product-rate-plan-charge](#product-rate-plan-charge)
  - [invoice](#invoice)
  - [credit-memo](#credit-memo)
  - [debit-memo](#debit-memo)
  - [Memo workflow](#memo-workflow-create--review-tax--post--apply)
  - [bill-run](#bill-run)
  - [workflow](#workflow)
  - [billing-template](#billing-template)
  - [data-query](#data-query)
- [Dependency Graph](#dependency-graph)
- [Updatable Fields](#updatable-fields)
- [Output Directory Layout](#output-directory-layout)

---

## Use Cases

ZDF operates on **one Zuora tenant at a time** (the active `auth` environment). It is a
developer CLI, **not** an environment-promotion pipeline — promotion between environments
(IntQA → StagingUAT → Production) is handled by Zuora's native **Deployment Manager**, outside
ZDF (see [`docs/promotion-deployment-manager.md`](docs/promotion-deployment-manager.md)). Within
that scope, ZDF exists for three things:

1. **Config editing** — pull `workflow` and `billing-template` definitions to local JSON, edit
   them in your IDE (including with AI tooling like Claude Code), and push them back.
2. **Test data** — work with an account and its billing objects (contacts, subscriptions,
   orders, invoices, credit/debit memos, bill runs) for QA and bug reproduction in **lower**
   environments. The three verbs are **not** interchangeable (see the box below): `pull` exports,
   `push` updates an object **that already exists in the active tenant**, and `create` seeds a
   **new** object. Financial writes to **production** are blocked by default — see
   [Production Safety](#production-safety).
3. **Targeted automation** — scripted, one-off tasks against a single tenant, most notably
   creating products (with their rate plans and charges) in production from a ticket.

> **`push` is not a cross-tenant importer.** `push <resource> <id>` issues a
> `PUT /{resource}/{id}` against the **active** tenant — it updates an object that already exists
> *there*, by its Zuora id. Zuora ids are assigned per tenant (and re-keyed when a sandbox is
> refreshed), so a file you `pull`ed from tenant A **cannot** be `push`ed into tenant B — the id
> does not exist in B and the call 404s. To put data **into** a lower environment you `create` it
> there (which mints a new id and is subject to the per-resource body requirements in the
> [Resource Reference](#resource-reference)); `pull`/`push` are for **inspecting and round-tripping
> edits within one tenant**. ZDF does not currently auto-remap ids/parent references across
> tenants.

The `data-query` resource is a cross-cutting utility: it submits Zuora Data Query (ZOQL export)
jobs, typically to help extract the data used in use case 2.

---

## Resources & Supported Actions

The table below is the authoritative map of every Zuora resource ZDF touches, which verbs each
supports, and which use case it primarily serves. `✓` = supported; `—` = intentionally not
supported (reason in the [Resource Reference](#resource-reference)).

| Resource | Use case | pull | push | create | delete | list |
|----------|----------|:----:|:----:|:------:|:------:|:----:|
| workflow | 1 · config | ✓ | ✓ | ✓ | ✓ | — |
| billing-template | 1 · config | ✓ | ✓ | ✓ | ✓ | ✓ |
| account | 2 · test data | ✓ | ✓ | ✓ | ✓ | — |
| contact | 2 · test data | ✓ | ✓ | ✓ | ✓ | — |
| subscription | 2 · test data | ✓ | ✓ | — | — | — |
| order | 2 · test data | ✓ | ✓ | ✓ | ✓ | ✓ |
| order-line-item | 2 · test data | ✓ | ✓ | — | — | — |
| invoice | 2 · test data | ✓ | ✓ | ✓ | ✓ | — |
| credit-memo | 2 · test data | ✓ | ✓ | ✓⁶ | ✓ | ✓ |
| debit-memo | 2 · test data | ✓ | ✓ | ✓⁶ | ✓ | ✓ |
| bill-run | 2 · test data | ✓ | re-fetch¹ | ✓ ⚠² | — | — |
| product | 3 · automation | ✓ | ✓ | ✓ | ✓ | — |
| product-rate-plan | 3 · automation | ✓ | ✓ | ✓ | ✓ | — |
| product-rate-plan-charge | 3 · automation | ✓ | ✓ | ✓ | ✓ | — |
| data-query | utility | ✓³ | — | ✓⁴ | ✓⁵ | — |

¹ Bill runs have no PUT endpoint; `push bill-run` re-fetches the record (identical to `pull`).
² `create bill-run` executes **real billing** in the target tenant (generates invoices/memos).
³ `pull data-query` fetches a submitted job's **status**, not editable config.
⁴ `create data-query` submits a job from a local `.sql` file and downloads the result.
⁵ `delete data-query` cancels/deletes a job.
⁶ Two create paths: invoice-scoped (`--invoice`) or standalone charge-based (`--account`). Memos also
  have the action verbs `post`, `apply credit-memo`, `unapply credit-memo` (below).

**Not universal:** `list` is supported by `billing-template`, `order`, `product`, `workflow`, `credit-memo` and `debit-memo` (memos: `list credit-memos|debit-memos --account <key>`). `subscription` and
`order-line-item` have no `create`/`delete` (managed via the Orders API / their parent order).
`data-query` has no `push`. **`bill-run` has no `delete`** — Zuora only deletes Pending/Canceled
bill runs, and an API-created run reaches Completed almost immediately, so a delete would always
be rejected. `workflow` `pull`/`create`/`push` operate on the full **export** definition; `push`
applies edits (including task-graph logic) by importing a new active version — see
[workflow](#workflow). Per-resource endpoints, body requirements, and status constraints are in
the [Resource Reference](#resource-reference).

---

## Cross-Tenant Sync (env-id map & upsert)

Zuora assigns different internal ids to the "same" record in different tenants (and re-keys
sandboxes on refresh), so a record can't be addressed by id across environments. ZDF bridges this
with a per-resource **env-id map** stored in each local file under a `_zdf` key:

```json
"_zdf": {
  "prod":  { "id": "8a1…", "key": "ACG00026617" },
  "intQA": { "id": "9c4…", "key": "ACG00031002" }
}
```

`_zdf` is **local only** and is **always stripped** before any body is sent to Zuora. The map is
keyed by the active `auth` environment's **name**.

**Scope:** `account`, `product`, `invoice`, `credit-memo`, `debit-memo` participate in cross-tenant
**upsert**; `bill-run` gets the id-map on pull only (its `create` runs real billing — not a copy).

**How it works:**
- **`pull`** records `_zdf[activeEnv] = { id, key }` for the pulled resource (the map **accumulates**
  across envs — pulling the same logical record under another env adds that env's entry rather than
  overwriting).
- **`push` = upsert** against the active env:
  1. If the active env's id is already mapped → verify it (GET) and **update**.
  2. Else search the tenant by natural key (accountNumber / SKU / invoiceNumber / memoNumber) — if
     found, adopt its id and **update**; if not, **create**.
- **`create`** stays an explicit create and records `_zdf[activeEnv]` on success.
- **Foreign keys are remapped** to the active env before create: an **invoice**'s `accountNumber`
  is remapped from the sibling local **account** file's active-env key; a **memo**'s
  `invoiceItemId`s are remapped by matching each item to the target invoice's items by
  `skuName` + `amount` (the target invoice is resolved from the memo's source-invoice reference —
  pass `--invoice <sourceInvoice>`). If a referenced parent isn't mapped into the active env yet,
  the command errors clearly (seed/pull the parent first).

**Typical flow (seed/sync a record into a lower env):**
```
cgeaa zuora auth use prod   && cgeaa zuora pull account <id>       # writes accounts/<accountNumber>.json + _zdf.prod
cgeaa zuora auth use intQA  && cgeaa zuora push account <accountNumber>   # upsert into intQA; _zdf.intQA added
```

**Limitations (important):**
- **Both create-into-empty and update are supported.** When a pulled record doesn't exist in the
  target tenant, `push` adapts the *pulled* GET shape into the create-API body (per-resource
  create-shape adapters) and creates it — for `account`, `invoice`, `credit-memo`, and `debit-memo`.
  The created record's id is recorded in `_zdf[targetEnv]`, so a later push updates rather than
  duplicates.
- **`product` is the exception for net-new creation:** a Commerce product body (plans/charges/
  pricing/accounting) can't be reconstructed from the `/v1/object` product GET, so a product that
  doesn't exist in the target must be created with `cgeaa zuora template product` + `cgeaa zuora create` — product
  cross-tenant `push` is search-by-SKU + **update** only.
- `product` files are **SKU-named** (its natural key); `push`/`delete` resolve the tenant-internal
  id from the file's `_zdf`/record before calling the object endpoint (which rejects the SKU).
  `bill-run` files remain **id-named** (no natural-key endpoint; pull + id-map only, no create/update).
- **Live A→B status (intQA↔StagingUAT, 2026-08-24 — two real tenants):** **account** and **invoice**
  create-into-empty (via the adapters, incl. the invoice→account FK remap) are **verified**, along
  with UPDATE + idempotent re-push (no duplicates) for account/invoice and search-by-SKU **update**
  for product. **credit/debit-memo** cross-tenant create is covered by unit + real-filesystem tests
  only — a live A→B run needs a subscription-billed invoice (a standalone invoice item has no
  `skuName`, which the memo item-matcher requires), which is out of scope for a throwaway test.

---

## Production Safety

ZDF applies a **write policy** based on whether the active environment is a production tenant.
An environment is "production" if it was added with a Production env type, or (in CI) if
`ZDF_IS_PRODUCTION=true`. The policy is enforced on the resource being written; **reads
(`pull`/`list`) are always allowed and never prompt.**

| On a PRODUCTION tenant | `pull` / `list` | `create` / `push` / `delete` / `post` / `apply` / `unapply` |
|---|---|---|
| **config** — `workflow`, `billing-template` | allowed | allowed, after confirmation |
| **catalog** — `product`, `product-rate-plan`, `product-rate-plan-charge` | allowed | allowed, after confirmation (this is the "create products in prod" use case) |
| **financial** — `account`, `contact`, `subscription`, `order`, `order-line-item`, `invoice`, `credit-memo`, `debit-memo`, `bill-run` | allowed | **blocked** unless `--allow-prod-financial` (then: after confirmation) |
| **utility** — `data-query` | allowed | `create data-query` (a read-only SELECT) needs **no** confirmation; `delete data-query` is allowed after confirmation |

`post debit-memo|credit-memo`, `apply credit-memo` and `unapply credit-memo` are writes on the
financial `credit-memo`/`debit-memo` resources: **in production they are refused without
`--allow-prod-financial`**, and then confirmed. Posting is irreversible on this tenant.

Before every write ZDF prints `Active environment: <name>` so you can see which tenant you are about to
change. (It is not printed for reads or for `create data-query`.)

On **non-production** environments, all writes proceed with no prompt.

**Confirmation** (only for the "after confirmation" cases above):
- Interactive terminal → a yes/no prompt (defaults to no).
- `-y` / `--yes`, or `ZDF_ASSUME_YES=true` → proceeds without prompting (prints a notice).
- **Non-interactive shell (CI) without `--yes`** → the command **fails fast** with a clear error
  instead of hanging. Set `--yes` / `ZDF_ASSUME_YES=true` in pipelines.

**Financial writes to production** additionally require `--allow-prod-financial` (or
`ZDF_ALLOW_PROD_FINANCIAL=true`). Without it, the command is refused before any network call. A
CI job that must, e.g., seed a financial fix into production would set **both**
`ZDF_ALLOW_PROD_FINANCIAL=true` and `ZDF_ASSUME_YES=true` — intentionally two explicit opt-ins.

---

## Setup

```bash
# Install dependencies and build
npm install
npm run build   # runs: tsup bin/zdf.ts --format cjs --out-dir dist

# Authenticate — `auth add` is INTERACTIVE (saved to ~/.zdf/config.json):
#   prompts for: name → region (US/EU/APAC) → environment type → client id → client secret.
#   The base URL is derived from the region + environment-type you pick (see the table below).
cgeaa zuora auth add
cgeaa zuora auth use sandbox      # set the active environment
cgeaa zuora auth env              # confirm the active environment
```

Environment type → base URL (pick the one matching your tenant when prompted):

| Environment type | Base URL |
|---|---|
| US Developer & Central Sandbox | `https://rest.test.zuora.com` |
| US API Sandbox (Cloud 2) | `https://rest.apisandbox.zuora.com` |
| US API Sandbox (Cloud 1) | `https://rest.sandbox.na.zuora.com` |
| US Production (Cloud 2) | `https://rest.zuora.com` |
| US Production (Cloud 1) | `https://rest.na.zuora.com` |
| EU / APAC Sandbox & Production | `rest.(sandbox.)?(eu\|ap).zuora.com` variants |

For CI / non-interactive use, skip `auth add` entirely and set `ZDF_CLIENT_ID` /
`ZDF_CLIENT_SECRET` / `ZDF_BASE_URL` (+ optional `ZDF_ENV_NAME`) — see [Production Safety](#production-safety).

---

## Global Flags

| Flag | Description |
|------|-------------|
| `--debug` | Print every HTTP request and response body |
| `--no-dependency` | Skip dependency traversal; operate only on the specified resource |
| `--max-rows <n>` | Override the ZOQL query row cap (default 5000) for this invocation |
| `--max-nodes <n>` | Override the dependency-traversal node ceiling (default 500) for this invocation |
| `--max-items <n>` | Override the sub-item / list pagination cap (default 5000) for this invocation |
| `--no-caps` (alias `--unbounded`) | Disable all three caps above for this run; warns that the run may take a long time and could enumerate entire tables |
| `-y`, `--yes` | Assume "yes" for the production write confirmation (for non-interactive / CI use). Env: `ZDF_ASSUME_YES=true` |
| `--zuora-version <v>` | Send a `zuora-version` header (e.g. `330.0`) on **every** request. Env: `ZDF_ZUORA_VERSION` (the flag wins). With neither, no header is sent and the tenant's default API version applies. Standalone memo create normalises its charge lines to the shape of the selected version |
| `--output-dir <path>` | Read/write local files under `<path>` for this run (overrides `ZDF_OUTPUT_DIR`) — e.g. keep a second tenant's pulls apart from another tenant's snapshots |
| `--force` | Let `pull` overwrite a local file that holds **another environment's** data (refused by default — see [Cross-tenant snapshots](#cross-tenant-snapshots---output-dir---force---map-to)) |
| `--allow-prod-financial` | Permit `create`/`push`/`delete`/`post`/`apply`/`unapply` of **financial** resources against a PRODUCTION environment (blocked by default). Env: `ZDF_ALLOW_PROD_FINANCIAL=true` |

The `--no-dependency` flag is essential for large accounts with hundreds of child records (orders, subscriptions, invoices) where a full traversal would be impractical.

See [Production Safety](#production-safety) for how `--yes` and `--allow-prod-financial` interact with the production write policy.

A progress indicator (spinner) is shown during long-running pulls when connected to an interactive terminal (TTY); it is silent when stdout is piped or redirected.

---

## Commands

### auth

| Subcommand | Description |
|------------|-------------|
| `auth add` | Add a new named environment — **interactive** (prompts for name → region → environment type → client id → client secret; base URL is derived from region + type) |
| `auth use <name>` | Set the active environment |
| `auth env` | Show the currently active environment |
| `auth list` | List all saved environments |
| `auth remove <name>` | Remove a named environment |

The CLI transparently refreshes the OAuth token when it has expired, and also reactively refreshes-and-retries the request once if Zuora responds with an HTTP 401.

### pull

Fetch a resource from Zuora and write it (plus all dependent records, unless `--no-dependency`) to `zdf-output/`.

```
cgeaa zuora pull <resource> <id>
```

For the product catalog (`product`, `product-rate-plan`, `product-rate-plan-charge`), `<id>` may be a
**natural key** — a product SKU or Name, or a rate-plan/charge Name — not just the internal id; ZDF
resolves it to the current tenant id via ZOQL before pulling (e.g. `cgeaa zuora pull product PriceVantage`
or `cgeaa zuora pull product PTL-EDG`). An unknown key fails with a clear "No product found" error; an
ambiguous one lists the candidate ids. Use `cgeaa zuora list products` to discover keys/ids. (A SKU/Name
that is itself a 32-hex string is treated as an internal id — find it via `list products` and pass the id.)

### push

Read the local JSON file and update the resource in Zuora. Dependent records are re-fetched (pulled) to keep local files consistent.

```
cgeaa zuora push <resource> <id>
```

`billing-template` is also updated via `push` (a Settings API `PUT`, not the standard `/v1/` write endpoints) — see [billing-template](#billing-template) for details:

```
cgeaa zuora push billing-template <id>
```

### create

Read a local JSON file and create a new resource in Zuora. The file is renamed to the Zuora-assigned ID after creation.

```
cgeaa zuora create <resource> <name>
cgeaa zuora create <resource> <name> --file /path/to/file.json
```

Memo-specific create flags and the extra memo verbs are described under [credit-memo](#credit-memo) /
[debit-memo](#debit-memo) and [Memo workflow](#memo-workflow-create--review-tax--post--apply).

### post / apply / unapply (memos)

```
cgeaa zuora post debit-memo <idOrNumber>
cgeaa zuora post credit-memo <idOrNumber>
cgeaa zuora apply credit-memo <creditMemo> --invoice <invoice> [--amount <n>]
cgeaa zuora apply credit-memo <creditMemo> --debit-memo <debitMemo> [--amount <n>]
cgeaa zuora unapply credit-memo <creditMemo> --invoice <invoice> --amount <n>
cgeaa zuora unapply credit-memo <creditMemo> --debit-memo <debitMemo> --amount <n>
```

Details and refusal rules: [Memo workflow](#memo-workflow-create--review-tax--post--apply).

### delete

Delete a resource in Zuora. Dependent local files are cleaned up.

```
cgeaa zuora delete <resource> <id>
```

### list

Fetch all records of a type and write them to local storage.

```
cgeaa zuora list orders
cgeaa zuora list products                      # Id / SKU / Name / EffectiveStartDate — catalog discovery
cgeaa zuora list billing-templates
cgeaa zuora list workflows [--name <substr>]   # --name: case-insensitive substring filter on the workflow name
cgeaa zuora list credit-memos --account <acct> [--date yyyy-mm-dd] [--source-id <billRun>] [--status <s>]
cgeaa zuora list debit-memos  --account <acct> [--date yyyy-mm-dd] [--status <s>]   # no --source-id: refused
```

`list credit-memos|debit-memos` (read-only; writes no local files) prints a tab-separated table (number, status, amount, taxAmount,
unapplied/balance) — the way to find what a bill run or a create produced. `--account` is required (an
account number or id). `--date` filters on the memo date (sent to the server as `creditMemoDate` / `debitMemoDate`, as is
`accountId`); `--status` is applied client-side and is case-insensitive. `--source-id` (credit memos only)
takes the bill-run **number**; a 32-hex bill-run id is resolved to the number first. `list debit-memos
--source-id` is refused because debit memos carry no bill-run link on this tenant. Output is capped by
`--max-items`. (Server keys and parameters live-verified on intQA 2026-11-25; the `--source-id` / `--status` /
debit-memo-refusal behaviour re-verified live on intQA 2026-11-27, 24/24 checks.)

`list products` and `list workflows` are the discovery path when you don't know a record's current
internal id (e.g. after a sandbox refresh re-mints ids): list to find the id, then `pull` it.

### template

Generate a **starter JSON file** for creating a catalog resource, pre-shaped with the required
fields (and `REPLACE_ME` placeholders) so you don't have to hand-build a `create` body. Scoped to
the three catalog resources:

```
cgeaa zuora template product
cgeaa zuora template product-rate-plan
cgeaa zuora template product-rate-plan-charge
```

Each writes `template-<resource>-<n>.json` into that resource's output folder and prints the exact
`create` command to run next, e.g.:

```
✔ Wrote product template to zdf-output/products/template-product-86193.json. Fill the REPLACE_ME
  placeholders …, then run: cgeaa zuora create product template-product-86193
```

Fill in the placeholders — tenant-specific values (accounting-code names, custom-field picklist
values, and parent ids like `ProductId` / `ProductRatePlanId`) must be supplied — then run the
printed `cgeaa zuora create` command. The `product` template matches the Commerce API body (snake_case,
`pricing` keyed by currency, full accounting block, `item__c`/`productfamily__c`,
`pobidentifier__c`/`pobname__c`); the rate-plan/charge templates match the `/v1/object/` PascalCase
shape.

---

## Resource Reference

### account

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/accounts/{id}` | Also pulls all contacts, orders, subscriptions, invoices, credit-memos, debit-memos, bill-runs for the account |
| push | `PUT /v1/accounts/{id}` | Reads from `basicInfo` section of local file |
| create | `POST /v1/accounts` | |
| delete | `DELETE /v1/accounts/{id}` | |

**Limitations:**
- `push account` reads the `basicInfo` block from the pulled file. If the file was not pulled first, the command will error.
- Pulling an account with many child records (hundreds of orders, subscriptions, etc.) can be slow. Use `--no-dependency` to skip child traversal.
- The updatable field allowlist filters out read-only fields; custom fields (`__c` suffix) always pass through.

---

### contact

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/contacts/{id}` | |
| push | `PUT /v1/contacts/{id}` | |
| create | `POST /v1/contacts` | |
| delete | `DELETE /v1/contacts/{id}` | |

**Limitations:**
- `push contact` and `delete contact` re-pull the parent account to keep local files consistent.
- Fields like `id`, `accountId`, and `accountNumber` are stripped before push (read-only).
- `create contact`: unlike every other write endpoint in this framework, `POST /v1/contacts` returns the created contact object **directly**, with no `{success}` envelope. The create command accounts for this — it uses `assertReadSuccess` and reads the lowercase `res.id` rather than the standard `{success, id}` shape. Live-verified.

---

### subscription

Subscriptions support **pull and push only**. There is no `create subscription` or
`delete subscription` command.

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/subscriptions/{id}` | |
| push | `PUT /v1/subscriptions/{id}` | |
| create | — | Not supported. Use the Orders API (`create order`) to establish subscriptions — Orders-enabled tenants disable the legacy Subscriptions-create API. |
| delete | — | Not supported. Zuora exposes no DELETE endpoint for subscriptions; cancel via the Orders API or the Zuora UI. |

**Limitations:**
- Only a narrow set of header-level fields is updatable (term, auto-renew, notes, etc.). Rate plan and charge modifications require the Orders API.
- `push subscription` re-pulls the parent account and linked order.

---

### order / order-line-item

| Operation | Resource | Endpoint | Notes |
|-----------|----------|----------|-------|
| pull | order | `GET /v1/orders/{orderNumber}` | Order number is the identifier (e.g. `O-00000001`) |
| pull | order-line-item | `GET /v1/order-line-items/{id}` | UUID identifier |
| list | orders | `GET /v1/orders?page=N&pageSize=50` or `GET /v1/orders/subscriptionOwner/{accountKey}?...` | Paginated; also fetches all order line item details |
| create | order | `POST /v1/orders` | |
| push | order | `PUT /v1/orders/{orderNumber}` | |
| push | order-line-item | `PUT /v1/order-line-items/{id}` | |
| delete | order | `DELETE /v1/orders/{orderNumber}` | |

**Limitations:**
- `push order` only works on orders in **Draft** or **Scheduled** status. Completed or cancelled orders cannot be updated.
- The file from `pull order` stores data under an `order` key; the push command unwraps this automatically before sending to Zuora.
- `push order` re-pulls the parent account after updating.
- There is no `create order-line-item` or `delete order-line-item` — line items are managed through the order.
- `cgeaa zuora list orders` supports `--account <key>`, `--status <status>`, `--limit <n>`, and `--all`. It refuses to run with no flags at all, to avoid an accidental full-tenant export — pass `--all` to confirm one.
- `--account <key>` scopes the list via `GET /v1/orders/subscriptionOwner/{accountKey}` rather than the generic `?accountId=` filter — the generic filter is ignored server-side by the tenant and returns the unfiltered list. When `--account` and `--status` are combined, the status filter is applied client-side (the `subscriptionOwner` endpoint has no `status` query param).
- The account → orders dependency traversal (pulling an account's orders) uses the same `GET /v1/orders/subscriptionOwner/{accountKey}` endpoint.

---

### product

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/object/product/{id}` | Legacy object endpoint; returns PascalCase field names |
| push | `PUT /v1/object/product/{id}` | Legacy object endpoint; response uses `Success`/`Errors` (PascalCase) |
| create | `POST /commerce/products` | Commerce API — creates product + plan + charge in one call. Body is snake_case. Live-verified on intQA. |
| delete | `DELETE /v1/object/product/{id}` | Legacy object endpoint (returns `{success, id}`); also removes Commerce-created products |

**Limitations:**
- **`create product` uses the Commerce API** (`POST /commerce/products`), not the legacy
  `/v1/catalog/products` (which is disabled/405 on this tenant). The request body is **snake_case**
  and posted verbatim from your local JSON file — it is a distinct schema from pull/push (which use
  the PascalCase object model). The response is the created product object (with lowercase `id`),
  not a `{success}` envelope.
- The Commerce create request must include (tenant requirements, live-verified): `pricing` as an
  object keyed by currency (e.g. `{"flatAmounts": {"USD": 10}}`); a full `accounting` block with all
  8 finance accounts non-blank; and required custom fields (product: `item__c`, `productfamily__c`;
  charge: `pobidentifier__c`, `pobname__c`). Valid accounting-code names and custom-field values are
  tenant-specific — query `/v1/accounting-codes` and inspect an existing product for valid values.
  See `CLAUDE.md` ("Product create — Commerce API") for the full reference body.
- The Zuora v1 REST API does not support `PUT` for products; the legacy `/v1/object/` endpoint must be used for pull/push/delete.
- Fields returned by pull/push (object endpoint) are PascalCase (`Name`, `SKU`, `EffectiveStartDate`). The push allowlist is configured accordingly.
- Tenant-specific required custom fields (e.g. `Item__c`) must be present in the push body too. If your tenant requires them, ensure they are in the local file before pushing.
- `pull product` traverses to all child product-rate-plans and their charges via ZOQL.

---

### product-rate-plan

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/object/product-rate-plan/{id}` | Legacy object endpoint; PascalCase fields |
| push | `PUT /v1/object/product-rate-plan/{id}` | Legacy object endpoint; `Success`/`Errors` response |
| create | `POST /v1/object/product-rate-plan` | Legacy object endpoint; PascalCase `{Id, Success, Errors?}` response |
| delete | `DELETE /v1/object/product-rate-plan/{id}` | Legacy object endpoint |

**Limitations:**
- The Zuora v1 REST API does not support `PUT` for product rate plans; the legacy `/v1/object/` endpoint must be used for updates.
- `pull product-rate-plan` always re-pulls the parent product and all child charges.
- `push product-rate-plan` re-pulls the parent product after the update.
- Updatable fields are PascalCase: `Name`, `Description`, `EffectiveStartDate`, `EffectiveEndDate`.
- **Endpoint correction (live discovery, 2026-08-07):** create/delete were originally implemented against `POST /v1/rateplan` / `DELETE /v1/rateplan/{id}`, but that path **does not exist on the intQA tenant**. Both are now routed through the legacy `/v1/object/product-rate-plan` endpoint instead, matching pull/push. Live-verified.

---

### product-rate-plan-charge

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/object/product-rate-plan-charge/{id}` | Legacy object endpoint; PascalCase fields |
| push | `PUT /v1/object/product-rate-plan-charge/{id}` | Legacy object endpoint; `Success`/`Errors` response |
| create | `POST /v1/object/product-rate-plan-charge` | Legacy object endpoint; PascalCase `{Id, Success, Errors?}` response |
| delete | `DELETE /v1/object/product-rate-plan-charge/{id}` | Legacy object endpoint; returns lowercase `{success, id, errors?}` |

**Limitations:**
- The Zuora v1 REST API does not support `PUT` for product rate plan charges; the legacy `/v1/object/` endpoint must be used for updates.
- `ChargeType` and `ChargeModel` are read-only and cannot be updated.
- `create product-rate-plan-charge` requires `ProductRatePlanId` (the parent rate plan), a tenant-required custom field picklist `POBIdentifier__c`, and `ProductRatePlanChargeTierData` (pricing tiers). **Live-verified on intQA**: created, pulled, pushed, and torn down successfully.
- Delete is effectively cascade: deleting the parent product-rate-plan removes its charges, so `delete product-rate-plan-charge` is rarely called directly.
- `pull product-rate-plan-charge` always re-pulls the parent product-rate-plan.

---

### invoice

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/invoices/{id}` + `GET /v1/invoices/{id}/items` | Line items are embedded inline in the local file |
| push | `PUT /v1/invoices/{id}` | |
| create | `POST /v1/invoices` (`--post` adds `status:Posted`) | Standalone invoice, created **Draft** by default. Flat single-invoice body; accounting fields required per item (see below). Live-verified. |
| delete | status check → `PUT /v1/invoices/{id}/cancel` → `DELETE /v1/invoices/{id}` | Draft only: cancels then deletes, polling the invoice for disappearance. **Posted invoices are rejected up front** (not deletable on this tenant). |

**Limitations:**
- Invoice line items (`invoiceItems`) are embedded in the pulled file for reference but **stripped from the push body** — Zuora does not accept them in a PUT request.
- Only header-level fields are updatable: `autoPay`, `comments`, `dueDate`, `invoiceDate`, `paymentTerm`, `transferredToAccounting`.
- **`create invoice`** posts a **flat single-invoice object** (`{ accountNumber, invoiceDate, invoiceItems: [...] }`) verbatim from your local file. Because this tenant does not default the Non-Subscription-Items accounting settings, **each invoice item must include** the amount as `amount` (not `chargeAmount`/`unitPrice`), date fields in `yyyy-MM-dd HH:mm:ss` format, a `revenueRecognitionRuleName` (e.g. `Recognize upon invoicing`), and the 8 accounting codes (`deferredRevenueAccountingCode`, `recognizedRevenueAccountingCode`, `unbilledReceivablesAccountingCode`, `contractAssetAccountingCode`, `contractLiabilityAccountingCode`, `contractRecognizedRevenueAccountingCode`, `adjustmentLiabilityAccountingCode`, `adjustmentRevenueAccountingCode`). Valid values are tenant-specific — see `CLAUDE.md` → "Invoice create / delete". Most invoices are still generated by bill runs, not `create invoice` directly.
- **`create invoice --post`** creates the invoice already in **Posted** status (injects `status: "Posted"`). A Posted invoice **cannot be cancelled or deleted** on this tenant, so the command prints a warning. Omit `--post` (the default) to create a Draft invoice you can later delete. Note: there is no way to post an *already-existing* Draft invoice via the API on this tenant — posting only happens at create time.
- **`delete invoice`** first fetches the invoice's status. On this tenant only **Draft** invoices are deletable (cancel is allowed on Draft → Cancelled → delete); a **Posted** invoice is rejected up front with a clear message (reverse it with a credit memo instead). For a Draft invoice it cancels, then deletes, then confirms by polling `GET /v1/invoices/{id}` until the invoice no longer exists (every 2s, up to 60s) — the delete job is **not** observable via the async-jobs endpoint.
- `push invoice` and `delete invoice` re-pull the parent account (the delete re-pull warns harmlessly since the invoice is already gone).

---

### credit-memo

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/credit-memos/{id}` + `GET /v1/credit-memos/{id}/items` | Line items embedded inline |
| push | `PUT /v1/credit-memos/{id}` | |
| create | `POST /v1/credit-memos/invoice/{invoiceKey}` (`--invoice`) **or** `POST /v1/credit-memos` with `charges[]` (`--account`) | Exactly one of `--invoice` / `--account`. Invoice-scoped is **live-verified**; the standalone path is described under [Memo workflow](#memo-workflow-create--review-tax--post--apply). |
| post | `PUT /v1/credit-memos/{id}/post` | `post credit-memo <idOrNumber>` — Draft only; irreversible |
| apply / unapply | `PUT /v1/credit-memos/{id}/apply` / `/unapply` | `apply|unapply credit-memo` |
| list | `GET /v1/credit-memos?accountId=…` | `list credit-memos --account …` |
| delete | GET status → (Draft) `PUT /v1/credit-memos/{id}/cancel` → `DELETE /v1/credit-memos/{id}` | Draft memos are cancelled first, then deleted; Cancelled memos delete directly; Posted rejected (see note) |

**Limitations:**
- Credit memo line items (`creditMemoItems`) are embedded for reference but stripped from the push body.
- `creditMemoDate` and `autoApplyUponPosting` are **not updatable** on Posted memos (live-verified: Zuora rejects them). These fields are excluded from the push allowlist.
- **`create credit-memo --invoice <invoiceId>`** (invoice-scoped) needs a **Posted** source invoice (a Draft source is rejected: "Invoice is not posted"). The CLI posts the local file **verbatim** to `POST /v1/credit-memos/invoice/{invoiceKey}`; the memo is created on the invoice's owner. The file must be `{ "items": [ { "invoiceItemId": "<id>", "amount": <n>, "skuName": "<label>" } ] }` — **each item requires `invoiceItemId`, `amount`, and a non-blank `skuName`** (Zuora rejects a blank SKU: "SKU name is blank"). Get `invoiceItemId` from `GET /v1/invoices/{id}/items` (or a pulled invoice). Passing neither `--invoice` nor `--account` (or both) fails fast before any network call. **Live-verified end-to-end** (create → pull → Draft memo with items). To put a memo on a *different* account than the invoice's owner use `--account` (standalone).
- `push credit-memo` re-pulls the parent account.
- **`delete credit-memo`** is status-aware. Zuora only deletes a **Cancelled** credit memo, and only a **Draft** memo can be cancelled. The command GETs the memo first: a **Draft** memo is cancelled (`PUT /v1/credit-memos/{id}/cancel`) then deleted; an already-**Cancelled** memo is deleted directly; a **Posted** memo is rejected up front (it can't be cancelled, so it isn't deletable this way — reverse it through the normal accounting flow). A Draft memo isn't applied to its invoice yet (application happens on posting), so no unapply step is needed. Note the status spelling is Zuora's single-L `Canceled`. **Live-verified end-to-end on intQA (2026-08-21):** account → Posted invoice → Draft credit memo → `delete` (cancel → delete) → confirmed gone.

---

### debit-memo

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/debit-memos/{id}` + `GET /v1/debit-memos/{id}/items` | Line items embedded inline |
| push | `PUT /v1/debit-memos/{id}` | |
| create | `POST /v1/debit-memos/invoice/{invoiceKey}` (`--invoice`) **or** `POST /v1/debit-memos` with `charges[]` (`--account`) | Exactly one of `--invoice` / `--account`. Invoice-scoped is **live-verified**; the standalone path is described under [Memo workflow](#memo-workflow-create--review-tax--post--apply). |
| post | `PUT /v1/debit-memos/{id}/post` | `post debit-memo <idOrNumber>` — Draft only; irreversible |
| list | `GET /v1/debit-memos?accountId=…` | `list debit-memos --account …` |
| delete | GET status → (Draft) `PUT /v1/debit-memos/{id}/cancel` → `DELETE /v1/debit-memos/{id}` | Draft memos are cancelled first, then deleted; Cancelled memos delete directly; Posted rejected (see note) |

**Limitations:**
- Debit memo line items (`debitMemoItems`) are embedded for reference but stripped from the push body.
- `debitMemoDate` and `dueDate` are **not updatable** on Posted memos (live-verified: Zuora rejects them). These fields are excluded from the push allowlist.
- **`create debit-memo --invoice <invoiceId>`** (invoice-scoped): same contract as credit-memo — a **Posted** source invoice and `{ "items": [ { "invoiceItemId", "amount", "skuName" } ] }` posted verbatim to `POST /v1/debit-memos/invoice/{invoiceKey}`. Use `--account` for a standalone charge-based debit memo. **Live-verified end-to-end** (create → pull → Draft memo with items).
- `push debit-memo` re-pulls the parent account.
- **`delete debit-memo`** is status-aware, identical to credit-memo: GET first, cancel a **Draft** memo (`PUT /v1/debit-memos/{id}/cancel`) then delete, delete an already-**Canceled** memo directly, reject a **Posted** memo. **Live-verified end-to-end on intQA (2026-08-21)** alongside the credit-memo cycle.

---

### Memo workflow (create → review tax → post → apply)

#### Standalone charge-based create (`--account`)

```
cgeaa zuora create debit-memo  <name> --account <accountNumber|accountId> [-f body.json] [--auto-pay] [--post] [--map-to <snapshot>]
cgeaa zuora create credit-memo <name> --account <accountNumber|accountId> [-f body.json] [--post] [--map-to <snapshot>]
```

Creates a memo on the account you name (not the invoice owner) from `charges[]` (`reasonCode` and `comment` are accepted by Zuora per the gap analysis). Body example:

```json
{
  "reasonCode": "Correction",
  "comment": "FINT-17214 replica",
  "charges": [ { "productRatePlanChargeId": "<32-hex id>", "amount": 86.67 } ]
}
```

Rules, all checked **before** any request:
- `charges[]` is required; each line needs a charge id and a positive `amount`. Either
  `productRatePlanChargeId` + `amount` or `chargeId` + `memoItemAmount` is accepted (not mixed); ZDF sends
  the shape the active API version wants. **No version set** → `chargeId`+`memoItemAmount`; **`330.0`**
  (or higher) → `productRatePlanChargeId`+`amount`; **any other version → the lines are sent as written,
  with a warning** (the shape for those versions is unverified; the checks above still run).
  *Tenant behaviour, live-verified on intQA 2026-11-25:* the default (and 224.4) accepts the old shape and
  `330.0` accepts the new one; 256.0, 257.0 and 329.0 reject the old shape (`53920021 Invalid
  parameter(s)`), and behaviour is non-monotonic across versions, so a plain ">= 330" rule is not safe.
  *Re-verified live on intQA 2026-11-27 (24/24 checks):* the normalization above, and at `257.0` the lines
  are sent as written with one warning (the new shape is accepted there, the old shape rejected). The FINT-17214 gap
  analysis (Production API) observed the same default-vs-330.0 split.
- `taxItems` and `taxAutoCalculation` are **rejected anywhere in the body** — the tax engine always
  calculates the tax on charge-based memos and Zuora refuses both fields.
- Read-only fields (`id`, `number`, `memoNumber`, `status`, `invoiceId`, `totalAmount`, `taxAmount`,
  `balance`, `createdDate`, `updatedDate`) and invoice-scoped item arrays (`items`, `invoiceItems`,
  `debitMemoItems`, `creditMemoItems`) are rejected — a pulled memo file cannot be re-posted as-is.
- **Draft by default.** `--post` creates it Posted; a body `autoPost:true` without `--post` is refused.
  `--auto-pay` (debit memos only) sets `autoPay:true`; the default is `false` because a debit memo would
  otherwise inherit the account's `autoPay` and could trigger a card charge. A body `autoPay:true`
  without `--auto-pay` is refused. After the create ZDF warns if the tenant's `autoPay` differs from what
  was requested.
- **Duplicate runs are refused.** If the body file already records `_zdf.<activeEnv>.id` the memo was
  created in this tenant already; remove that entry deliberately to create another. After a successful
  create the new `{id, key}` is written to `_zdf.<activeEnv>` in the file.
- `--account` may be an account number or a 32-hex id; a different account in the body is an error.
- ZDF then prints status, total, tax total and the **tax lines** (name, jurisdiction, rate, amount, tax
  date), plus the commands to post or discard a Draft. *Live-verified on intQA 2026-11-25 (and tax-line printing again on 2026-11-27):* the tax lines
  come from `GET /v1/{credit|debit}-memos/{id}/items/{itemId}/taxation-items` (lines under `data`; they
  are also embedded in the memo items response as `creditTaxItems` / `taxItems`). If the fetch fails the
  create still stands and ZDF warns `Could not fetch tax lines`.
- Invoice-scoped `create … --invoice <inv> -f <file>` does **not** write `_zdf` into the file (only the
  standalone `--account` path does); use `--map-to` with the standalone path.

#### Post

```
cgeaa zuora post debit-memo DM00001234
```

Takes an id or a memo number (live-verified on intQA 2026-11-25: memo and invoice GETs accept the number
as well as the id; `GET /v1/bill-runs/{number}` does **not** — use the bill-run id). Only a `Draft` memo
can be posted; anything else is refused with "already <status>; nothing changed". On success it prints
`Posted — <kind> <number>: status=…, amount=…, taxAmount=…` and `balance=…` for a debit memo or
`unappliedAmount=…` for a credit memo (credit memos have no `balance`); this output was re-verified live
on intQA 2026-11-27. The "already <status>" refusal was live-verified 2026-11-25 (pre-fix code); the
current message form is unit-tested only. **Posted memos cannot be unposted
or deleted on this tenant** (`BILLING_DOCUMENT_UNPOST_DISABLED`) with the memo/invoice `delete` verbs, so
review the tax first. (`delete account` on intQA is asynchronous and cascade-deleted the account's Posted
invoices and memos there — observed on intQA 2026-11-25 and 2026-11-27, not documented Zuora behavior;
`account` is a financial resource, so it stays gated on production.) *Tenant behavior observed once
(2026-11-27) — verify before relying on it:* posting a bill-run-generated credit memo was followed one
second later by a separate Draft invoice from an earlier bill run on the same account becoming Posted
(ZDF sent nothing to the invoice; server-side, undocumented). That invoice and its order then could not
be deleted.

#### Apply / unapply a credit memo

```
cgeaa zuora apply   credit-memo CM00005678 --invoice INV00001234 --amount 86.67
cgeaa zuora apply   credit-memo CM00005678 --debit-memo DM00001234
cgeaa zuora unapply credit-memo CM00005678 --debit-memo DM00001234 --amount 10.00
```

- Exactly one of `--invoice` / `--debit-memo`. ZDF reads both documents first and prints
  `Credit memo N: unapplied X | Invoice M: open balance Y`.
- Both documents must be **Posted**. A missing/non-numeric balance is refused rather than guessed.
- With `--amount`, that exact amount is applied or the command **refuses** (it never silently caps) when
  it is more than the credit memo's unapplied amount or the target's open balance; the message names
  both numbers. Without `--amount` it applies the lesser of the two and says so; if that is 0 it
  refuses ("Nothing to apply"). Amounts are plain decimals > 0 with at most 2 decimals.
- *Tenant fact (FINT-17214): an invoice that is already paid has almost no open balance (INVCG01597313:
  0.52 open of 2,599.48), so a larger credit memo cannot be fully applied until part of the payment is
  reversed.*
- `unapply` requires `--amount`.
- If the request fails in a way that does not prove Zuora rejected it (network error, timeout, 5xx), the
  error adds "may have been recorded … re-check before retrying" with the figures from before the call —
  check the documents' balances rather than re-running blindly. A 4xx or `success:false` is a definite
  refusal.
- **Payment unapply is not implemented** (deferred). Interim manual workaround: unapply the payment from
  the invoice via the Zuora UI/support, outside ZDF, then run `apply credit-memo` here.

#### Worked example (FINT-17214 style): replicate a debit memo on a child account, then offset it

*Illustrative — identifiers are placeholders; not an executed transcript.* (The individual commands were
exercised live on intQA on 2026-11-25 and 2026-11-27 with different data. Debit memos also take a date and account hint:
`list debit-memos --account <acct> --date <yyyy-mm-dd>` is how you find memos from a bill run, since they
cannot be filtered by bill run.)

```bash
# 0. Work in a sandbox tenant (never a production one for experiments)
cgeaa zuora auth use intQA

# 1. Create a Draft standalone debit memo on the child account (autoPay stays false)
cgeaa zuora --zuora-version 330.0 create debit-memo child-dm --account A00012345 \
  --map-to <prod-debit-memo-snapshot.json>
#    prints status Draft, total, tax total and the tax lines; the file now has _zdf.intQA = {id, key}

# 2. Inspect the tax. If it is wrong, discard the Draft instead:
#    cgeaa zuora delete debit-memo <id>
# 3. Post it (irreversible)
cgeaa zuora post debit-memo DM00005277

# 4. Offset it with an existing Posted credit memo
cgeaa zuora apply credit-memo CM00055306 --debit-memo DM00005277 --amount 86.67
```

Without `--zuora-version 330.0` the charge lines are sent in the default-version shape automatically, so
the same body file works with either.

### Cross-tenant snapshots (--output-dir, --force, --map-to)

Natural keys (invoice/memo/account numbers) can be identical in two tenants, and `pull` names files by
natural key — so pulling from StagingUAT could overwrite your Production snapshot. ZDF now **refuses a
`pull` that would overwrite a local file holding another environment's data** (the file has a `_zdf` map
and its own id is the id recorded for a different environment). The error tells you to use `--output-dir
<path>` (pull into a separate folder) or `--force` (overwrite anyway, with a warning; `_zdf` entries are
kept). Same-environment re-pulls and files without a `_zdf` map are never blocked. `--output-dir` is used
as given (no `~` expansion).

`create debit-memo|credit-memo … --map-to <snapshot>` writes `_zdf.<activeEnv> = {id, key}` of the **new**
memo onto the snapshot you name (a file path, or a memo number/id under the output directory), keeping
other environments' entries — linking, say, a Production snapshot to its intQA replica without hand
editing. It is resolved and validated before any request; a snapshot that already maps the active
environment is refused.

---

### bill-run

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /v1/bill-runs/{id}` | Also pulls the invoices and credit-memos produced by the run (no debit-memo traversal: debit memos carry no bill-run link on this tenant) |
| push | — | No PUT endpoint exists; `push bill-run` re-fetches (same as pull) |
| create | `POST /v1/bill-runs` | **WARNING: executes real billing** — see below. Waits for the run and reports the documents it generated (`--no-wait` to skip) |
| delete | — | **Not supported / removed** — see below |

**Limitations:**
- **`create bill-run` executes real billing in the target tenant.** It is not a dry run: it generates real invoices and/or credit memos for the accounts/subscriptions in scope. The CLI prints a prominent warning before submitting the create. **Live-verified on intQA**: create, pull, and push-as-refetch all PASS.
- **`create bill-run` waits and reports what it generated.** After the create it polls the run to a terminal status (default timeout 10 minutes), then prints the invoices and credit memos produced (numbers listed) and a `debit memos: not attributable …` line with a `list debit-memos --account … --date …` hint. `--no-wait` returns right after the create. If the run ends in `Error` the command fails with the run's error text; if it is still running when waiting stops, the output is marked `(partial)` with a hint to re-check with `list credit-memos --account … --source-id <billRunNumber>`; a completed run that generated no invoices or credit memos warns `generated no invoices or credit memos (…); target date …` (e.g. a target date with nothing billable). Use `list credit-memos|debit-memos` to look documents up later. *Report, debit line and zero-document warning re-verified live on intQA 2026-11-27. Tenant facts, live-verified on intQA 2026-11-25:* debit memos carry no bill-run link on this tenant (no `sourceId` field; `GET /v1/debit-memos?sourceId=` is rejected with 50000020; the ZOQL `DebitMemo` table does not exist), so only invoices and credit memos can be attributed to a run. Credit memos store the bill-run **number** in `sourceId`, and `?sourceId=` works only with that number. `GET /v1/bill-runs/{number}` does not accept a number (use the id).
- **Bill runs cannot be updated** via the Zuora API. `push bill-run` re-fetches the latest data rather than writing anything.
- **There is no `delete bill-run` command.** Zuora only deletes bill runs in **Pending** or **Canceled** status, but a bill run created via the API runs to **Completed** almost immediately, so a delete would always be rejected. The command was removed rather than left as a guaranteed-failure stub.

---

### workflow

Workflows are handled through Zuora's Workflow **export/import** API so the local file is the
**full, recreatable definition** (`workflow_definition`, `workflow`, `tasks`, `linkages`) — not
just metadata.

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| list | `GET /workflows` (`cgeaa zuora list workflows`) | Read-only; lists all workflows (id, name, status, active version). Paginated by page number (`?page=&page_length=50`); caps at 5000 workflows / 200 pages with a warning |
| pull | `GET /workflows/{id}/export` | Writes the full **active-version** definition (settings + tasks + linkages), the same shape `create`/`push` consume |
| create | `POST /workflows/import` | Imports the local export file as a **new** workflow (new definition id); JSON body |
| push | `POST /workflows/{id}/versions/import?version=<next>&activate=true` | Imports the edited definition as a **new active version** of the existing workflow — applies **logic** (tasks/linkages) and version settings |
| delete | `DELETE /workflows/{id}` | Returns `{success, id}` |

**ID resolution — pull/push/delete accept a definition ID *or* a version ID:**
`pull`, `push`, and `delete` resolve either a workflow **definition ID** or a **version ID** (the
IDs the Workflow UI URL and an export's `workflow.id` expose diverge from the definition ID once a
workflow is re-versioned). Resolution always targets the **active version** unless the supplied ID is
an **older, non-active** version — then that exact version is used:
- Definition ID → the workflow's active version (collision precedence: definition interpretation wins).
- Active version ID → the active version (same result).
- Older (non-active) version ID → that specific older version (`pull` exports it via
  `GET /workflows/{definitionId}/export?version=<number>`).
- An ID that is neither → fails with `No workflow or version found for ID <X> in tenant <name>.`

Resolution uses `GET /workflows/{id}/export` (definition → active; the export body's `workflow.id`
is the active version ID), `GET /workflows/{versionId}` (version → `{definitionId, version,
status}`), and `GET /workflows/{definitionId}/export?version=<number>` (specific version). `pull`
logs the resolution (`definitionId`, `activeVersionId`, tenant, interpretation) and names the file
`<sanitizedName>_<definitionId>.json`; `push`/`delete` locate that file by definition ID (accepting
both `<defId>.json` and `<name>_<defId>.json`) and always operate on the **definition** (a version ID
is resolved to its owning definition first).

**Limitations & behavior:**
- The endpoint base is `/workflows` (not `/v1/api/workflows` or a `/v1/`-prefixed path).
- **`pull` fetches the full export** (`/export`), not `GET /workflows/{id}` (which returns only metadata). This makes `pull` → edit → `push` (or `create`) a full-fidelity round-trip.
- **`create` imports a NEW workflow** — `POST /workflows/import` mints a new definition id. Use it to copy/restore a workflow into a tenant. An import payload must contain at least one task **and** at least one linkage. The response is the created workflow object directly (no `{success}` envelope).
- **`push` edits the workflow in place by creating a new active version** — it imports the edited `/export` file via `POST /workflows/{id}/versions/import?version=<next>&activate=true`, which **does** apply task/linkage (logic) changes as well as version settings. This is Zuora's supported mechanism for changing an existing workflow's logic. Each push creates a new version (Zuora keeps version history); the version number is auto-incremented above the latest (override with `--version <n>`). Pass `--no-activate` to import the version without making it active.
- Workflow export/import responses have no `{success}` envelope (handled via `assertReadSuccess`); DELETE returns `{success, id}`.
- **Live-verified end-to-end on intQA (2026-08-21)**: authored from scratch → `create` → `pull` → **`push` that ADDS a task to the active version** (re-pull confirmed the new task graph is live, version bumped 1.0→2.0) → `delete` → confirm-gone, all PASS.
- **ID resolution live-verified on intQA (2026-11-03)**: for definition `610197` (active version `2083376`, v6.0) — `pull` by definition ID, by active-version ID, and by older-version ID `2083374` (→ exact v5.1) all resolved correctly; a bogus ID produced the tenant-named not-found error.

---

### billing-template

HTML billing templates (invoice, credit-memo, debit-memo), accessed via the Zuora **Settings API** (`/settings/...`, not `/v1/`-prefixed).

**Template types:** ZDF supports three template types — **invoice**, **credit-memo**, and **debit-memo** — each accessed via its own Settings API endpoint:
- Invoice templates: `/settings/invoice-templates`
- Credit-memo templates: `/settings/credit-memo-templates`
- Debit-memo templates: `/settings/debit-memo-templates`

A local-only `_zdfTemplateType` marker (one of `"invoice"`, `"credit-memo"`, `"debit-memo"`) is written into each pulled file and read on push/create/delete to route the request to the correct endpoint. The marker is **always stripped** before any body is sent to Zuora.

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /settings/{type}-templates/{id}` where `{type}` is auto-detected | Auto-detects the template type by trying each of the three endpoints in order (invoice → credit-memo → debit-memo); base64-decodes `base64EncodedTemplateFileContent` to JSON and writes it as `<name>_<id>.json` with a `_zdfTemplateType` marker; rejects non-HTML (WORD) templates |
| push | `PUT /settings/{type}-templates/{id}` where `{type}` is read from the file's `_zdfTemplateType` | Re-encodes the local JSON to base64 and sends an allowlisted body to the endpoint matching the file's template type |
| create | `POST /settings/{type}-templates` where `{type}` is read from the file's `_zdfTemplateType` | Base64-encodes the local design JSON, HTML-only; renames the local file to `<name>_<id>.json` |
| delete | `DELETE /settings/{type}-templates/{id}` where `{type}` is read from the file's `_zdfTemplateType` | Removes the remote template and its local file; auto-detects the type if not in the file |
| list | `GET /settings/{invoice,credit-memo,debit-memo}-templates` (`cgeaa zuora list billing-templates`) | Fetches all three template types and prints metadata (id, name, templateNumber, templateFormat, type) |

**Limitations:**
- **HTML templates only.** WORD-format templates are not supported — their content is a binary `.doc`, not JSON, so `pull billing-template` rejects them. `create billing-template` always sends `templateFormat: 'HTML'`.
- **Type marker:** The `_zdfTemplateType` field is required for push/create/delete (auto-written by pull). If missing on create, it defaults to `'invoice'` (backward-compat). If present but invalid (not one of the three valid types), the command throws before any network call.
- **Pull auto-detection:** When you `pull billing-template <id>`, ZDF tries each of the three endpoints (invoice → credit-memo → debit-memo) and uses the first one that succeeds. If all three return 400/404, the command throws a combined not-found error.
- `push billing-template` sends an allowlisted body (`name`, `defaultTemplate`, `suppressZeroValueLine`, `templateFileName`, `base64EncodedTemplateFileContent`), plus any `__c` custom fields. It is deliberately an allowlist rather than "current minus a denylist" — the Settings API rejects unexpected keys.
- The Settings API response for both pull and push has no `success` envelope at all on success — only an explicit `success: false` or a populated `reasons`/`errors` array is treated as a failure.
- **Live-verified (invoice templates, 2026-08-07)**: create / confirm / push / delete / confirm-deletion all PASS. Credit-memo and debit-memo template support is unit + real-filesystem tested (same endpoints/body contract as invoice, different path only).

---

### data-query

A utility for submitting Zuora **Data Query** (ZOQL export) jobs — used to extract tenant data,
typically in support of the test-data use case. It manages *jobs*, not editable configuration,
so there is no `push`.

| Operation | Endpoint | Notes |
|-----------|----------|-------|
| pull | `GET /query/jobs/{id}` | Fetches a submitted job's **status** by job ID |
| create | `POST /query/jobs` | Submits a job from a local `.sql` file, polls it to completion and downloads the result (`--format JSON` (default) or `CSV`) |
| delete | `DELETE /query/jobs/{id}` | Cancels / deletes a job |
| push | — | Not supported — a data query is a job, not a mutable resource |
| list | — | Not supported |

**Limitations:**
- `create data-query <name> [-f <file.sql>] [--format JSON|CSV]` reads a `.sql` file, submits it, polls until
  the job finishes, **downloads the result** and writes it to `data-queries/<jobId>.jsonl` (JSON lines) or
  `.csv`, printing the row count. Only a single SELECT (or `WITH … SELECT`) statement is accepted; rejected
  client-side before any request: a non-SELECT start, more SQL after a `;`, or a whole-word DML/DDL keyword
  (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `TRUNCATE`, `MERGE`, `GRANT`, `REVOKE`, `EXEC`,
  `EXECUTE`, `CALL`) outside string literals / quoted identifiers / comments (`deleted_at` is fine). A failed
  job prints the server's `errorMessage`.
- **Presigned URL is redacted.** The job JSON written to disk (and `--debug` output) has the presigned
  `dataFile` URL replaced by `<redacted>` — it carries temporary AWS credentials. The result file itself
  can still contain tenant data; the CLI warns when its folder is not git-ignored. Do not commit it.
- Because it only runs a SELECT, `create data-query` needs **no production confirmation**;
  `delete data-query` still asks.
- `data-query` is **standalone**: it participates in no dependency traversal.
- Live-verified on intQA 2026-11-25: `.jsonl` and `--format CSV` downloads, no presigned URL on disk, no bearer
  sent to S3, failed-job `errorMessage`, and the pre-network SELECT-only refusals (download and redaction
  re-verified 2026-11-27). Completed/failed jobs cannot
  be deleted afterwards.

**Known limitations / follow-ups:** see `zdf/TODO.md` "Known limitations / follow-ups" (template-product scaffold,
delete re-fetch warning, PascalCase error keys, payment unapply, deferred minors).

---

## Dependency Graph

When you pull or push a resource, the CLI automatically traverses its dependency tree (unless `--no-dependency` is set). The diagram below shows which resources are traversed for each operation.

**Standalone resources (no traversal):** `workflow`, `billing-template`, and `data-query` have
**no** dependency edges — they are always fetched/written on their own, regardless of
`--no-dependency`. This is why the config-editing use case (workflow / billing-template) never
pulls unrelated objects. Only the account-rooted financial graph and the product-catalog graph
below are traversed.

```mermaid
graph TD
    Account -->|pull: contacts| Contact
    Account -->|pull: orders| Order
    Account -->|pull: subscriptions| Subscription
    Account -->|pull: invoices| Invoice
    Account -->|pull: credit-memos| CreditMemo[Credit Memo]
    Account -->|pull: debit-memos| DebitMemo[Debit Memo]
    Account -->|pull: bill-runs| BillRun[Bill Run]

    Order -->|pull: parent account| Account
    Order -->|pull: line items| OrderLineItem[Order Line Item]
    Order -->|pull: subscriptions| Subscription

    OrderLineItem -->|push/delete: parent order| Order

    Subscription -->|push/delete: parent account| Account
    Subscription -->|push/delete: parent order| Order

    Contact -->|push/delete: parent account| Account

    Invoice -->|push/delete: parent account| Account
    Invoice -->|always: bill run| BillRun

    CreditMemo -->|push/delete: parent account| Account
    CreditMemo -->|always: bill run via sourceId| BillRun

    DebitMemo -->|push/delete: parent account| Account

    BillRun -->|always: parent account| Account
    BillRun -->|pull/push/delete: invoices| Invoice
    BillRun -->|pull/push/delete: credit-memos| CreditMemo
    BillRun -->|pull/push/delete: debit-memos| DebitMemo

    Product -->|pull/push/delete: rate plans via ZOQL| ProductRatePlan[Product Rate Plan]

    ProductRatePlan -->|always: parent product| Product
    ProductRatePlan -->|pull: charges via ZOQL| ProductRatePlanCharge[Product Rate Plan Charge]

    ProductRatePlanCharge -->|always: parent rate plan| ProductRatePlan
```

### Traversal Rules Summary

| Resource | Dependency Direction | Condition |
|----------|---------------------|-----------|
| account | → contacts, orders, subscriptions, invoices, credit-memos, debit-memos, bill-runs | pull only |
| account | → parent account (if `parentId` set) | always |
| contact | → parent account | push/delete only |
| order | → parent account (via account number lookup) | always |
| order | → order line items, subscriptions | always |
| order-line-item | → parent order | push/delete only |
| subscription | → parent account, parent order | push/delete only |
| product | → product-rate-plans (ZOQL) | always |
| product-rate-plan | → parent product | always |
| product-rate-plan | → product-rate-plan-charges (ZOQL) | pull only |
| product-rate-plan-charge | → parent product-rate-plan | always |
| invoice | → parent account | push/delete only |
| invoice | → bill run (if `billRunId` set) | always |
| credit-memo | → parent account | push/delete only |
| credit-memo | → bill run (if `sourceId` set, via ZOQL) | always |
| debit-memo | → parent account | push/delete only |
| bill-run | → parent account (if `accountId` set) | always |
| bill-run | → invoices (ZOQL), credit-memos, debit-memos (ZOQL) | always |

A visited-set prevents loops: if a resource has already been processed in the current traversal it is skipped, so circular relationships (e.g. account → order → account) do not cause infinite recursion.

**Partial-traversal reporting.** If a related object can't be pulled — because a lookup fails (e.g. Zuora rejects a ZOQL query) or an individual dependent fetch errors — the requested object itself is still pulled successfully, and at the end of the run ZDF prints **one consolidated warning per parent** listing what was missed, e.g.:

```
⚠ Some dependent objects of bill-run BR-001 were not pulled: invoices (invalid type: invoice); debit-memos (…)
```

This never aborts the pull and never writes a corrupt file — it only tells you which related records were skipped so you can re-pull them explicitly if needed.

---

## Updatable Fields

`push` commands strip all fields not in the allowlist before sending to Zuora. Custom fields (ending in `__c`) always pass through regardless of the allowlist.

| Resource | Sample Updatable Fields |
|----------|------------------------|
| account | `name`, `autoPay`, `paymentTerm`, `notes`, `batch`, `billCycleDay` |
| contact | `firstName`, `lastName`, `workEmail`, `address1`, `city`, `state`, `country` |
| subscription | `autoRenew`, `notes`, `currentTerm`, `renewalTerm`, `termType` |
| order | `category`, `description`, `orderDate`, `reasonCode` |
| order-line-item | `itemName`, `quantity`, `amountPerUnit`, `description`, `taxCode` |
| product | `Name`, `SKU`, `Description`, `EffectiveStartDate`, `EffectiveEndDate`, `AllowFeatureChanges` |
| product-rate-plan | `Name`, `Description`, `EffectiveStartDate`, `EffectiveEndDate` |
| product-rate-plan-charge | `Name`, `Description`, `BillingPeriod`, `AccountingCode`, `TaxCode`, `UOM` |
| invoice | `autoPay`, `comments`, `dueDate`, `invoiceDate`, `paymentTerm` |
| credit-memo | `comment`, `excludeFromAutoApplyRules`, `reasonCode`, `transferredToAccounting` |
| debit-memo | `autoPay`, `comment`, `paymentTerm`, `reasonCode`, `transferredToAccounting` |

Note: product, product-rate-plan, and product-rate-plan-charge use the legacy `/v1/object/` API which requires **PascalCase** field names.

---

## Output Directory Layout

Files are named by a resource's **natural key** where its Zuora endpoints accept that key
(account/subscription/invoice/credit-memo/debit-memo, plus order which has always used the order
number); everything else is named by the internal id. This makes filenames human-readable and
stable across a tenant refresh.

```
zdf-output/
├── accounts/
│   └── {accountNumber}.json
├── contacts/
│   └── {id}.json
├── subscriptions/
│   └── {subscriptionNumber}.json
├── orders/
│   └── {orderNumber}.json
├── order-line-items/
│   └── {id}.json
├── products/
│   └── {SKU}.json                # SKU-named; push/delete resolve the internal id from _zdf/record
├── product-rate-plans/
│   └── {id}.json
├── product-rate-plan-charges/
│   └── {id}.json
├── invoices/
│   └── {invoiceNumber}.json
├── credit-memos/
│   └── {memoNumber}.json
├── debit-memos/
│   └── {memoNumber}.json
├── bill-runs/
│   └── {id}.json
├── workflows/
│   └── {id}.json
├── billing-templates/
│   └── {name}_{id}.json
└── data-queries/
    └── {jobId}.json
```

Files are written atomically (full replacement on every pull/push).

**Natural-key naming & round-trips.** For the natural-keyed resources above, `pull <resource> <id>`
(the Zuora endpoints accept the id **or** the number) writes the file under the natural key — the
success message prints the exact path. You can then `push`/`delete` using **either** the natural
key or the internal id: if the direct `<arg>.json` isn't found, ZDF locates the file by the stored
record id. `template` files (below) and `create <resource> <name>` use the literal name you give.
