import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildFileDiff } from '../src/diff';
import { selectFilesWithReasons } from '../src/select';
import { FileDiff } from '../src/types';

function diff(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  const base = buildFileDiff({
    filename: path,
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '@@ -1,2 +1,2 @@\n a\n+b',
  });

  return { ...base, ...overrides };
}

function selectFiles(diffs: FileDiff[], excludePaths: string[], maxFiles: number): FileDiff[] {
  return selectFilesWithReasons(diffs, excludePaths, maxFiles).selected;
}

describe('selectFiles', () => {
  it('keeps a normal file', () => {
    const selected = selectFiles([diff('src/app.ts')], [], 50);
    assert.equal(selected.length, 1);
  });

  it('skips deleted files', () => {
    const selected = selectFiles([diff('src/gone.ts', { status: 'removed' })], [], 50);
    assert.equal(selected.length, 0);
  });

  it('skips excluded paths', () => {
    const selected = selectFiles(
      [diff('src/app.ts'), diff('yarn.lock'), diff('dist/bundle.js')],
      ['**/*.lock', 'dist/**'],
      50,
    );

    assert.deepEqual(selected.map((file) => file.path), ['src/app.ts']);
  });

  it('skips files whose patch GitHub did not return', () => {
    const selected = selectFiles([diff('big.bin', { truncated: true })], [], 50);
    assert.equal(selected.length, 0);
  });

  it('skips files with no reviewable lines', () => {
    const selected = selectFiles([diff('empty.ts', { commentableLines: [] })], [], 50);
    assert.equal(selected.length, 0);
  });

  it('caps the number of files', () => {
    const files = Array.from({ length: 10 }, (_, index) => diff(`file-${index}.ts`));
    const selected = selectFiles(files, [], 3);

    assert.equal(selected.length, 3);
    assert.equal(selected[0]?.path, 'file-0.ts');
  });

  it('keeps the largest changes when over the cap', () => {
    const files = [
      diff('tiny.ts', { additions: 1, deletions: 0 }),
      diff('large-add.ts', { additions: 80, deletions: 0 }),
      diff('large-del.ts', { additions: 0, deletions: 90 }),
      diff('mid.ts', { additions: 30, deletions: 20 }),
    ];
    const warnings: string[] = [];

    const result = selectFilesWithReasons(files, [], 2, () => {}, (message) => warnings.push(message));

    assert.deepEqual(result.selected.map((file) => file.path), ['large-del.ts', 'large-add.ts']);
    assert.deepEqual(result.skipped, [
      { path: 'mid.ts', reason: 'over max_files' },
      { path: 'tiny.ts', reason: 'over max_files' },
    ]);
    assert.deepEqual(warnings, [
      'Reviewing the 2 largest of 4 changed files (input "max_files").',
    ]);
  });

  it('breaks size ties by path when over the cap', () => {
    const files = [
      diff('b.ts', { additions: 5, deletions: 5 }),
      diff('c.ts', { additions: 10, deletions: 0 }),
      diff('a.ts', { additions: 0, deletions: 10 }),
    ];

    const result = selectFilesWithReasons(files, [], 2);

    assert.deepEqual(result.selected.map((file) => file.path), ['a.ts', 'b.ts']);
    assert.deepEqual(result.skipped, [{ path: 'c.ts', reason: 'over max_files' }]);
  });

  it('keeps the largest changes through selectFiles when over the cap', () => {
    const files = [
      diff('tiny.ts', { additions: 1 }),
      diff('big.ts', { additions: 100 }),
      diff('mid.ts', { additions: 50 }),
    ];

    assert.deepEqual(selectFiles(files, [], 2).map((file) => file.path), ['big.ts', 'mid.ts']);
  });

  it('reports each skipped file with its reason', () => {
    const files = [
      diff('src/gone.ts', { status: 'removed' }),
      diff('yarn.lock'),
      diff('big.bin', { truncated: true }),
      diff('empty.ts', { commentableLines: [] }),
      diff('src/app.ts'),
    ];

    const result = selectFilesWithReasons(files, ['**/*.lock'], 50);

    assert.deepEqual(result.selected.map((file) => file.path), ['src/app.ts']);
    assert.deepEqual(result.skipped, [
      { path: 'src/gone.ts', reason: 'deleted file' },
      { path: 'yarn.lock', reason: 'excluded by pattern' },
      { path: 'big.bin', reason: 'missing patch' },
      { path: 'empty.ts', reason: 'zero reviewable lines' },
    ]);
  });

  it('reports files beyond max_files as skipped', () => {
    const files = Array.from({ length: 4 }, (_, index) => diff(`file-${index}.ts`));

    const result = selectFilesWithReasons(files, [], 2);

    assert.deepEqual(result.selected.map((file) => file.path), ['file-0.ts', 'file-1.ts']);
    assert.deepEqual(result.skipped, [
      { path: 'file-2.ts', reason: 'over max_files' },
      { path: 'file-3.ts', reason: 'over max_files' },
    ]);
  });

  it('keeps everything when under the cap', () => {
    const files = Array.from({ length: 3 }, (_, index) => diff(`file-${index}.ts`));
    assert.equal(selectFiles(files, [], 3).length, 3);
  });

  it('preserves input order when under the cap', () => {
    const files = [
      diff('small.ts', { additions: 1 }),
      diff('big.ts', { additions: 100 }),
      diff('mid.ts', { additions: 50 }),
    ];

    const selected = selectFiles(files, [], 10);

    assert.deepEqual(selected.map((file) => file.path), ['small.ts', 'big.ts', 'mid.ts']);
  });

  it('preserves input order at exactly the cap', () => {
    const files = [diff('small.ts', { additions: 1 }), diff('big.ts', { additions: 100 })];

    const selected = selectFiles(files, [], 2);

    assert.deepEqual(selected.map((file) => file.path), ['small.ts', 'big.ts']);
  });
});
