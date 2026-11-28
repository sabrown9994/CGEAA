import { describe, it, expect } from 'vitest';
import { redactPresigned, scrubSecrets, describeErrorForDebug } from '../../helpers/redact.js';

describe('redactPresigned', () => {
  it('redacts the dataFile key', () => {
    const out = redactPresigned({ id: 'j', dataFile: 'https://s3/x?X-Amz-Signature=abc' });
    expect(out).toEqual({ id: 'j', dataFile: '<redacted>' });
  });
  it('redacts nested strings containing X-Amz- (case-insensitive) and arrays', () => {
    const out = redactPresigned({
      a: { b: ['ok', 'https://s3/x?x-amz-security-token=TOK'], c: 'fine' },
      n: 5,
      z: null,
    });
    expect(out).toEqual({ a: { b: ['ok', '<redacted>'], c: 'fine' }, n: 5, z: null });
    expect(JSON.stringify(out)).not.toMatch(/amz/i);
  });
  it('leaves an empty dataFile alone and does not mutate the input', () => {
    const input = { dataFile: '', k: 'https://s3?X-Amz-Credential=1' };
    const out = redactPresigned(input);
    expect(out).toEqual({ dataFile: '', k: '<redacted>' });
    expect(input.k).toContain('X-Amz-');
  });
});

describe('scrubSecrets (fix wave D2/D3)', () => {
  it('redacts bearer tokens, access_token / client_secret params and X-Amz-* params in free text', () => {
    const t = scrubSecrets('Authorization: Bearer abc.DEF-123_x= then access_token=tok1&client_secret=sh&X-Amz-Signature=dead&ok=1');
    expect(t).not.toMatch(/abc\.DEF|tok1|=sh|dead/);
    expect(t).toContain('Bearer <redacted>');
    expect(t).toContain('ok=1');
  });
  it('leaves ordinary text untouched', () => {
    expect(scrubSecrets('HTTP 500: {"message":"boom"}')).toBe('HTTP 500: {"message":"boom"}');
  });
});

describe('describeErrorForDebug (fix wave D2)', () => {
  const axiosLike = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
    isAxiosError: true,
    code: 'ECONNREFUSED',
    config: {
      method: 'get',
      url: '/v1/debit-memos/M1?token=Q',
      headers: { Authorization: 'Bearer SECRET-BEARER' },
      data: 'grant_type=client_credentials&client_id=cid&client_secret=SECRET-CS',
    },
    request: { _header: 'GET /v1 HTTP/1.1\r\nAuthorization: Bearer SECRET-BEARER\r\n' },
  });

  it('includes message, code and method + URL path, never headers / body / request / query string', () => {
    const d = describeErrorForDebug(axiosLike());
    expect(d).toContain('connect ECONNREFUSED');
    expect(d).toContain('code=ECONNREFUSED');
    expect(d).toContain('request=GET /v1/debit-memos/M1');
    expect(d).not.toMatch(/SECRET-BEARER|SECRET-CS|token=Q|_header/);
  });
  it('includes the HTTP status when there is a response, and stack frames', () => {
    const e = Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, headers: { 'set-cookie': 'S' } } });
    const d = describeErrorForDebug(e);
    expect(d).toContain('status=401');
    expect(d).toMatch(/\n\s+at /);
    expect(d).not.toContain('set-cookie');
  });
  it('scrubs a bearer token that appears inside the message itself; handles non-objects', () => {
    expect(describeErrorForDebug(new Error('bad header Bearer LEAKY'))).not.toContain('LEAKY');
    expect(describeErrorForDebug('plain')).toBe('plain');
    expect(describeErrorForDebug(undefined)).toBe('undefined');
  });
});
