type Rec = Record<string, unknown>;

/** Readable text for a Zuora `reasons` / `errors` array (`code: message; …`). */
function reasonsText(res: Rec): string {
  const list = (Array.isArray(res['reasons']) ? res['reasons'] : Array.isArray(res['errors']) ? res['errors'] : []) as unknown[];
  const parts = list
    .filter((r): r is Rec => !!r && typeof r === 'object')
    .map((r) => `${r['code'] === undefined ? '' : String(r['code'])}: ${r['message'] === undefined ? '' : String(r['message'])}`);
  return parts.length ? parts.join('; ') : 'no reasons given';
}

/** The list under `wanted` (case-insensitive key). A missing/null value is an empty page; any other
 * non-array value is a readable error naming the endpoint (never a raw `… is not iterable`).
 * An HTTP-200 `success:false` envelope is an ERROR naming the endpoint and Zuora's reasons — live
 * intQA answers e.g. `GET /v1/debit-memos?sourceId=` with `{success:false, reasons:[50000020 …]}`,
 * which must never be read as "0 rows". */
export function listByKey(res: Rec | undefined, wanted: string, path: string): Rec[] {
  if (!res || typeof res !== 'object') return [];
  const endpoint = path.replace(/[?#].*$/, '');
  if (res['success'] === false) {
    throw new Error(`Zuora rejected GET ${endpoint} (success:false): ${reasonsText(res)}`);
  }
  const key = Object.keys(res).find((k) => k.toLowerCase() === wanted.toLowerCase());
  const value = key ? res[key] : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`unexpected response shape from ${endpoint}: expected an array under '${key ?? wanted}'`);
  }
  return value as Rec[];
}
