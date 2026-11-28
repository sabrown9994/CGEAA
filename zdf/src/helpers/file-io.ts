import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, unlinkSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { RESOURCE_SUBFOLDERS, OUTPUT_DIR } from '../constants.js';
import { fileNameFor, hasNaturalKey, recordId, NATURAL_KEY, sanitizeForFilename } from './resource-registry.js';
import { getOutputDirOverride } from './snapshot-options.js';

// `--output-dir` (global option) — set per invocation by runCommand. See snapshot-options.ts.
export { setOutputDirOverride } from './snapshot-options.js';

/**
 * Natural-key-named resources write their file as `<naturalKey>.json`, but `pull` is typically
 * invoked with the internal Zuora id — so a later `push`/`delete` by that same id would miss the
 * file. When the direct `<nameOrId>.json` path doesn't exist for such a resource, scan the folder
 * for the .json whose STORED record id matches `nameOrId` and return that path. Returns null if
 * nothing matches (or the resource isn't natural-keyed / dir absent). JSON only.
 */
function findByStoredId(resourceType: string, nameOrId: string): string | null {
  if (!hasNaturalKey(resourceType)) return null;
  const dir = join(outputDir(), sanitizeSegment(RESOURCE_SUBFOLDERS[resourceType] ?? resourceType));
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as Record<string, unknown>;
      if (matchesStoredId(rec, nameOrId)) return join(dir, f);
    } catch {
      // ignore unparseable files
    }
  }
  return null;
}

/** A record matches an internal id if it's the record's own current id (recordId) OR ANY id stored
 * in its `_zdf` cross-tenant map. The `_zdf` fallback matters after a cross-tenant push: the file is
 * re-fetched from the target tenant, so `recordId` becomes the TARGET id, while a sibling FK (e.g. an
 * invoice's `accountId`) still references the SOURCE-tenant id — which lives on in `_zdf[sourceEnv].id`.
 * Matching on `_zdf` ids keeps the file findable by the id in any tenant it's known in. */
function matchesStoredId(rec: Record<string, unknown>, id: string): boolean {
  if (recordId(rec) === id) return true;
  const envMap = rec['_zdf'];
  if (envMap && typeof envMap === 'object') {
    for (const entry of Object.values(envMap as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && (entry as Record<string, unknown>)['id'] === id) return true;
    }
  }
  return false;
}

/** Precedence: `--output-dir` (setOutputDirOverride) → ZDF_OUTPUT_DIR → the default. Every resource
 * reader/writer below resolves its path through this, so the override applies to all of them. */
function outputDir(): string {
  return getOutputDirOverride() ?? process.env.ZDF_OUTPUT_DIR ?? OUTPUT_DIR;
}

/**
 * Returns the effective output directory (honors the --output-dir / ZDF_OUTPUT_DIR overrides).
 * Use this for generic/bare directory references in user-facing messages
 * where a specific resource path via resolveFilePath() doesn't apply
 * (e.g. help text with a placeholder name, or a batch-completion summary).
 */
export function getOutputDir(): string {
  return outputDir();
}

/**
 * Sanitize a path segment to prevent path traversal attacks.
 * Only allows alphanumeric characters, hyphens, underscores, and dots.
 */
function sanitizeSegment(segment: string): string {
  if (segment.length === 0) {
    throw new Error('Path segment cannot be empty.');
  }
  if (/[^a-zA-Z0-9\-_.]/.test(segment)) {
    throw new Error(`Invalid path segment "${segment}": only alphanumeric, hyphens, underscores, and dots are allowed.`);
  }
  return segment;
}

function resourcePath(resourceType: string, nameOrId: string, ext = 'json'): string {
  const rawSubfolder = RESOURCE_SUBFOLDERS[resourceType] ?? resourceType;
  const safeSubfolder = sanitizeSegment(rawSubfolder);
  const safeNameOrId = sanitizeSegment(nameOrId);
  const safeExt = sanitizeSegment(ext);
  return join(outputDir(), safeSubfolder, `${safeNameOrId}.${safeExt}`);
}

export function readResourceFile(resourceType: string, nameOrId: string, ext = 'json'): unknown {
  let p = resourcePath(resourceType, nameOrId, ext);
  if (!existsSync(p)) {
    // Natural-key-named resource pulled by internal id: find the file by its stored id.
    const alt = ext === 'json' ? findByStoredId(resourceType, nameOrId) : null;
    if (alt) {
      p = alt;
    } else {
      const hint = hasNaturalKey(resourceType)
        ? ` (Note: ${resourceType} files are named by their natural key — check the path printed by 'pull'.)`
        : '';
      throw new Error(
        `No file found at ${p}. Run 'cgeaa zuora pull ${resourceType} ${nameOrId}' first or provide --file <path>.${hint}`
      );
    }
  }
  const contents = readFileSync(p, 'utf-8');
  if (ext === 'sql') return contents;
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error(`Failed to parse JSON at ${p}: file may be malformed.`);
  }
}

/**
 * Reads a resource file by its EXACT filename — no `findByStoredId` id-scan fallback. Used by the
 * cross-tenant `_zdf` map merge (env-map.ts `mergeExistingEnvMap`), which must look up the
 * existing file by the SAME name `writeResourceFile` is about to use (typically derived from the
 * record's natural key), not by an internal id that differs per tenant — the id-scan fallback
 * would either miss the file (natural key case, wrong scan target) or match the wrong file
 * entirely (id-keyed case, since the tenant-specific id is exactly what's changing). Returns
 * `undefined` (never throws) when the file doesn't exist or can't be parsed.
 */
export function readResourceFileIfExists(resourceType: string, fileName: string, ext = 'json'): unknown | undefined {
  const p = resourcePath(resourceType, fileName, ext);
  if (!existsSync(p)) return undefined;
  const contents = readFileSync(p, 'utf-8');
  if (ext === 'sql') return contents;
  try {
    return JSON.parse(contents);
  } catch {
    return undefined;
  }
}

/**
 * Reads a resource file when the caller's reference could be EITHER the natural key (the file's
 * actual on-disk name for natural-keyed resources) OR the resource's internal Zuora id (e.g. a
 * cross-tenant FK captured on another record, like a memo's `invoiceId`) — mirrors
 * `readResourceFile`'s own id-scan fallback, but never throws. Tries the exact filename first
 * (`readResourceFileIfExists`); if that misses and the resource is natural-keyed, falls back to
 * `findByStoredId` to scan for the file whose STORED record id matches `idOrName`. Returns
 * `undefined` (never throws) when nothing matches either way. JSON only (no `sql` ext — that
 * extension has no natural-key/id ambiguity to resolve).
 */
export function readResourceFileByIdOrName(resourceType: string, idOrName: string): unknown | undefined {
  const direct = readResourceFileIfExists(resourceType, idOrName);
  if (direct !== undefined) return direct;
  const altPath = findByStoredId(resourceType, idOrName);
  if (!altPath) return undefined;
  try {
    return JSON.parse(readFileSync(altPath, 'utf-8'));
  } catch {
    return undefined;
  }
}

/**
 * Path counterpart of `readResourceFileByIdOrName`: the on-disk path of the resource file named
 * `idOrName` (exact filename), else of the file whose stored id / any `_zdf` id matches it
 * (natural-keyed resources). Returns `undefined` (never throws) when nothing matches or `idOrName`
 * is not a valid filename segment. Used by `create … --map-to` to locate the snapshot to annotate.
 */
export function resolveResourceFilePathByIdOrName(resourceType: string, idOrName: string): string | undefined {
  try {
    const direct = resourcePath(resourceType, idOrName);
    if (existsSync(direct)) return direct;
  } catch {
    return undefined; // not a safe path segment (e.g. contains '/') — cannot name a resource file
  }
  return findByStoredId(resourceType, idOrName) ?? undefined;
}

export function writeResourceFile(resourceType: string, id: string, data: unknown, ext = 'json'): string {
  // Name the file by the resource's natural key when it has one (derived from the record);
  // otherwise fall back to the id. JSON only — non-JSON artifacts (e.g. data-query .sql) use the id.
  const fileName = ext === 'json' && data && typeof data === 'object'
    ? fileNameFor(resourceType, id, data as Record<string, unknown>)
    : id;
  const p = resourcePath(resourceType, fileName, ext);
  mkdirSync(dirname(p), { recursive: true });
  const content = ext === 'sql' ? String(data) : JSON.stringify(data, null, 2);
  writeFileSync(p, content, 'utf-8');
  return p;
}

/**
 * Write a resource file under a LITERAL filename (no natural-key derivation). Used by the
 * `template` command, whose skeleton bodies carry placeholder values that must not drive the
 * filename. Returns the written path.
 */
export function writeResourceFileAs(resourceType: string, fileName: string, data: unknown, ext = 'json'): string {
  const p = resourcePath(resourceType, fileName, ext);
  mkdirSync(dirname(p), { recursive: true });
  const content = ext === 'json' ? JSON.stringify(data, null, 2) : String(data);
  writeFileSync(p, content, 'utf-8');
  return p;
}

export function renameResourceFile(resourceType: string, oldName: string, newId: string, ext = 'json'): void {
  const oldPath = resourcePath(resourceType, oldName, ext);
  const newPath = resourcePath(resourceType, newId, ext);
  renameSync(oldPath, newPath);
}

export function deleteResourceFile(resourceType: string, id: string, ext = 'json'): void {
  let p = resourcePath(resourceType, id, ext);
  // Natural-key-named resource being cleaned up by internal id: find the real file by stored id
  // so we don't leave an orphaned local file after the remote record is gone.
  if (!existsSync(p) && ext === 'json') {
    p = findByStoredId(resourceType, id) ?? p;
  }
  if (existsSync(p)) unlinkSync(p);
}

/** Envs OTHER than `activeEnv` that the record's `_zdf` map links to a record id. */
function otherEnvLinks(rec: Record<string, unknown>, activeEnv: string | undefined): string[] {
  const envMap = rec['_zdf'];
  if (!envMap || typeof envMap !== 'object' || Array.isArray(envMap)) return [];
  return Object.entries(envMap as Record<string, unknown>)
    .filter(([env, entry]) => env !== activeEnv && !!entry && typeof entry === 'object'
      && typeof (entry as Record<string, unknown>)['id'] === 'string' && (entry as Record<string, unknown>)['id'] !== '')
    .map(([env]) => env);
}

/**
 * Whether a local file holds the ACTIVE env's copy of the record requested as `id` (an internal id
 * OR a natural key such as a memo number), so a 404 for `id` in the active env means "this file's
 * record is gone". Both must hold:
 *   - the file IDENTIFIES `id`: its own record id is `id`, its natural key (or natural-key
 *     filename) is `id`, or `_zdf[activeEnv].key` is `id`; and
 *   - its CONTENT is the active env's record: `_zdf[activeEnv].id` is the file's own record id, or
 *     it carries no `_zdf` link to any OTHER env (an ordinary single-env file).
 * A file matched ONLY via another env's `_zdf[X].id`, or holding another env's record (e.g. a
 * Production snapshot, even one `--map-to`-linked to an active-env replica with the same number),
 * is not. Unparseable / non-object files keep the legacy behavior (deletable).
 */
function ownedByActiveEnv(resourceType: string, parsed: unknown, id: string, activeEnv: string | undefined): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  const rec = parsed as Record<string, unknown>;
  const ownId = recordId(rec);
  const envMap = rec['_zdf'];
  let active: Record<string, unknown> | undefined;
  if (activeEnv !== undefined && envMap && typeof envMap === 'object' && !Array.isArray(envMap)) {
    const entry = (envMap as Record<string, unknown>)[activeEnv];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) active = entry as Record<string, unknown>;
  }
  const naturalKey = NATURAL_KEY[resourceType]?.(rec);
  const identifies = ownId === id
    || (naturalKey !== undefined && (naturalKey === id || sanitizeForFilename(naturalKey) === id))
    || (active !== undefined && active['key'] === id);
  if (!identifies) return false;
  if (active !== undefined && ownId !== undefined && active['id'] === ownId) return true;
  return otherEnvLinks(rec, activeEnv).length === 0;
}

function readJsonOrUndefined(p: string): unknown {
  try {
    return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    return undefined;
  }
}

/**
 * The "remote record is gone" cleanup for a pull whose GET 404'd in `activeEnv`. Unlike
 * `deleteResourceFile` (whose stored-id fallback matches ANY `_zdf[env].id`), this only removes a
 * file that holds the ACTIVE env's copy of `id` (see `ownedByActiveEnv`) — a 404 in one tenant
 * says nothing about another tenant's snapshot, so a file linked to another env is KEPT and
 * returned in `kept` (with the env names it is linked to) for the caller to warn about.
 * Candidates: the exact `<id>.json` if present, else (natural-keyed resources) every file whose
 * stored id / `_zdf` id matches; at most one file is deleted (the first owned match), as before.
 */
export function deleteResourceFileForActiveEnv(
  resourceType: string,
  id: string,
  activeEnv: string | undefined,
): { deleted: string | null; kept: Array<{ path: string; linkedTo: string[] }> } {
  const kept: Array<{ path: string; linkedTo: string[] }> = [];
  const consider = (p: string): boolean => {
    const parsed = readJsonOrUndefined(p);
    if (ownedByActiveEnv(resourceType, parsed, id, activeEnv)) {
      unlinkSync(p);
      return true;
    }
    kept.push({ path: p, linkedTo: otherEnvLinks(parsed as Record<string, unknown>, activeEnv) });
    return false;
  };
  const direct = resourcePath(resourceType, id);
  if (existsSync(direct)) return { deleted: consider(direct) ? direct : null, kept };
  if (!hasNaturalKey(resourceType)) return { deleted: null, kept };
  const dir = join(outputDir(), sanitizeSegment(RESOURCE_SUBFOLDERS[resourceType] ?? resourceType));
  if (!existsSync(dir)) return { deleted: null, kept };
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const p = join(dir, f);
    const parsed = readJsonOrUndefined(p);
    if (!parsed || typeof parsed !== 'object' || !matchesStoredId(parsed as Record<string, unknown>, id)) continue;
    if (consider(p)) return { deleted: p, kept };
  }
  return { deleted: null, kept };
}

export function resolveFilePath(resourceType: string, nameOrId: string, ext = 'json'): string {
  return resourcePath(resourceType, nameOrId, ext);
}
