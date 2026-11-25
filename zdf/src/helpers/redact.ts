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

// Bearer-style credentials: an `Authorization: Bearer <token>` header value, or a bare
// `Bearer <token>` anywhere in free text (error bodies, gateway echoes, error messages).
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9\-._~+/=]+/gi;
// Any `access_token` / `client_secret` / `X-Amz-*` query or form parameter value.
const SECRET_PARAM_RE = /\b(access_token|client_secret|X-Amz-[A-Za-z-]+)=([^&\s"'<>]*)/gi;

/**
 * Scrubs credentials out of free TEXT that is about to be shown to the user or logged: bearer
 * tokens, `access_token` / `client_secret` parameters, and presigned-S3 `X-Amz-*` parameters.
 * Structured values should go through `redactPresigned` first; this is for strings (error
 * messages, raw error-body snippets) where a credential could sit anywhere in the text.
 */
export function scrubSecrets(text: string): string {
  return text.replace(BEARER_RE, `$1 ${REDACTED}`).replace(SECRET_PARAM_RE, `$1=${REDACTED}`);
}

/** URL without its query string / fragment (which can carry presigned credentials). */
function urlPath(url: unknown): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined;
  return url.replace(/[?#].*$/, '');
}

/**
 * A SANITIZED, human-readable description of a thrown value for `--debug` output. Never dumps the
 * raw object: an AxiosError carries `config.headers.Authorization` (the bearer token),
 * `config.data` (the OAuth client secret on a token request) and `request._header`, all of which
 * `util.inspect` would print. Only the error name/message, `code`, HTTP status, method + URL path
 * (query string dropped) and the stack frames are included, each scrubbed with `scrubSecrets`.
 */
export function describeErrorForDebug(err: unknown): string {
  try {
    if (err === null || typeof err !== 'object') return scrubSecrets(String(err));
    const e = err as {
      name?: unknown; message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; stack?: unknown;
      response?: { status?: unknown }; config?: { method?: unknown; url?: unknown; baseURL?: unknown };
    };
    const parts: string[] = [];
    const name = typeof e.name === 'string' && e.name ? e.name : 'Error';
    parts.push(`${name}: ${typeof e.message === 'string' ? e.message : '<no message>'}`);
    if (typeof e.code === 'string' || typeof e.code === 'number') parts.push(`code=${e.code}`);
    const status = e.response?.status ?? e.statusCode ?? e.status;
    if (typeof status === 'number') parts.push(`status=${status}`);
    const method = typeof e.config?.method === 'string' ? e.config.method.toUpperCase() : undefined;
    const path = urlPath(e.config?.url);
    if (method || path) parts.push(`request=${[method, path].filter(Boolean).join(' ')}`);
    let text = parts.join(' | ');
    if (typeof e.stack === 'string') {
      const frames = e.stack.split('\n').filter((l) => /^\s+at /.test(l));
      if (frames.length) text += `\n${frames.join('\n')}`;
    }
    return scrubSecrets(text);
  } catch {
    return '<undescribable error>';
  }
}
