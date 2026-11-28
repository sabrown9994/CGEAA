import { describe, it, expect, afterEach } from 'vitest';
import { rmSync, existsSync } from 'fs';
import { join } from 'path';
import os from 'os';

const testOutputDir = join(os.tmpdir(), `zdf-fileio-test-${Date.now()}`);
process.env.ZDF_OUTPUT_DIR = testOutputDir;

import { readResourceFile, writeResourceFile, renameResourceFile, resolveFilePath, deleteResourceFile, readResourceFileByIdOrName, setOutputDirOverride, getOutputDir, resolveResourceFilePathByIdOrName, deleteResourceFileForActiveEnv, writeResourceFileAs } from '../../helpers/file-io.js';
import { OUTPUT_DIR } from '../../constants.js';

afterEach(() => {
  setOutputDirOverride(undefined);
  process.env.ZDF_OUTPUT_DIR = testOutputDir;
  if (existsSync(testOutputDir)) rmSync(testOutputDir, { recursive: true });
});

describe('natural-key file naming round-trip (account, keyed by accountNumber)', () => {
  const record = { basicInfo: { id: 'internal-id-1', accountNumber: 'ACG00099' }, name: 'Acme' };

  it('writes an account under its accountNumber, not the internal id', () => {
    const path = writeResourceFile('account', 'internal-id-1', record);
    expect(path).toMatch(/accounts\/ACG00099\.json$/);
    expect(existsSync(join(testOutputDir, 'accounts', 'ACG00099.json'))).toBe(true);
    expect(existsSync(join(testOutputDir, 'accounts', 'internal-id-1.json'))).toBe(false);
  });

  it('reads back by the natural key (direct) AND by the internal id (stored-id fallback)', () => {
    writeResourceFile('account', 'internal-id-1', record);
    expect(readResourceFile('account', 'ACG00099')).toMatchObject({ name: 'Acme' });      // direct
    expect(readResourceFile('account', 'internal-id-1')).toMatchObject({ name: 'Acme' });  // fallback by stored id
  });

  it('deletes the natural-key-named file when cleaning up by internal id (no orphan)', () => {
    writeResourceFile('account', 'internal-id-1', record);
    deleteResourceFile('account', 'internal-id-1');
    expect(existsSync(join(testOutputDir, 'accounts', 'ACG00099.json'))).toBe(false);
  });

  it('error message hints at natural-key naming when a natural-keyed file is missing', () => {
    expect(() => readResourceFile('account', 'nope')).toThrow(/named by their natural key/);
  });
});

describe('readResourceFileByIdOrName (natural-key resource, e.g. invoice)', () => {
  const invoiceRecord = { id: 'inv-internal-1', invoiceNumber: 'INV-1', _zdf: { intQA: { id: 'intqa-inv-9', key: 'INV-1-INTQA' } } };

  it('resolves by the natural key (direct filename match)', () => {
    writeResourceFile('invoice', 'inv-internal-1', invoiceRecord);
    expect(readResourceFileByIdOrName('invoice', 'INV-1')).toMatchObject({ invoiceNumber: 'INV-1' });
  });

  it('resolves by the INTERNAL id via the stored-id scan fallback, even though the file is named by natural key', () => {
    writeResourceFile('invoice', 'inv-internal-1', invoiceRecord);
    // The file on disk is invoices/INV-1.json (natural-key-named) — 'inv-internal-1' matches no
    // filename directly, only the record's stored `id` field inside that file.
    expect(existsSync(join(testOutputDir, 'invoices', 'INV-1.json'))).toBe(true);
    expect(existsSync(join(testOutputDir, 'invoices', 'inv-internal-1.json'))).toBe(false);
    expect(readResourceFileByIdOrName('invoice', 'inv-internal-1')).toMatchObject({ invoiceNumber: 'INV-1' });
  });

  it('resolves by a SOURCE-tenant id stored in _zdf (cross-tenant FK lookup after a push re-fetch)', () => {
    // After a cross-tenant push the file is re-fetched from the target tenant, so its own `id`
    // becomes the target id — but a sibling FK still references the source id, which survives in
    // `_zdf[sourceEnv].id`. Lookup by that source id must still find the file.
    writeResourceFile('invoice', 'inv-internal-1', invoiceRecord);
    expect(readResourceFileByIdOrName('invoice', 'intqa-inv-9')).toMatchObject({ invoiceNumber: 'INV-1' });
  });

  it('returns undefined (never throws) when neither the name, stored id, nor any _zdf id matches', () => {
    writeResourceFile('invoice', 'inv-internal-1', invoiceRecord);
    expect(readResourceFileByIdOrName('invoice', 'nope-not-here')).toBeUndefined();
  });

  it('returns undefined (never throws) when the resource directory does not exist at all', () => {
    expect(readResourceFileByIdOrName('invoice', 'anything')).toBeUndefined();
  });
});

describe('writeResourceFile / readResourceFile', () => {
  it('writes and reads back a JSON resource', () => {
    writeResourceFile('accounts', 'acc-1', { id: 'acc-1', name: 'Test' });
    const result = readResourceFile('accounts', 'acc-1');
    expect(result).toEqual({ id: 'acc-1', name: 'Test' });
  });

  it('reads a .sql file when ext is sql', () => {
    writeResourceFile('data-queries', 'q1', 'SELECT * FROM Account', 'sql');
    const result = readResourceFile('data-queries', 'q1', 'sql');
    expect(result).toBe('SELECT * FROM Account');
  });

  it('throws when file does not exist', () => {
    expect(() => readResourceFile('accounts', 'missing')).toThrow('No file found');
  });
});

describe('renameResourceFile', () => {
  it('renames a file from old name to new id', () => {
    writeResourceFile('accounts', 'my-new-account', { name: 'Test' });
    renameResourceFile('accounts', 'my-new-account', 'zuora-id-123');
    expect(existsSync(join(testOutputDir, 'accounts', 'zuora-id-123.json'))).toBe(true);
    expect(existsSync(join(testOutputDir, 'accounts', 'my-new-account.json'))).toBe(false);
  });
});

describe('resolveFilePath', () => {
  it('resolves correct path using RESOURCE_SUBFOLDERS mapping via resourceType key', () => {
    // 'account' maps to 'accounts' subfolder via RESOURCE_SUBFOLDERS
    const p = resolveFilePath('account', 'acc-123');
    expect(p).toBe(join(testOutputDir, 'accounts', 'acc-123.json'));
  });

  it('resolves correct path for sql extension', () => {
    const p = resolveFilePath('data-query', 'my-query', 'sql');
    expect(p).toBe(join(testOutputDir, 'data-queries', 'my-query.sql'));
  });
});

describe('setOutputDirOverride / getOutputDir precedence (AC-6 --output-dir)', () => {
  it('override wins over ZDF_OUTPUT_DIR, which wins over the default', () => {
    expect(getOutputDir()).toBe(testOutputDir); // env
    setOutputDirOverride('/tmp/zdf-override-x');
    expect(getOutputDir()).toBe('/tmp/zdf-override-x'); // override beats env
    setOutputDirOverride(undefined);
    expect(getOutputDir()).toBe(testOutputDir); // cleared -> env again
    delete process.env.ZDF_OUTPUT_DIR;
    expect(getOutputDir()).toBe(OUTPUT_DIR); // default
  });

  it('every reader/writer follows the override (write, read, resolveFilePath)', () => {
    const alt = join(os.tmpdir(), `zdf-fileio-override-${Date.now()}`);
    try {
      setOutputDirOverride(alt);
      const p = writeResourceFile('invoice', 'i-1', { id: 'i-1', invoiceNumber: 'INV-9' });
      expect(p).toBe(join(alt, 'invoices', 'INV-9.json'));
      expect(existsSync(join(testOutputDir, 'invoices', 'INV-9.json'))).toBe(false);
      expect(readResourceFile('invoice', 'i-1')).toMatchObject({ invoiceNumber: 'INV-9' });
      expect(resolveFilePath('invoice', 'INV-9')).toBe(join(alt, 'invoices', 'INV-9.json'));
    } finally {
      rmSync(alt, { recursive: true, force: true });
    }
  });
});

describe('resolveResourceFilePathByIdOrName', () => {
  const memo = { id: 'dm-internal-1', number: 'DM-1', _zdf: { Production: { id: 'dm-internal-1', key: 'DM-1' } } };

  it('returns the direct natural-key path when it exists', () => {
    writeResourceFile('debit-memo', 'dm-internal-1', memo);
    expect(resolveResourceFilePathByIdOrName('debit-memo', 'DM-1')).toBe(join(testOutputDir, 'debit-memos', 'DM-1.json'));
  });

  it('falls back to the stored-id scan (own id or any _zdf id)', () => {
    writeResourceFile('debit-memo', 'dm-internal-1', memo);
    expect(resolveResourceFilePathByIdOrName('debit-memo', 'dm-internal-1')).toBe(join(testOutputDir, 'debit-memos', 'DM-1.json'));
  });

  it('returns undefined (never throws) for no match or a value that is not a safe filename segment', () => {
    writeResourceFile('debit-memo', 'dm-internal-1', memo);
    expect(resolveResourceFilePathByIdOrName('debit-memo', 'DM-404')).toBeUndefined();
    expect(resolveResourceFilePathByIdOrName('debit-memo', '../etc/passwd')).toBeUndefined();
    expect(resolveResourceFilePathByIdOrName('debit-memo', '')).toBeUndefined();
  });
});

describe('deleteResourceFileForActiveEnv (404 cleanup scoped to the active env — fix wave D1)', () => {
  it('deletes an ordinary single-env file (no _zdf) found by stored id', () => {
    const p = writeResourceFile('account', 'internal-id-1', { basicInfo: { id: 'internal-id-1', accountNumber: 'A1' } });
    expect(deleteResourceFileForActiveEnv('account', 'internal-id-1', 'intQA')).toEqual({ deleted: p, kept: [] });
    expect(existsSync(p)).toBe(false);
  });

  it('deletes a file whose _zdf links only the active env to this id', () => {
    const p = writeResourceFile('debit-memo', 'dm-int-1', { id: 'dm-int-1', number: 'DM-1', _zdf: { intQA: { id: 'dm-int-1', key: 'DM-1' } } });
    expect(deleteResourceFileForActiveEnv('debit-memo', 'dm-int-1', 'intQA').deleted).toBe(p);
    expect(existsSync(p)).toBe(false);
  });

  it('deletes a post-push file (own id = active id, active + source links)', () => {
    const p = writeResourceFile('debit-memo', 'tgt-1', { id: 'tgt-1', number: 'DM-1', _zdf: { Production: { id: 'src-1', key: 'DM-1' }, intQA: { id: 'tgt-1', key: 'DM-1' } } });
    expect(deleteResourceFileForActiveEnv('debit-memo', 'tgt-1', 'intQA').deleted).toBe(p);
  });

  it('KEEPS a file matched only via another env\'s _zdf id (and reports what it is linked to)', () => {
    const p = writeResourceFile('debit-memo', 'prod-dm-1', { id: 'prod-dm-1', number: 'DM-1', _zdf: { Production: { id: 'prod-dm-1', key: 'DM-1' }, StagingUAT: { id: 'stg-replica', key: 'DM-9' } } });
    expect(deleteResourceFileForActiveEnv('debit-memo', 'stg-replica', 'StagingUAT')).toEqual({ deleted: null, kept: [{ path: p, linkedTo: ['Production'] }] });
    expect(existsSync(p)).toBe(true);
  });

  it('KEEPS another env\'s snapshot whose own id is the requested id (pulled a Production id while another env is active)', () => {
    const p = writeResourceFile('credit-memo', 'prod-cm-1', { id: 'prod-cm-1', number: 'CM-1', _zdf: { Production: { id: 'prod-cm-1', key: 'CM-1' } } });
    expect(deleteResourceFileForActiveEnv('credit-memo', 'prod-cm-1', 'StagingUAT').kept).toEqual([{ path: p, linkedTo: ['Production'] }]);
    expect(existsSync(p)).toBe(true);
  });

  it('keeps the foreign snapshot but still deletes the active env\'s own file for the same id', () => {
    const foreign = writeResourceFile('debit-memo', 'prod-dm-1', { id: 'prod-dm-1', number: 'A-DM-1', _zdf: { Production: { id: 'prod-dm-1', key: 'A-DM-1' }, StagingUAT: { id: 'stg-1', key: 'B-DM-9' } } });
    const own = writeResourceFile('debit-memo', 'stg-1', { id: 'stg-1', number: 'B-DM-9', _zdf: { StagingUAT: { id: 'stg-1', key: 'B-DM-9' } } });
    const r = deleteResourceFileForActiveEnv('debit-memo', 'stg-1', 'StagingUAT');
    expect(r.deleted).toBe(own);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
  });

  it('applies to an exact <id>.json too (id-keyed resource), and is a no-op when nothing matches', () => {
    const p = writeResourceFile('product', 'prod-x', { id: 'prod-x', _zdf: { Production: { id: 'prod-x', key: null } } });
    expect(deleteResourceFileForActiveEnv('product', 'prod-x', 'intQA').deleted).toBeNull();
    expect(existsSync(p)).toBe(true);
    expect(deleteResourceFileForActiveEnv('product', 'nope', 'intQA')).toEqual({ deleted: null, kept: [] });
  });
});

describe('deleteResourceFileForActiveEnv by NATURAL KEY (final-review fix wave 2a)', () => {
  const HEX = '8a3681c984ae21d60184bf7c78b1326f';

  it('a 404 by memo NUMBER deletes the active env\'s own CM-1.json (_zdf[active] links it)', () => {
    const p = writeResourceFile('credit-memo', HEX, { id: HEX, number: 'CM-1', _zdf: { intQA: { id: HEX, key: 'CM-1' } } });
    expect(deleteResourceFileForActiveEnv('credit-memo', 'CM-1', 'intQA')).toEqual({ deleted: p, kept: [] });
    expect(existsSync(p)).toBe(false);
  });

  it('a 404 by memo NUMBER deletes an ordinary single-env (no _zdf) file too', () => {
    const p = writeResourceFile('credit-memo', HEX, { id: HEX, number: 'CM-2' });
    expect(deleteResourceFileForActiveEnv('credit-memo', 'CM-2', 'intQA').deleted).toBe(p);
  });

  it('KEEPS a foreign snapshot with the same number even when it is --map-to-linked to an active replica of that number', () => {
    const p = writeResourceFile('debit-memo', 'prod-1', { id: 'prod-1', number: 'X-1', _zdf: { Production: { id: 'prod-1', key: 'X-1' }, StagingUAT: { id: 'stg-9', key: 'X-1' } } });
    expect(deleteResourceFileForActiveEnv('debit-memo', 'X-1', 'StagingUAT')).toEqual({ deleted: null, kept: [{ path: p, linkedTo: ['Production'] }] });
    expect(existsSync(p)).toBe(true);
  });

  it('KEEPS a file named by the requested key whose content does not identify it (no links → empty linkedTo)', () => {
    const p = writeResourceFileAs('credit-memo', 'CM-9', { id: 'other-id', number: 'CM-OTHER' });
    expect(deleteResourceFileForActiveEnv('credit-memo', 'CM-9', 'intQA')).toEqual({ deleted: null, kept: [{ path: p, linkedTo: [] }] });
  });
});
