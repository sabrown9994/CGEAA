import { reasonText } from './reason-text.js';

/**
 * Whether a thrown write failure is a DEFINITE refusal: an HTTP 4xx other than 408 (client.ts
 * throws `{ statusCode, message, errors }`). Zuora rejected the request, so nothing was written.
 * Anything else (a transport error with no response, a timeout incl. HTTP 408, which a proxy can
 * send after the backend committed, or an HTTP 5xx / gateway 504) leaves the outcome unknown.
 */
export function isDefiniteRefusal(e: unknown): boolean {
  const status = (e as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

/**
 * Runs a NON-IDEMPOTENT write (memo post / apply / unapply, standalone memo create, bill-run
 * create) — method-agnostic: pass the call as a thunk. A definite refusal (see
 * `isDefiniteRefusal`) is rethrown untouched, and a 200 `success:false` is returned for the caller's
 * `assertSuccess`. Any other failure means Zuora may have committed the write, so it is rethrown as
 * an Error carrying the original reason plus `hint` (what to check before re-running; a blind
 * re-run could double-apply, create a duplicate memo, or bill twice).
 */
export async function runNonIdempotent<T>(call: () => Promise<T>, hint: string): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (isDefiniteRefusal(e)) throw e;
    throw new Error(`${reasonText(e)}\n${hint}`);
  }
}
