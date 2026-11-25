import { describe, it, expect } from 'vitest';
import { redactPresigned } from '../../helpers/redact.js';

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
