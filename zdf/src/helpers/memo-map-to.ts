// `create debit-memo|credit-memo … --map-to <resource-or-path>` (AC-6.2, FINT-17214 G6).
//
// After a successful create, records `_zdf[activeEnv] = {id, key}` of the NEW memo onto a named local
// snapshot — typically the Production memo the new lower-env memo replicates — so the two are linked
// without hand-editing the file. Other env entries are preserved (`setEnvEntry` merges) and nothing
// else in the snapshot is touched (its own `id` included). Resolution and validation happen BEFORE
// any network call (`prepareMapTo`); the post-create write (`applyMapTo`) never throws, because the
// memo already exists in Zuora — on failure it warns with the exact `_zdf` JSON to add by hand
// (mirrors memo-standalone.ts `recordMapping`).
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { RESOURCE_SUBFOLDERS } from '../constants.js';
import { getOutputDir, resolveResourceFilePathByIdOrName } from './file-io.js';
import { output } from './output.js';
import { activeEnvName, getEnvEntry, setEnvEntry, ENV_MAP_KEY } from './env-map.js';
import { reasonText } from './reason-text.js';

type Rec = Record<string, unknown>;
export type MapToKind = 'debit-memo' | 'credit-memo';

export interface PreparedMapTo {
  /** Absolute path of the snapshot to annotate. */
  path: string;
  /** True when the snapshot IS the create body file and the create path already records the
   * mapping there itself — `applyMapTo` is then a no-op. */
  skip: boolean;
}

const isObj = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const title = (kind: MapToKind): string => (kind === 'debit-memo' ? 'Debit memo' : 'Credit memo');

function sameFile(a: string, b: string | undefined): boolean {
  if (!b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/**
 * Resolves and validates `--map-to <value>` before any network call. `value` is an existing file
 * path, else a memo number / id resolved under the output dir (exact filename → stored-id scan, like
 * `readResourceFileByIdOrName`). Throws when it can't be resolved, isn't a JSON object, or already
 * maps the active env (re-mapping would orphan that link). `bodyPath` is the create body file;
 * `createRecordsMappingInBody` says whether the create path itself writes `_zdf` into that file
 * (standalone create: always; invoice-scoped: only the default-file path, which also renames it) —
 * if the snapshot is that same file, `--map-to` is redundant and becomes a no-op.
 */
export function prepareMapTo(
  kind: MapToKind,
  value: string,
  bodyPath: string | undefined,
  createRecordsMappingInBody: boolean
): PreparedMapTo {
  if (!value.trim()) throw new Error('--map-to must not be blank.');
  let path: string | undefined;
  if (existsSync(value) && statSync(value).isFile()) path = resolve(value);
  else path = resolveResourceFilePathByIdOrName(kind, value);
  if (!path) {
    throw new Error(
      `--map-to ${value}: no such file, and no local ${kind} snapshot is named or identified by it ` +
      `(looked in ${getOutputDir()}/${RESOURCE_SUBFOLDERS[kind] ?? kind}). Pull the snapshot first or pass its file path.`
    );
  }
  if (sameFile(path, bodyPath) && createRecordsMappingInBody) {
    return { path, skip: true };
  }
  let rec: unknown;
  try {
    rec = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new Error(`--map-to ${path}: cannot read the snapshot as JSON (${reasonText(err)}).`);
  }
  if (!isObj(rec)) throw new Error(`--map-to ${path}: the snapshot must be a JSON object.`);
  const env = activeEnvName();
  const existing = getEnvEntry(rec, env);
  if (existing?.id) {
    throw new Error(
      `--map-to ${path} already maps ${env} to ${existing.key ?? existing.id} (${ENV_MAP_KEY}.${env}). ` +
      `Remove that entry first if this new ${kind} should replace it.`
    );
  }
  return { path, skip: false };
}

/** Writes `_zdf[activeEnv] = {id, key}` onto the prepared snapshot. Never throws. */
export function applyMapTo(kind: MapToKind, target: PreparedMapTo | undefined, id: string, key: string | null): void {
  if (!target) return;
  const env = activeEnvName();
  if (target.skip) {
    output.info(`--map-to names the create body file itself; ${ENV_MAP_KEY}.${env} is already recorded there — nothing else to map.`);
    return;
  }
  try {
    const text = readFileSync(target.path, 'utf-8');
    const rec: unknown = JSON.parse(text);
    if (!isObj(rec)) throw new Error('the snapshot is no longer a JSON object');
    setEnvEntry(rec, env, { id, key });
    writeFileSync(target.path, JSON.stringify(rec, null, 2) + (text.endsWith('\n') ? '\n' : ''), 'utf-8');
    output.info(`Mapped ${ENV_MAP_KEY}.${env} = ${key ?? id} onto ${target.path}`);
  } catch (err) {
    output.warn(
      `${title(kind)} ${id} was created, but recording ${ENV_MAP_KEY}.${env} on ${target.path} (--map-to) failed: ${reasonText(err)}. ` +
      `Add "${ENV_MAP_KEY}": {"${env}": {"id": "${id}", "key": ${JSON.stringify(key)}}} to that file by hand (keep its other entries).`
    );
  }
}
