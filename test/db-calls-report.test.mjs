import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countLegacyCalls } from '../scripts/db-calls-report.mjs';

test('conta chamadas legadas por arquivo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbcalls-'));
  try {
    writeFileSync(join(dir, 'a.mjs'), 'db.prepare("x");\ndb.prepare("y");\ndb.exec("z");\n');
    writeFileSync(join(dir, 'b.mjs'), 'const y = 1;\n');
    mkdirSync(join(dir, 'data'));
    writeFileSync(join(dir, 'data', 'c.mjs'), 'db.prepare("x");');
    assert.deepEqual(countLegacyCalls(dir), { 'a.mjs': 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
