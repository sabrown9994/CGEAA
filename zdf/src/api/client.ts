import axios, { AxiosError } from 'axios';
import type { AxiosInstance } from 'axios';
import { getActiveEnv } from '../auth/config.js';
import { ensureToken } from '../auth/token.js';
import type { ZuoraErrorResponse } from '../types.js';
import { output } from '../helpers/output.js';
import { redactPresigned, scrubSecrets } from '../helpers/redact.js';

let debugEnabled = false;

export function setDebug(enabled: boolean): void {
  debugEnabled = enabled;
}

let zuoraVersionOverride: string | undefined;

export function setZuoraVersion(v: string | undefined): void {
  zuoraVersionOverride = v;
}

export function getZuoraVersion(): string | undefined {
  const v = zuoraVersionOverride ?? process.env.ZDF_ZUORA_VERSION;
  return v === undefined || v === '' ? undefined : v;
}

export function zuoraVersionAtLeast(min: number): boolean {
  const v = getZuoraVersion();
  if (v === undefined) return false;
  const n = parseFloat(v);
  return !Number.isNaN(n) && n >= min;
}

/** `--debug` logger. EVERY argument is rendered to text and passed through `scrubSecrets`, so no
 * debug line can carry a bearer token, `client_secret` / `access_token` parameter or presigned
 * `X-Amz-*` value — whatever a request body, response body or gateway-echoed error body holds. */
function log(...args: unknown[]): void {
  if (!debugEnabled) return;
  const safe = args.map((a) => {
    let text: string;
    try { text = typeof a === 'string' ? a : JSON.stringify(a) ?? String(a); } catch { text = '<unserializable>'; }
    return scrubSecrets(text);
  });
  console.error('[zdf:debug]', ...safe);
}

function createAxiosInstance(baseUrl: string): AxiosInstance {
  return axios.create({ baseURL: baseUrl });
}

async function request<T>(method: string, path: string, data?: unknown): Promise<T> {
  const env = getActiveEnv();
  const token = await ensureToken(env);
  const client = createAxiosInstance(env.baseUrl);

  const attempt = async (bearerToken: string): Promise<T> => {
    log(`→ ${method} ${env.baseUrl}${path}`);
    if (data !== undefined) log('  request body:', typeof data === 'string' ? redactPresigned(data) : JSON.stringify(redactPresigned(data), null, 2));

    const zuoraVersion = getZuoraVersion();
    const response = await client.request<T>({
      method,
      url: path,
      data,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
        ...(zuoraVersion ? { 'zuora-version': zuoraVersion } : {}),
      },
    });
    log(`← ${response.status} ${method} ${path}`);
    log('  response body:', JSON.stringify(redactPresigned(response.data), null, 2));
    return response.data;
  };

  try {
    return await attempt(token);
  } catch (err) {
    const axiosErr = err as AxiosError<{ errors?: Array<{ code: string; message: string }>; reasons?: Array<{ code: number; message: string }>; message?: string }>;
    if (axiosErr.response?.status === 401) {
      log(`← 401 ${method} ${path} (token rejected, forcing refresh and retrying once)`);
      const freshToken = await ensureToken(env, true);
      try {
        return await attempt(freshToken);
      } catch (retryErr) {
        return handleAxiosError(retryErr, method, path);
      }
    }
    return handleAxiosError(err, method, path);
  }
}

// Zuora returns error detail in several different body shapes depending on which API
// generation handled the request. This helper flattens all known shapes into a single
// list so handleAxiosError never has to fall back to a bare "HTTP {status}" when detail
// is actually present in the body. De-dup across shapes is intentionally not performed —
// a body should only ever match one shape in practice.
export function extractZuoraErrors(body: unknown): Array<{ code: string; message: string }> {
  if (typeof body !== 'object' || body === null) return [];
  const b = body as Record<string, unknown>;
  const out: Array<{ code: string; message: string }> = [];

  // v1 lowercase: { reasons: [{ code, message }] }
  if (Array.isArray(b.reasons)) {
    for (const r of b.reasons) {
      if (r && typeof r === 'object') {
        const rr = r as Record<string, unknown>;
        const message = String(rr.message ?? rr.title ?? rr.detail ?? '');
        out.push({ code: String(rr.code ?? ''), message });
      }
    }
  }

  // v1 lowercase: { errors: [{ code, message }] } or { errors: [{ code, title }] } (Workflows API)
  if (Array.isArray(b.errors)) {
    for (const e of b.errors) {
      if (e && typeof e === 'object') {
        const ee = e as Record<string, unknown>;
        const message = String(ee.message ?? ee.title ?? ee.detail ?? '');
        out.push({ code: String(ee.code ?? ''), message });
      }
    }
  }

  // Legacy object endpoints (PascalCase): { Success: false, Errors: [{ Code, Message }] }
  if (Array.isArray(b.Errors)) {
    for (const e of b.Errors) {
      if (e && typeof e === 'object') {
        const ee = e as Record<string, unknown>;
        const message = String(ee.Message ?? ee.Title ?? ee.Detail ?? '');
        out.push({ code: String(ee.Code ?? ''), message });
      }
    }
  }

  // Settings API: { errorCode, remoteHttpStatus?, messages: ["...", ...] }
  if (Array.isArray(b.messages)) {
    for (const m of b.messages) {
      out.push({ code: String((b.errorCode as unknown) ?? ''), message: String(m) });
    }
  }

  // SOAP/ZOQL-style: { FaultCode, FaultMessage } or { faultcode, faultstring }
  const faultMessage = b.FaultMessage ?? b.faultstring;
  if (typeof faultMessage === 'string' && faultMessage.length > 0) {
    const faultCode = b.FaultCode ?? b.faultcode;
    out.push({ code: String(faultCode ?? ''), message: faultMessage });
  }

  return out;
}

function handleAxiosError(err: unknown, method: string, path: string): never {
  const axiosErr = err as AxiosError<{ message?: string }>;
  if (axiosErr.response) {
    const { status, data: body } = axiosErr.response;
    log(`← ${status} ${method} ${path} (error)`);
    log('  error body:', JSON.stringify(redactPresigned(body), null, 2));
    // Everything built from the body reaches stderr / CI logs: scrub it (a gateway can echo headers).
    const errors = extractZuoraErrors(body).map((e) => ({ code: e.code, message: scrubSecrets(e.message) }));
    const bodyMessage = body?.message;
    let message =
      typeof bodyMessage === 'string' && bodyMessage.length > 0
        ? scrubSecrets(bodyMessage)
        : errors.length > 0 && errors[0].message.length > 0
          ? errors[0].message
          : `HTTP ${status}`;

    // If we ended up with a bare HTTP status but the body is non-empty, append a snippet
    // so no error detail is ever fully swallowed when not in --debug mode. The snippet ends up on
    // stderr (and CI logs), so it is redacted first: presigned-S3 values (`redactPresigned`, e.g. a
    // job record's `dataFile` echoed in a 5xx body) and bearer / secret parameters (`scrubSecrets`).
    if (message === `HTTP ${status}` && body && typeof body === 'object' && Object.keys(body).length > 0) {
      const snippet = scrubSecrets(JSON.stringify(redactPresigned(body))).substring(0, 500);
      message = `HTTP ${status}: ${snippet}${snippet.length === 500 ? '...' : ''}`;
    } else if (message === `HTTP ${status}` && body && typeof body === 'string' && body.length > 0) {
      const snippet = scrubSecrets(redactPresigned(body)).substring(0, 500);
      message = `HTTP ${status}: ${snippet}${snippet.length === 500 ? '...' : ''}`;
    }

    const zuoraErr: ZuoraErrorResponse = {
      statusCode: status,
      message,
      errors,
    };
    throw zuoraErr;
  }
  // Transport failure (no HTTP response: ECONNREFUSED, ETIMEDOUT, DNS, …). A raw AxiosError
  // carries `config.headers.Authorization` (the bearer token) and `request._header`, so it must
  // never escape this module — any caller that dumps it (e.g. `--debug`) would print the token.
  // Rethrow a fresh Error with only the safe fields: message, code and method + path.
  if ((err as { isAxiosError?: unknown } | null)?.isAxiosError === true) {
    log(`✖ ${method} ${path} (no response: ${axiosErr.code ?? 'unknown'})`);
    const safe = new Error(scrubSecrets(typeof axiosErr.message === 'string' && axiosErr.message ? axiosErr.message : 'request failed')) as Error & {
      code?: string; config?: { method: string; url: string };
    };
    if (typeof axiosErr.code === 'string') safe.code = axiosErr.code;
    safe.config = { method, url: path.replace(/[?#].*$/, '') };
    throw safe;
  }
  throw err;
}

export const apiGet = <T>(path: string) => request<T>('GET', path);
export const apiPost = <T>(path: string, body: unknown) => request<T>('POST', path, body);
export const apiPut = <T>(path: string, body: unknown) => request<T>('PUT', path, body);
export const apiPatch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body);
export const apiDelete = <T>(path: string) => request<T>('DELETE', path);

// Zuora's /v1/action/query does NOT honor a ZOQL LIMIT clause — a broad query can
// paginate through an entire table (observed: `LIMIT 3` returned 8610 rows). This cap
// bounds how many rows apiQuery will collect via queryMore before giving up and
// returning what it has, so a single query can't hang or explode a pull. The value is
// intentionally high relative to normal per-account/per-product child collections
// (contacts, invoices, rate plans, etc.) so real-world queries are never affected.
export const APIQUERY_MAX_ROWS = 5000;

// Current effective cap. Defaults to the constant above; overridable per-invocation via
// `--max-rows <n>` (or set to Infinity by `--no-caps`/`--unbounded`). See bin/zdf.ts and
// src/helpers/command-runner.ts for how the CLI flags reach this setter.
let apiQueryMaxRows: number = APIQUERY_MAX_ROWS;

export function setMaxRows(n: number): void {
  apiQueryMaxRows = n;
}

type QueryResponse<T> = { records: T[]; size: number; done: boolean; queryLocator?: string };

export async function apiQuery<T>(zoql: string): Promise<T[]> {
  const all: T[] = [];
  let res = await request<QueryResponse<T>>('POST', '/v1/action/query', { queryString: zoql });
  if (res.records) all.push(...res.records);
  while (!res.done && res.queryLocator) {
    if (all.length >= apiQueryMaxRows) {
      output.warn(
        `apiQuery: hit the ${apiQueryMaxRows}-row cap before pagination finished; returning ${all.length} rows collected so far. Query: ${zoql}`
      );
      break;
    }
    res = await request<QueryResponse<T>>('POST', '/v1/action/queryMore', { queryLocator: res.queryLocator });
    if (res.records) all.push(...res.records);
  }
  return all;
}
