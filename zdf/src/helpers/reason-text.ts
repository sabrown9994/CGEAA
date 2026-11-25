/** Renders any thrown value as readable text. Zuora API failures are thrown as plain objects
 * (`{statusCode, message, errors[]}`, see handleAxiosError), not `Error`s, so `String(err)` would
 * print `[object Object]`. */
export function reasonText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    return cause !== undefined && cause !== null ? `${err.message} (cause: ${reasonText(cause)})` : err.message;
  }
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as { statusCode?: unknown; message?: unknown; errors?: unknown };
    if (typeof e.statusCode === 'number' && typeof e.message === 'string') {
      let text = `HTTP ${e.statusCode}: ${e.message}`;
      if (Array.isArray(e.errors)) {
        for (const x of e.errors as Array<{ code?: unknown; message?: unknown }>) {
          if (x && typeof x === 'object') text += `; ${String(x.code ?? '')}: ${String(x.message ?? '')}`;
        }
      }
      return text;
    }
  }
  try {
    const s = JSON.stringify(err);
    return s === undefined ? String(err) : s;
  } catch {
    return '<unserializable error object>';
  }
}
