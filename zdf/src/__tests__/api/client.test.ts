import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockRequest = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({
  default: { create: () => ({ request: mockRequest }) },
}));

vi.mock('../../auth/config.js', () => ({
  getActiveEnv: () => ({
    name: 'sandbox',
    type: 'US API Sandbox (Cloud 2)',
    baseUrl: 'https://rest.apisandbox.zuora.com',
    isProduction: false,
    clientId: 'cid',
    clientSecret: 'csec',
    token: 'tok',
    tokenExpiresAt: Date.now() + 60_000,
  }),
}));

const mockEnsureToken = vi.hoisted(() => vi.fn(async () => 'tok'));
vi.mock('../../auth/token.js', () => ({ ensureToken: mockEnsureToken }));

const mockWarn = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/output.js', () => ({ output: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: mockWarn } }));

import { setDebug, apiGet, apiPost, apiPut, apiPatch, apiDelete, apiQuery, APIQUERY_MAX_ROWS, setMaxRows, extractZuoraErrors, setZuoraVersion, getZuoraVersion, zuoraVersionAtLeast } from '../../api/client.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockEnsureToken.mockImplementation(async () => 'tok');
});
afterEach(() => { setMaxRows(APIQUERY_MAX_ROWS); setZuoraVersion(undefined); delete process.env.ZDF_ZUORA_VERSION; });

describe('apiGet', () => {
  it('calls GET with correct path and auth header', async () => {
    mockRequest.mockResolvedValue({ data: { id: '123' } });
    const result = await apiGet('/v1/accounts/123');
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET',
      url: '/v1/accounts/123',
      headers: expect.objectContaining({ Authorization: 'Bearer tok' }),
    }));
    expect(result).toEqual({ id: '123' });
  });
});

describe('apiPost', () => {
  it('calls POST with body', async () => {
    mockRequest.mockResolvedValue({ data: { id: 'new' } });
    await apiPost('/v1/accounts', { name: 'Test' });
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      data: { name: 'Test' },
    }));
  });
});

describe('apiPatch', () => {
  it('calls PATCH with body', async () => {
    mockRequest.mockResolvedValue({ data: { id: 'x' } });
    await apiPatch('/v1/accounts/123', { name: 'Updated' });
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'PATCH',
      data: { name: 'Updated' },
    }));
  });
});

describe('apiDelete', () => {
  it('calls DELETE', async () => {
    mockRequest.mockResolvedValue({ data: { success: true } });
    await apiDelete('/v1/accounts/123');
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE' }));
  });
});

describe('apiQuery', () => {
  it('paginates normally and stops on done:true without warning', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: { records: [{ Id: '1' }], size: 1, done: false, queryLocator: 'loc-1' } })
      .mockResolvedValueOnce({ data: { records: [{ Id: '2' }], size: 1, done: true } });
    const result = await apiQuery('SELECT Id FROM Contact');
    expect(result).toEqual([{ Id: '1' }, { Id: '2' }]);
    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('stops pagination at APIQUERY_MAX_ROWS and warns instead of following queryMore forever', async () => {
    const pageSize = 1000;
    // Every page returns pageSize records, never signals done, always offers another
    // queryLocator — simulating Zuora ignoring LIMIT and paginating a huge table.
    mockRequest.mockImplementation(async () => ({
      data: {
        records: Array.from({ length: pageSize }, (_, i) => ({ Id: `row-${i}` })),
        size: pageSize,
        done: false,
        queryLocator: 'loc-more',
      },
    }));

    const result = await apiQuery('SELECT Id FROM Invoice LIMIT 3');

    expect(result.length).toBe(APIQUERY_MAX_ROWS);
    // 1 initial query + enough queryMore calls to reach the cap exactly, then stop
    // without issuing a further request.
    expect(mockRequest).toHaveBeenCalledTimes(APIQUERY_MAX_ROWS / pageSize);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toMatch(/cap/i);
  });

  it('setMaxRows overrides the cap so pagination stops at the overridden value, not the default', async () => {
    setMaxRows(10);
    const pageSize = 5;
    mockRequest.mockImplementation(async () => ({
      data: {
        records: Array.from({ length: pageSize }, (_, i) => ({ Id: `row-${i}` })),
        size: pageSize,
        done: false,
        queryLocator: 'loc-more',
      },
    }));

    const result = await apiQuery('SELECT Id FROM Invoice');

    expect(result.length).toBe(10);
    expect(result.length).toBeLessThan(APIQUERY_MAX_ROWS);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toMatch(/10-row cap/);
  });

  it('setMaxRows(Infinity) (the --no-caps behavior) keeps paginating well past the default cap', async () => {
    setMaxRows(Infinity);
    const pageSize = 1000;
    let calls = 0;
    mockRequest.mockImplementation(async () => {
      calls += 1;
      const done = calls >= 7; // 7 pages = 7000 rows, past the 5000-row default cap
      return {
        data: {
          records: Array.from({ length: pageSize }, (_, i) => ({ Id: `row-${i}` })),
          size: pageSize,
          done,
          queryLocator: done ? undefined : 'loc-more',
        },
      };
    });

    const result = await apiQuery('SELECT Id FROM Invoice');

    expect(result.length).toBe(7000);
    expect(result.length).toBeGreaterThan(APIQUERY_MAX_ROWS);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

function axiosErrorWithStatus(status: number, body: unknown = { message: `HTTP ${status}` }) {
  return { response: { status, data: body } };
}

describe('request() reactive 401 refresh-and-retry', () => {
  it('401-then-200: forces exactly one refresh, replays once, returns the 200 result', async () => {
    mockRequest
      .mockRejectedValueOnce(axiosErrorWithStatus(401))
      .mockResolvedValueOnce({ data: { id: '123' } });
    mockEnsureToken.mockImplementationOnce(async () => 'tok').mockImplementationOnce(async () => 'fresh-tok');

    const result = await apiGet('/v1/accounts/123');

    expect(result).toEqual({ id: '123' });
    expect(mockRequest).toHaveBeenCalledTimes(2);
    // First call (non-forced, from `request()`'s initial `ensureToken(env)`) + one forced call.
    expect(mockEnsureToken).toHaveBeenCalledTimes(2);
    expect(mockEnsureToken).toHaveBeenNthCalledWith(2, expect.anything(), true);
    // The replay must use the freshly-forced token, not the stale one.
    expect(mockRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer fresh-tok' }),
    }));
  });

  it('persistent 401: refreshes once, replays once, then throws — no infinite loop', async () => {
    mockRequest
      .mockRejectedValueOnce(axiosErrorWithStatus(401))
      .mockRejectedValueOnce(axiosErrorWithStatus(401));
    mockEnsureToken.mockImplementationOnce(async () => 'tok').mockImplementationOnce(async () => 'fresh-tok');

    await expect(apiGet('/v1/accounts/123')).rejects.toMatchObject({ statusCode: 401 });

    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(mockEnsureToken).toHaveBeenCalledTimes(2);
    expect(mockEnsureToken).toHaveBeenNthCalledWith(2, expect.anything(), true);
  });

  it('non-401 error (404): no forced refresh, no retry, throws immediately', async () => {
    mockRequest.mockRejectedValueOnce(axiosErrorWithStatus(404, { message: 'Not Found' }));

    await expect(apiGet('/v1/accounts/999')).rejects.toMatchObject({ statusCode: 404 });

    expect(mockRequest).toHaveBeenCalledTimes(1);
    // Only the initial, non-forced ensureToken call from request().
    expect(mockEnsureToken).toHaveBeenCalledTimes(1);
    expect(mockEnsureToken).toHaveBeenCalledWith(expect.anything());
  });

  it('non-401 error (500): no forced refresh, no retry, throws immediately', async () => {
    mockRequest.mockRejectedValueOnce(axiosErrorWithStatus(500, { message: 'Internal Server Error' }));

    await expect(apiGet('/v1/accounts/999')).rejects.toMatchObject({ statusCode: 500 });

    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockEnsureToken).toHaveBeenCalledTimes(1);
  });

  it('success path: no extra refresh, no retry', async () => {
    mockRequest.mockResolvedValueOnce({ data: { id: 'ok' } });

    const result = await apiGet('/v1/accounts/123');

    expect(result).toEqual({ id: 'ok' });
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(mockEnsureToken).toHaveBeenCalledTimes(1);
    expect(mockEnsureToken).toHaveBeenCalledWith(expect.anything());
  });
});

describe('extractZuoraErrors', () => {
  it('extracts v1 lowercase reasons', () => {
    expect(extractZuoraErrors({ reasons: [{ code: 1, message: 'a' }] })).toEqual([
      { code: '1', message: 'a' },
    ]);
  });

  it('extracts v1 lowercase errors', () => {
    expect(extractZuoraErrors({ errors: [{ code: 'x', message: 'b' }] })).toEqual(
      expect.arrayContaining([{ code: 'x', message: 'b' }])
    );
  });

  it('extracts legacy PascalCase Errors', () => {
    expect(extractZuoraErrors({ Success: false, Errors: [{ Code: 'E', Message: 'c' }] })).toEqual([
      { code: 'E', message: 'c' },
    ]);
  });

  it('extracts Settings API messages[] paired with top-level errorCode', () => {
    expect(
      extractZuoraErrors({ errorCode: 'NOT_FOUND', messages: ['no template with key=z'] })
    ).toEqual([{ code: 'NOT_FOUND', message: 'no template with key=z' }]);
  });

  it('extracts SOAP/ZOQL-style FaultCode/FaultMessage', () => {
    expect(extractZuoraErrors({ FaultCode: 'INVALID_TYPE', FaultMessage: 'bad zoql' })).toEqual([
      { code: 'INVALID_TYPE', message: 'bad zoql' },
    ]);
  });

  it('extracts lowercase faultcode/faultstring variant', () => {
    expect(extractZuoraErrors({ faultcode: 'INVALID_TYPE', faultstring: 'bad zoql' })).toEqual([
      { code: 'INVALID_TYPE', message: 'bad zoql' },
    ]);
  });

  it.each([null, {}, 'string'])('returns [] for %p', (body) => {
    expect(extractZuoraErrors(body)).toEqual([]);
  });

  it('extracts title field from Workflows API errors when message is absent', () => {
    expect(
      extractZuoraErrors({ errors: [{ title: "Workflow definition '2083376' is not found." }] })
    ).toEqual([{ code: '', message: "Workflow definition '2083376' is not found." }]);
  });

  it('prefers message over title when both are present', () => {
    expect(
      extractZuoraErrors({ errors: [{ message: 'Primary message', title: 'Fallback title' }] })
    ).toEqual([{ code: '', message: 'Primary message' }]);
  });

  it('extracts detail field as final fallback', () => {
    expect(
      extractZuoraErrors({ errors: [{ detail: 'Detailed error description' }] })
    ).toEqual([{ code: '', message: 'Detailed error description' }]);
  });

  it('title/detail fallback works for reasons[] arrays too', () => {
    expect(
      extractZuoraErrors({ reasons: [{ code: 404, title: 'Resource not found' }] })
    ).toEqual([{ code: '404', message: 'Resource not found' }]);
  });
});

describe('handleAxiosError message selection via request()', () => {
  it('Settings-API messages body: errors is non-empty and message is the detail, not "HTTP 400"', async () => {
    mockRequest.mockRejectedValueOnce(
      axiosErrorWithStatus(400, {
        errorCode: 'REMOTE_HTTP_CLIENT_ERROR',
        remoteHttpStatus: 404,
        messages: ['No invoice template with key=bogus-id'],
      })
    );

    await expect(apiGet('/settings/invoice-templates/bogus-id')).rejects.toMatchObject({
      statusCode: 400,
      message: 'No invoice template with key=bogus-id',
      errors: [{ code: 'REMOTE_HTTP_CLIENT_ERROR', message: 'No invoice template with key=bogus-id' }],
    });
  });

  it('falls back to "HTTP {status}" only when the body has no message and no extractable errors', async () => {
    mockRequest.mockRejectedValueOnce(axiosErrorWithStatus(500, {}));

    await expect(apiGet('/v1/accounts/999')).rejects.toMatchObject({
      statusCode: 500,
      message: 'HTTP 500',
      errors: [],
    });
  });

  it('Workflows API 404 with title field: error message contains the title, not empty', async () => {
    mockRequest.mockRejectedValueOnce(
      axiosErrorWithStatus(404, {
        errors: [{ title: "Workflow definition '2083376' is not found." }],
      })
    );

    await expect(apiGet('/workflows/2083376/export')).rejects.toMatchObject({
      statusCode: 404,
      message: "Workflow definition '2083376' is not found.",
      errors: [{ code: '', message: "Workflow definition '2083376' is not found." }],
    });
  });

  it('unknown body shape with no recognized error fields: message includes raw body snippet', async () => {
    mockRequest.mockRejectedValueOnce(
      axiosErrorWithStatus(500, { weird: 'boom', unexpected: 'shape' })
    );

    const rejection = await apiGet('/v1/accounts/999').catch((e) => e);

    expect(rejection.statusCode).toBe(500);
    expect(rejection.message).toMatch(/HTTP 500:/);
    expect(rejection.message).toMatch(/weird/);
    expect(rejection.message).toMatch(/boom/);
  });

  it('regression: existing-shape body with reasons still yields the expected message', async () => {
    mockRequest.mockRejectedValueOnce(
      axiosErrorWithStatus(400, { reasons: [{ code: 50000, message: 'bad request' }] })
    );

    await expect(apiGet('/v1/accounts/999')).rejects.toMatchObject({
      statusCode: 400,
      message: 'bad request',
      errors: [{ code: '50000', message: 'bad request' }],
    });
  });

  it('body snippet truncated at 500 chars when body is large', async () => {
    const largeBody = { data: 'x'.repeat(1000) };
    mockRequest.mockRejectedValueOnce(axiosErrorWithStatus(500, largeBody));

    const rejection = await apiGet('/v1/accounts/999').catch((e) => e);

    expect(rejection.statusCode).toBe(500);
    expect(rejection.message).toMatch(/HTTP 500:/);
    expect(rejection.message.length).toBeLessThan(600); // snippet + "HTTP 500: " + "..."
    expect(rejection.message).toMatch(/\.\.\.$/); // ends with ellipsis
  });
});

describe('zuora-version header', () => {
  it('sends no zuora-version header when unset (headers exactly Authorization+Content-Type)', async () => {
    mockRequest.mockResolvedValue({ data: {} });
    await apiGet('/v1/x');
    expect(mockRequest.mock.calls[0][0].headers).toEqual({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
    });
  });

  it('sends zuora-version from setZuoraVersion', async () => {
    mockRequest.mockResolvedValue({ data: {} });
    setZuoraVersion('330.0');
    await apiGet('/v1/x');
    expect(mockRequest.mock.calls[0][0].headers['zuora-version']).toBe('330.0');
  });

  it('falls back to ZDF_ZUORA_VERSION env', async () => {
    mockRequest.mockResolvedValue({ data: {} });
    process.env.ZDF_ZUORA_VERSION = '315.0';
    await apiGet('/v1/x');
    expect(mockRequest.mock.calls[0][0].headers['zuora-version']).toBe('315.0');
  });

  it('override beats env', async () => {
    process.env.ZDF_ZUORA_VERSION = '315.0';
    setZuoraVersion('330.0');
    expect(getZuoraVersion()).toBe('330.0');
  });

  it('empty env string is treated as unset', () => {
    process.env.ZDF_ZUORA_VERSION = '';
    expect(getZuoraVersion()).toBeUndefined();
  });

  it('zuoraVersionAtLeast(330) true for "330.0", false for "300.0" and unset', () => {
    expect(zuoraVersionAtLeast(330)).toBe(false);
    setZuoraVersion('330.0');
    expect(zuoraVersionAtLeast(330)).toBe(true);
    setZuoraVersion('300.0');
    expect(zuoraVersionAtLeast(330)).toBe(false);
  });
});

describe('debug logging redaction', () => {
  afterEach(() => setDebug(false));
  it('never prints presigned dataFile URLs in debug output', async () => {
    const signed = 'https://s3.example/r?X-Amz-Signature=SIG&X-Amz-Security-Token=TOK';
    mockRequest.mockResolvedValue({ status: 200, data: { data: { dataFile: signed, note: signed } } });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setDebug(true);
    const res = await apiGet<{ data: { dataFile: string } }>('/query/jobs/j1');
    expect(res.data.dataFile).toBe(signed); // caller still gets the real value
    const out = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(out).toContain('response body');
    expect(out).not.toMatch(/X-Amz-/i);
    spy.mockRestore();
  });
});

describe('error redaction (fix wave D2/D3)', () => {
  it('a transport error (no response) is rethrown as a fresh Error carrying no headers / request', async () => {
    mockRequest.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
      isAxiosError: true,
      code: 'ECONNREFUSED',
      config: { url: '/v1/accounts/1', headers: { Authorization: 'Bearer tok' } },
      request: { _header: 'Authorization: Bearer tok' },
    }));
    const e = (await apiGet('/v1/accounts/1?x=1').catch((x: unknown) => x)) as Error & { code?: string; config?: unknown; request?: unknown };
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe('connect ECONNREFUSED 127.0.0.1:443');
    expect(e.code).toBe('ECONNREFUSED');
    expect(e.config).toEqual({ method: 'GET', url: '/v1/accounts/1' });
    expect(e.request).toBeUndefined();
    expect(JSON.stringify(e.config)).not.toContain('tok');
  });

  it('a non-axios thrown value is rethrown unchanged', async () => {
    const boom = new Error('boom');
    mockRequest.mockRejectedValue(boom);
    await expect(apiGet('/v1/accounts/1')).rejects.toBe(boom);
  });

  it('the bare-HTTP-status body snippet is redacted (presigned values and bearer tokens), object and string bodies', async () => {
    const signed = 'https://s3.example/r?X-Amz-Signature=SIG&X-Amz-Security-Token=TOK';
    mockRequest.mockRejectedValueOnce({ response: { status: 502, data: { data: { dataFile: signed }, echo: 'Authorization: Bearer LEAKED' } } });
    const e1 = (await apiGet('/query/jobs/j1').catch((x: unknown) => x)) as { message: string };
    expect(e1.message).toMatch(/^HTTP 502: /);
    expect(e1.message).not.toMatch(/X-Amz-|SIG|TOK|LEAKED/);
    mockRequest.mockRejectedValueOnce({ response: { status: 503, data: `gateway echo ${signed} Bearer LEAKED` } });
    const e2 = (await apiGet('/query/jobs/j1').catch((x: unknown) => x)) as { message: string };
    expect(e2.message).toMatch(/^HTTP 503: /);
    expect(e2.message).not.toMatch(/X-Amz-|SIG|TOK|LEAKED/);
  });
});

describe('--debug logs and error messages are scrubbed (fix wave round 1, D2)', () => {
  const SECRET = 'abc123SECRET';
  let spy: { mock: { calls: unknown[][] }; mockRestore: () => void };
  beforeEach(() => { spy = vi.spyOn(console, 'error').mockImplementation(() => {}); setDebug(true); });
  afterEach(() => { setDebug(false); spy.mockRestore(); });
  const dbg = () => spy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');

  it.each([400, 502])('an HTTP %i body echoing Authorization: Bearer leaves no token in debug output or the thrown error', async (status) => {
    mockRequest.mockRejectedValueOnce({ response: { status, data: { echo: { headers: { Authorization: `Bearer ${SECRET}` } }, requestId: 'REQ-77', hint: 'useful detail' } } });
    const e = (await apiGet('/v1/accounts/1').catch((x: unknown) => x)) as { message: string };
    expect(dbg()).toContain('error body');
    expect(dbg()).not.toContain(SECRET);
    expect(e.message).not.toContain(SECRET);
    // a normal error body still logs usefully — its other fields stay visible
    expect(dbg()).toContain('REQ-77');
    expect(dbg()).toContain('useful detail');
    expect(dbg()).toContain('Bearer <redacted>');
  });

  it('a body message / errors[].message containing a Bearer token is scrubbed in the thrown error', async () => {
    mockRequest.mockRejectedValueOnce({ response: { status: 403, data: { message: `Invalid header Authorization: Bearer ${SECRET}` } } });
    const e1 = (await apiGet('/v1/accounts/1').catch((x: unknown) => x)) as { message: string };
    expect(e1.message).toBe('Invalid header Authorization: Bearer <redacted>');
    mockRequest.mockRejectedValueOnce({ response: { status: 400, data: { reasons: [{ code: 'E1', message: `bad Bearer ${SECRET}` }, { code: 'E2', message: 'plain' }] } } });
    const e2 = (await apiGet('/v1/accounts/1').catch((x: unknown) => x)) as { message: string; errors: Array<{ code: string; message: string }> };
    expect(e2.message).toBe('bad Bearer <redacted>');
    expect(e2.errors).toEqual([{ code: 'E1', message: 'bad Bearer <redacted>' }, { code: 'E2', message: 'plain' }]);
    expect(dbg()).not.toContain(SECRET);
  });

  it('a form-encoded request body with client_secret, and a response body with access_token, never reach debug output', async () => {
    mockRequest.mockResolvedValueOnce({ status: 200, data: { note: `access_token=${SECRET}&expires_in=3600`, ok: true } });
    await apiPost('/oauth/token', `grant_type=client_credentials&client_id=cid&client_secret=${SECRET}`);
    expect(dbg()).toContain('request body');
    expect(dbg()).toContain('client_id=cid');
    expect(dbg()).toContain('client_secret=<redacted>');
    expect(dbg()).not.toContain(SECRET);
  });
});
