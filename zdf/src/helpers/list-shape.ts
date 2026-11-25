type Rec = Record<string, unknown>;

/** The list under `wanted` (case-insensitive key). A missing/null value is an empty page; any other
 * non-array value is a readable error naming the endpoint (never a raw `… is not iterable`). */
export function listByKey(res: Rec | undefined, wanted: string, path: string): Rec[] {
  if (!res || typeof res !== 'object') return [];
  const key = Object.keys(res).find((k) => k.toLowerCase() === wanted.toLowerCase());
  const value = key ? res[key] : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`unexpected response shape from ${path.replace(/[?#].*$/, '')}: expected an array under '${key ?? wanted}'`);
  }
  return value as Rec[];
}
