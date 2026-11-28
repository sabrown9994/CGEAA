const UNSERIALIZABLE = '<unserializable error object>';
const MAX_CAUSE_DEPTH = 5;

/** Safe stringify for any value; never throws and never returns a bare `[object Object]`. */
function safeText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined || v === null || typeof v !== 'object') {
    try { return String(v); } catch { return UNSERIALIZABLE; }
  }
  try {
    const s = JSON.stringify(v);
    if (typeof s === 'string') return s;
  } catch { /* fall through */ }
  return UNSERIALIZABLE;
}

function render(err: unknown, seen: WeakSet<object>, depth: number): string {
  if (err instanceof Error) {
    seen.add(err);
    let text = err.message;
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause !== undefined && cause !== null) {
      if (depth >= MAX_CAUSE_DEPTH) text += ' (cause: …)';
      else if (typeof cause === 'object' && seen.has(cause)) text += ' (cause: …)';
      else text += ` (cause: ${render(cause, seen, depth + 1)})`;
    }
    return text;
  }
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as { statusCode?: unknown; message?: unknown; errors?: unknown };
    if (typeof e.statusCode === 'number' && typeof e.message === 'string') {
      let text = `HTTP ${e.statusCode}: ${e.message}`;
      if (Array.isArray(e.errors)) {
        for (const x of e.errors as Array<{ code?: unknown; message?: unknown }>) {
          if (x && typeof x === 'object') text += `; ${x.code === undefined ? '' : safeText(x.code)}: ${x.message === undefined ? '' : safeText(x.message)}`;
        }
      }
      return text;
    }
  }
  return safeText(err);
}

/** Renders any thrown value as readable text. Zuora API failures are thrown as plain objects
 * (`{statusCode, message, errors[]}`, see handleAxiosError), not `Error`s, so `String(err)` would
 * print `[object Object]`. Never throws. */
export function reasonText(err: unknown): string {
  try {
    return render(err, new WeakSet<object>(), 0);
  } catch {
    return UNSERIALIZABLE;
  }
}
