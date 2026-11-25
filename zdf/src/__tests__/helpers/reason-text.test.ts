import { describe, it, expect } from 'vitest';
import { reasonText } from '../../helpers/reason-text.js';

describe('reasonText', () => {
  it('returns an Error message', () => {
    expect(reasonText(new Error('boom'))).toBe('boom');
  });
  it('formats a Zuora error object with extra errors', () => {
    expect(
      reasonText({ statusCode: 400, message: 'Bad request', errors: [{ code: 'E1', message: 'bad field' }, { code: 'E2', message: 'worse' }] })
    ).toBe('HTTP 400: Bad request; E1: bad field; E2: worse');
  });
  it('formats a Zuora error object without errors', () => {
    expect(reasonText({ statusCode: 404, message: 'Not found' })).toBe('HTTP 404: Not found');
  });
  it('returns a string as-is', () => {
    expect(reasonText('plain')).toBe('plain');
  });
  it('JSON-stringifies other values, never [object Object]', () => {
    expect(reasonText({ a: 1 })).toBe('{"a":1}');
    expect(reasonText(undefined)).toBe('undefined');
  });
  it('handles circular objects without [object Object]', () => {
    const o: Record<string, unknown> = {}; o.self = o;
    expect(reasonText(o)).toBe('<unserializable error object>');
  });
  it('handles null and numbers', () => {
    expect(reasonText(null)).toBe('null');
    expect(reasonText(42)).toBe('42');
  });
  it('appends Error.cause text', () => {
    expect(reasonText(new Error('outer', { cause: new Error('inner') }))).toBe('outer (cause: inner)');
    expect(reasonText(new Error('outer', { cause: { statusCode: 500, message: 'srv' } }))).toBe('outer (cause: HTTP 500: srv)');
  });
  it('survives self-cause, mutual cause loops and deep chains', () => {
    const self = new Error('self'); (self as any).cause = self;
    expect(() => reasonText(self)).not.toThrow();
    const a = new Error('a'); const b = new Error('b'); (a as any).cause = b; (b as any).cause = a;
    expect(reasonText(a)).toContain('a (cause: b');
    let deep: Error = new Error('e0');
    for (let i = 1; i < 50; i++) deep = new Error('e' + i, { cause: deep });
    const out = reasonText(deep);
    expect(out).toContain('…');
    expect(out.length).toBeLessThan(200);
  });
  it('never returns [object Object] for toJSON-undefined or throwing toString/toJSON', () => {
    expect(reasonText({ toJSON() { return undefined; } })).toBe('<unserializable error object>');
    expect(reasonText({ toJSON() { throw new Error('x'); }, toString() { throw new Error('y'); } })).toBe('<unserializable error object>');
  });
  it('stringifies nested object message/code in errors[]', () => {
    const out = reasonText({ statusCode: 400, message: 'Bad', errors: [{ code: { c: 1 }, message: { m: 'deep' } }] });
    expect(out).toBe('HTTP 400: Bad; {"c":1}: {"m":"deep"}');
    expect(out).not.toContain('[object Object]');
  });
});
