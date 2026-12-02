import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { fileMemory } from './memory.ts';

test('file memory keeps a value for the next run and forgets it when cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'status-memory-'));
  try {
    assert.equal(fileMemory(dir).read('check-console'), undefined);
    fileMemory(dir).write('check-console', 'slow');
    assert.equal(fileMemory(dir).read('check-console'), 'slow');
    fileMemory(dir).write('check-console', undefined);
    assert.equal(fileMemory(dir).read('check-console'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file memory in a folder that does not exist yet creates it on write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'status-memory-'));
  try {
    const nested = join(dir, 'not-yet');
    assert.equal(fileMemory(nested).read('check-console'), undefined);
    fileMemory(nested).write('check-console', 'slow');
    assert.equal(fileMemory(nested).read('check-console'), 'slow');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
