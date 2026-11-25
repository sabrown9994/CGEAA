const REDACTED = '<redacted>';

/**
 * Deep-copies `value`, replacing anything that could carry presigned S3 credentials with
 * "<redacted>": every string containing `X-Amz-` (case-insensitive), and the `dataFile` key
 * (the Data Query result URL) whenever it is present and non-empty. Used before any job
 * object is written to disk so temporary AWS credentials never land in a repo.
 */
export function redactPresigned<T>(value: T): T {
  return walk(value) as T;
}

function walk(v: unknown): unknown {
  if (typeof v === 'string') return /x-amz-/i.test(v) ? REDACTED : v;
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'dataFile' && val !== undefined && val !== null && val !== '') out[k] = REDACTED;
      else out[k] = walk(val);
    }
    return out;
  }
  return v;
}
