// Standalone (charge-based) debit/credit memo create — FINT-17214 gap G1 / AC-1.
//
// `create debit-memo|credit-memo <name> --account <key>` posts to the BARE `POST /v1/{kind}s`
// endpoint with `charges[]` referencing a product rate plan charge, so the memo lands on the
// account the user names (the invoice-scoped `--invoice` path always lands on the invoice's owner,
// which is wrong after a subscription ownership change). Tenant facts this module encodes (found
// live during FINT-17214, see ZDF-GAP-ANALYSIS-FINT-17214.md G1):
//   - charge-line field names depend on the API version (live intQA matrix, task 13 Q5): with NO
//     `zuora-version` header `chargeId` + `memoItemAmount` work; with `330.0`
//     `productRatePlanChargeId` + `amount` work; in between it is non-monotonic (the old shape is
//     rejected at 256.0/257.0/329.0 but accepted at 224.4 and 258–310), so other versions get the
//     user's lines as written;
//   - `taxItems` / `taxAutoCalculation` are rejected on charge-based memos — the tax engine
//     (Avalara) always calculates tax, so the only safe flow is Draft → inspect tax → post/delete;
//   - a debit memo inherits `autoPay: true` from the account unless the body says otherwise, which
//     for an offsetting memo risks a real card charge — so autoPay defaults to false here.
// Every validation below runs BEFORE any network call.
import { readFileSync, writeFileSync } from 'fs';
import { apiGet, apiPost, getZuoraVersion, zuoraVersionAtLeast } from '../api/client.js';
import { readResourceFile, writeResourceFile, renameResourceFile } from './file-io.js';
import { output } from './output.js';
import { assertSuccess, assertReadSuccess, ZuoraWriteResponse, ZuoraReadResponse } from './zuora-response.js';
import { stripEnvMap, activeEnvName, getEnvEntry, setEnvEntry, carryForwardEnvMap, EnvMap, ENV_MAP_KEY } from './env-map.js';
import { crossTenantKeyValue } from './upsert.js';
import { reasonText } from './reason-text.js';
import { applyMapTo, PreparedMapTo } from './memo-map-to.js';
import { runNonIdempotent } from './non-idempotent.js';

export type MemoKind = 'debit-memo' | 'credit-memo';
type Rec = Record<string, unknown>;

const HEX32 = /^[0-9a-f]{32}$/i;
const TAX_KEYS = ['taxItems', 'taxAutoCalculation'] as const;
/** Charge-line shapes: user-facing (and zuora-version >= 330) vs no zuora-version header (tenant default). */
const NEW_SHAPE = { id: 'productRatePlanChargeId', amount: 'amount' } as const;
const OLD_SHAPE = { id: 'chargeId', amount: 'memoItemAmount' } as const;

const noun = (kind: MemoKind): string => (kind === 'debit-memo' ? 'debit memo' : 'credit memo');
const title = (kind: MemoKind): string => (kind === 'debit-memo' ? 'Debit memo' : 'Credit memo');
const endpoint = (kind: MemoKind): string => `/v1/${kind}s`;
const has = (o: Rec, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Case-insensitive key read (exact key wins). */
function getCI(o: unknown, key: string): unknown {
  if (!isObj(o)) return undefined;
  if (has(o, key)) return o[key];
  const lower = key.toLowerCase();
  const k = Object.keys(o).find((x) => x.toLowerCase() === lower);
  return k === undefined ? undefined : o[k];
}

export interface CreateFlags {
  invoice?: string;
  account?: string;
  autoPay?: boolean;
  post?: boolean;
}

/** Validates the create flag matrix and returns which create path to take. Pure; throws on misuse. */
export function resolveCreateMode(kind: MemoKind, opts: CreateFlags): 'invoice' | 'account' {
  if (kind === 'credit-memo' && opts.autoPay) {
    throw new Error('--auto-pay is not supported for credit memos (debit memos only).');
  }
  if (opts.invoice && opts.account) {
    throw new Error(`create ${kind}: --invoice and --account are mutually exclusive; pass exactly one.`);
  }
  if (!opts.invoice && !opts.account) {
    throw new Error(
      `create ${kind} requires exactly one of --invoice <invoiceId> (invoice-scoped memo, created on the ` +
      `invoice's owner) or --account <accountNumber|accountId> (standalone charge-based memo with charges[]).`
    );
  }
  if (opts.invoice) {
    for (const [flag, set] of [['--auto-pay', opts.autoPay], ['--post', opts.post]] as const) {
      if (set) {
        throw new Error(
          `${flag} is only valid with --account (standalone charge-based create); the --invoice create posts the body verbatim.`
        );
      }
    }
    return 'invoice';
  }
  return 'account';
}

/** The charge-line output mode for the active API version — only the two live-verified ones rename. */
function chargeShapeFor(): { kind: 'rename'; out: typeof NEW_SHAPE | typeof OLD_SHAPE } | { kind: 'as-written'; version: string } {
  const v = getZuoraVersion();
  if (v === undefined) return { kind: 'rename', out: OLD_SHAPE };
  if (zuoraVersionAtLeast(330)) return { kind: 'rename', out: NEW_SHAPE };
  return { kind: 'as-written', version: v };
}

/**
 * Accepts each charge line in either shape (`productRatePlanChargeId`+`amount` or
 * `chargeId`+`memoItemAmount`) and emits the shape the active API version expects. Only the
 * live-verified versions are renamed (task 13 Q5): no `zuora-version` → the old shape; `>= 330` →
 * the new shape. Any other version (set but < 330, or unparseable) behaves non-monotonically on this
 * tenant, so the lines are sent EXACTLY as written, with one warning. Every other key on the line is
 * copied untouched. Never mutates the input. Throws (naming `charges[i]`) on a non-object line, a line
 * mixing both shapes' keys, a missing/blank identifier, or an amount that isn't a positive finite
 * number — in every mode, before anything is warned or sent.
 */
export function normalizeChargeLines(charges: Rec[]): Rec[] {
  const mode = chargeShapeFor();
  const result = charges.map((line, i) => {
    if (!isObj(line)) throw new Error(`charges[${i}] must be a JSON object.`);
    const hasOld = has(line, OLD_SHAPE.id) || has(line, OLD_SHAPE.amount);
    const hasNew = has(line, NEW_SHAPE.id) || has(line, NEW_SHAPE.amount);
    if (hasOld && hasNew) {
      throw new Error(
        `charges[${i}] mixes charge-line shapes: use either productRatePlanChargeId + amount or ` +
        `chargeId + memoItemAmount, not keys from both.`
      );
    }
    const src = hasOld ? OLD_SHAPE : NEW_SHAPE;
    const id = line[src.id];
    if (typeof id !== 'string' || !id.trim()) {
      throw new Error(
        `charges[${i}] has no charge identifier: set productRatePlanChargeId (or chargeId) to the product rate plan charge id.`
      );
    }
    const amount = line[src.amount];
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      const shown = typeof amount === 'number' ? String(amount) : JSON.stringify(amount) ?? 'missing';
      throw new Error(`charges[${i}] amount (${src.amount}) must be a positive number; got ${shown}.`);
    }
    const copy: Rec = { ...line };
    if (mode.kind === 'as-written') return copy;
    delete copy[src.id];
    delete copy[src.amount];
    copy[mode.out.id] = id;
    copy[mode.out.amount] = amount;
    return copy;
  });
  if (mode.kind === 'as-written') {
    output.warn(
      `--zuora-version ${mode.version}: charge field names for this version are not verified; sending your charge ` +
      'lines as written (verified: no header → chargeId+memoItemAmount; 330.0 → productRatePlanChargeId+amount)'
    );
  }
  return result;
}

/** Throws if `taxItems` / `taxAutoCalculation` (exact, case-sensitive keys) appear ANYWHERE in
 * the body — top level, `charges[i]`, or any deeper nested object/array (e.g. `items[0].taxItems`)
 * — naming the path. Charge-based memos are always taxed by the tax engine and Zuora rejects both
 * fields on this path. Presence alone is rejected (even `false`/`[]`). The `_zdf` map and custom
 * fields (`__c`) are not walked. */
export function assertNoTaxOverrides(kind: MemoKind, body: Rec): void {
  const base =
    `Charge-based ${noun(kind)}s are always tax-calculated by the tax engine; ` +
    `remove taxItems/taxAutoCalculation from the body`;
  const seen = new WeakSet<object>();
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    for (const [k, v] of Object.entries(node as Rec)) {
      if (path === '' && k === ENV_MAP_KEY) continue;
      if (k.endsWith('__c')) continue;
      const here = path ? `${path}.${k}` : k;
      if ((TAX_KEYS as readonly string[]).includes(k)) throw new Error(`${base} (${here})`);
      walk(v, here);
    }
  };
  walk(body, '');
}

/** Item arrays that belong to the invoice-scoped create (or a pulled memo), never a charge-based one. */
const INVOICE_PATH_KEYS = ['items', 'invoiceItems', 'debitMemoItems', 'creditMemoItems'] as const;
/** Read-only / response-only fields — typically present because the file is a PULLED memo. */
const READ_ONLY_KEYS = [
  'id', 'number', 'memoNumber', 'status', 'invoiceId', 'totalAmount', 'taxAmount', 'balance', 'createdDate', 'updatedDate',
] as const;

/** Rejects (pre-network) top-level keys that must not reach the standalone `POST /v1/{kind}s`:
 * invoice-scoped item arrays and read-only fields. Custom fields (`__c`) and `_zdf` are unaffected. */
export function assertNoForeignFields(kind: MemoKind, body: Rec): void {
  const itemKeys = INVOICE_PATH_KEYS.filter((k) => has(body, k));
  const roKeys = READ_ONLY_KEYS.filter((k) => has(body, k));
  if (itemKeys.length === 0 && roKeys.length === 0) return;
  const parts: string[] = [];
  if (itemKeys.length) {
    parts.push(
      `${itemKeys.join(', ')} belong${itemKeys.length === 1 ? 's' : ''} to the invoice-scoped create ` +
      `(--invoice); a standalone --account ${noun(kind)} takes charges[] only`
    );
  }
  if (roKeys.length) {
    parts.push(`${roKeys.join(', ')} ${roKeys.length === 1 ? 'is a' : 'are'} read-only field${roKeys.length === 1 ? '' : 's'} (e.g. from a pulled memo) and cannot be sent on create`);
  }
  throw new Error(`Standalone ${kind} create: ${parts.join('; ')}. Remove ${[...itemKeys, ...roKeys].join(', ')} from the body.`);
}

/** Resolves the single account field to send. `--account` 32-hex → `accountId`, else
 * `accountNumber`. A body value of the SAME field type that differs → throw; a body field of the
 * OTHER type is dropped (the flag wins) so exactly one account field is sent. Mutates `body`. */
function applyAccount(kind: MemoKind, body: Rec, account: string | undefined): void {
  if (account === undefined) {
    const present = ['accountId', 'accountNumber'].filter((k) => body[k] !== undefined && body[k] !== null && String(body[k]).trim());
    if (present.length !== 1) {
      throw new Error(`Standalone ${kind} create needs exactly one account: pass --account <accountNumber|accountId>.`);
    }
    return;
  }
  const key = account.trim();
  if (!key) throw new Error('--account must not be blank.');
  const field = HEX32.test(key) ? 'accountId' : 'accountNumber';
  const other = field === 'accountId' ? 'accountNumber' : 'accountId';
  const bodyVal = body[field];
  if (bodyVal !== undefined && bodyVal !== null) {
    const a = String(bodyVal).trim();
    const same = field === 'accountId' ? a.toLowerCase() === key.toLowerCase() : a === key;
    if (!same) {
      throw new Error(
        `Body ${field} "${a}" conflicts with --account ${key}; remove it from the body or make them match.`
      );
    }
  }
  delete body[other];
  body[field] = key;
}

/** autoPost / autoPay resolution (AC-1.4 / AC-1.5): the flag forces true; otherwise the result is
 * false. A body `true` is NOT honoured silently — it must be confirmed with the flag, or the create
 * throws pre-network. A body `false` (or absence) is fine; a non-boolean is rejected. */
function confirmedFlag(body: Rec, field: string, flagName: string, forced: boolean | undefined, why: string): boolean {
  if (has(body, field)) {
    const v = body[field];
    if (typeof v !== 'boolean') throw new Error(`Body ${field} must be true or false; got ${JSON.stringify(v)}.`);
    if (v === true && !forced) throw new Error(`body sets ${field}:true; pass ${flagName} to confirm ${why}`);
  }
  return forced === true;
}

/**
 * Builds the outbound `POST /v1/{kind}s` body from the user's file. Never mutates `raw`.
 * Order: tax-override check (any depth) → invoice-path/read-only field check → strip `_zdf` →
 * account → autoPost/autoPay → charge normalisation.
 * autoPost: true iff `opts.post` (a body `autoPost:true` without `--post` throws) — default Draft.
 * autoPay (debit memos only): true iff `opts.autoPay` (a body `autoPay:true` without `--auto-pay`
 * throws). Credit memos never get an `autoPay` added (any other body field is left alone).
 */
export function buildStandaloneBody(
  kind: MemoKind,
  raw: Rec,
  opts: { account?: string; autoPay?: boolean; post?: boolean }
): Rec {
  if (!isObj(raw)) throw new Error(`The ${kind} body must be a JSON object.`);
  assertNoTaxOverrides(kind, raw);
  assertNoForeignFields(kind, raw);
  const body = stripEnvMap({ ...raw });
  applyAccount(kind, body, opts.account);
  body['autoPost'] = confirmedFlag(body, 'autoPost', '--post', opts.post,
    'posting immediately (default is Draft so tax can be reviewed first)');
  if (kind === 'debit-memo') {
    body['autoPay'] = confirmedFlag(body, 'autoPay', '--auto-pay', opts.autoPay,
      'automatic payment collection (default is false so an offsetting memo cannot trigger a card charge)');
  }
  const charges = body['charges'];
  if (!Array.isArray(charges) || charges.length === 0) {
    throw new Error(
      `Standalone ${kind} create requires a non-empty "charges" array (each line: productRatePlanChargeId + amount).`
    );
  }
  body['charges'] = normalizeChargeLines(charges as Rec[]);
  return body;
}

const show = (v: unknown): string => (v === undefined || v === null || v === '' ? 'n/a' : String(v));

/** Human-readable summary lines for a created memo. `taxLines` undefined = could not be fetched. */
export function formatMemoSummary(kind: MemoKind, memo: Rec, taxLines: Rec[] | undefined): string[] {
  const number = getCI(memo, 'number') ?? getCI(memo, 'memoNumber');
  const lines = [
    `${title(kind)} ${show(number)} (id ${show(getCI(memo, 'id'))})`,
    `  Status: ${show(getCI(memo, 'status'))}`,
    `  Total: ${show(getCI(memo, 'totalAmount') ?? getCI(memo, 'amount'))}`,
    `  Tax total: ${show(getCI(memo, 'taxAmount'))}`,
  ];
  if (taxLines === undefined) {
    lines.push('  Tax lines: unavailable (see warning above)');
  } else if (taxLines.length === 0) {
    lines.push('  Tax lines: none returned');
  } else {
    lines.push(`  Tax lines (${taxLines.length}):`);
    for (const t of taxLines) {
      const rateType = getCI(t, 'taxRateType');
      lines.push(
        `    - ${show(getCI(t, 'name'))} | jurisdiction: ${show(getCI(t, 'jurisdiction'))} | ` +
        `rate: ${show(getCI(t, 'taxRate'))}${rateType ? ` (${String(rateType)})` : ''} | ` +
        `amount: ${show(getCI(t, 'taxAmount'))} | tax date: ${show(getCI(t, 'taxDate'))}`
      );
    }
  }
  return lines;
}

/** Fetches every taxation item of a memo (items → per-item taxation-items). Throws on any failure;
 * the caller downgrades that to a warning. NOTE: taxation endpoint path verified live in Task 13. */
async function fetchTaxLines(kind: MemoKind, id: string): Promise<Rec[]> {
  const itemsRes = await apiGet<Rec>(`${endpoint(kind)}/${id}/items`);
  assertReadSuccess(itemsRes as ZuoraReadResponse, `${kind} items fetch`);
  const items = getCI(itemsRes, 'items');
  if (!Array.isArray(items)) throw new Error('the items response has no items array');
  const lines: Rec[] = [];
  for (const item of items) {
    const itemId = getCI(item, 'id');
    if (typeof itemId !== 'string' || !itemId) throw new Error('a memo item has no id');
    const res = await apiGet<Rec>(`${endpoint(kind)}/${id}/items/${itemId}/taxation-items`);
    assertReadSuccess(res as ZuoraReadResponse, `${kind} taxation-items fetch`);
    const data = getCI(res, 'data') ?? getCI(res, 'taxationItems');
    if (!Array.isArray(data)) throw new Error('the taxation-items response has no data array');
    lines.push(...(data.filter(isObj)));
  }
  return lines;
}

/** Records `_zdf[activeEnv] = {id, key}` locally. With `-f`, rewrites THAT file (the user's own
 * authored content plus the merged map); otherwise follows the existing default-file pattern
 * (write + rename to the new id). Never throws — the memo already exists in Zuora. */
function recordMapping(kind: MemoKind, name: string, file: string | undefined, raw: Rec, priorMap: EnvMap | undefined, id: string, key: string | null): void {
  const env = activeEnvName();
  try {
    if (file) {
      const rec: Rec = { ...raw };
      setEnvEntry(rec, env, { id, key });
      writeFileSync(file, JSON.stringify(rec, null, 2) + '\n', 'utf-8');
    } else {
      setEnvEntry(raw, env, { id, key });
      carryForwardEnvMap(raw, priorMap);
      writeResourceFile(kind, name, raw);
      renameResourceFile(kind, name, id);
    }
  } catch (err) {
    output.warn(
      `${title(kind)} ${id} was created, but recording ${ENV_MAP_KEY}.${env} locally failed: ${reasonText(err)}. ` +
      `Add "${ENV_MAP_KEY}": {"${env}": {"id": "${id}", "key": ${JSON.stringify(key)}}} to the file by hand.`
    );
  }
}

/** Today's date (local time) as yyyy-mm-dd — the default memo date of a memo created now. */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The full `create <kind> <name> --account <key>` flow. */
export async function createStandaloneMemo(
  kind: MemoKind,
  name: string,
  opts: { file?: string; account: string; autoPay?: boolean; post?: boolean },
  mapTo?: PreparedMapTo
): Promise<void> {
  const raw: unknown = opts.file ? JSON.parse(readFileSync(opts.file, 'utf-8')) : readResourceFile(kind, name);
  if (!isObj(raw)) throw new Error(`The ${kind} body must be a JSON object.`);
  // Duplicate guard: a file that already records a memo in THIS env was already created here —
  // re-running it would create a second financial document. No override flag by design.
  const env = activeEnvName();
  const existing = getEnvEntry(raw, env);
  if (existing?.id) {
    throw new Error(
      `This ${noun(kind)} was already created in ${env} as ${existing.key ?? existing.id} ` +
      `(${ENV_MAP_KEY}.${env} in ${opts.file ?? `the ${kind} file "${name}"`}). Remove the ${ENV_MAP_KEY}.${env} ` +
      `entry from the file (or pass a new file) to create another one on purpose.`
    );
  }
  const body = buildStandaloneBody(kind, raw, opts);
  const priorMap = raw[ENV_MAP_KEY] as EnvMap | undefined;

  if (opts.post) {
    output.warn(
      `--post: the ${noun(kind)} will be created POSTED. Tax is calculated by the tax engine and cannot be ` +
      `inspected (or the memo deleted) first. Omit --post to create a Draft.`
    );
  }
  if (kind === 'debit-memo' && body['autoPay'] === true) {
    output.warn('autoPay: true — once posted, the account\'s default payment method may be charged automatically.');
  }

  // NON-IDEMPOTENT: on a 5xx / 408 / gateway timeout / transport error the memo may exist even
  // though no `_zdf` gets recorded (so the duplicate guard cannot fire on a re-run) — say so.
  const listCmd = kind === 'debit-memo' ? 'debit-memos' : 'credit-memos';
  const res = await runNonIdempotent(
    () => apiPost<ZuoraWriteResponse & Rec>(endpoint(kind), body),
    `The memo may have been created even though no definitive response was received. Before retrying, check ` +
    `\`list ${listCmd} --account ${opts.account} --date ${localToday()}\` — re-running \`create\` can create a ` +
    `duplicate (a Posted memo cannot be removed).`
  );
  assertSuccess(res, `${kind} create`);
  const id = res['id'];
  if (typeof id !== 'string' || !id) {
    throw new Error(
      `Zuora reported success for the ${kind} create but returned no id; check the account for a new ${noun(kind)} before retrying.`
    );
  }

  let memo: Rec | undefined;
  let readErr: unknown;
  try {
    const got = await apiGet<Rec>(`${endpoint(kind)}/${id}`);
    assertReadSuccess(got as ZuoraReadResponse, `${kind} read-back`);
    memo = got;
  } catch (err) {
    readErr = err;
  }
  const key = (memo && crossTenantKeyValue(kind, memo)) ?? crossTenantKeyValue(kind, res) ?? null;
  recordMapping(kind, name, opts.file, raw, priorMap, id, key);
  // --map-to (AC-6): link a named snapshot too — before the read-back throw below (the memo exists).
  applyMapTo(kind, mapTo, id, key);
  if (!memo) {
    throw new Error(
      `${title(kind)} ${key ?? id} WAS created (id ${id}), but reading it back failed: ${reasonText(readErr)}. ` +
      `Do NOT re-run the create; inspect it with: cgeaa zuora pull ${kind} ${id}`
    );
  }
  const shownKey = key ?? id;

  if (kind === 'debit-memo') {
    const requested = body['autoPay'];
    const actual = getCI(memo, 'autoPay');
    if (actual === undefined) {
      output.warn(
        `Could not confirm autoPay on ${shownKey}: the read-back has no autoPay field (requested ${String(requested)}). ` +
        `Verify it in Zuora before posting.`
      );
    } else if (actual !== requested) {
      output.warn(
        `autoPay MISMATCH on ${shownKey}: requested ${String(requested)} but the tenant set ${String(actual)}. ` +
        (actual === true
          ? `Posting this memo may charge the customer's payment method automatically — fix autoPay (push) or delete the Draft before posting.`
          : 'Verify the account\'s payment settings before posting.')
      );
    }
  }

  let taxLines: Rec[] | undefined;
  try {
    taxLines = await fetchTaxLines(kind, id);
  } catch (err) {
    output.warn(`Could not fetch tax lines: ${reasonText(err)}`);
  }
  for (const line of formatMemoSummary(kind, memo, taxLines)) output.info(line);
  if (getCI(memo, 'status') === 'Draft') {
    output.info(
      `${shownKey} is a Draft: review the tax above, then post it with: cgeaa zuora post ${kind} ${shownKey} ` +
      `(or discard it with: cgeaa zuora delete ${kind} ${id})`
    );
  }
  output.success(`${title(kind)} created. Zuora ID: ${id}`);
}
