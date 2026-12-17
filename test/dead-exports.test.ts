import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

interface DeadExport {
  fileName: string;
  line: number;
  name: string;
}

const loadScript = createRequire(__filename);
const { findDeadExports } = loadScript('../../scripts/dead-exports.cjs') as {
  findDeadExports: (
    sources: Array<{ fileName: string; text: string }>,
    options?: { allowDiskFallback?: boolean },
  ) => DeadExport[];
};

function source(name: string, text: string): { fileName: string; text: string } {
  return { fileName: `/repo/src/${name}`, text };
}

function analyze(sources: Array<{ fileName: string; text: string }>): DeadExport[] {
  return findDeadExports(sources, { allowDiskFallback: false });
}

describe('findDeadExports', () => {
  it('does not count a bare import specifier as a use', () => {
    const dead = analyze([
      source('a.ts', 'export const value = 1;\n'),
      source('b.ts', "import { value } from './a';\n"),
    ]);

    assert.deepEqual(dead, [{ fileName: '/repo/src/a.ts', line: 1, name: 'value' }]);
  });

  it('counts a real reference from another module as a use', () => {
    const dead = analyze([
      source('a.ts', 'export const value = 1;\n'),
      source('b.ts', "import { value } from './a';\nexport const out = value;\n"),
      source('c.ts', "import { out } from './b';\nexport const result = out;\n"),
      source('d.ts', "import { result } from './c';\nexport function run() { return result; }\n"),
      source('e.ts', "import { run } from './d';\nrun();\n"),
    ]);

    assert.deepEqual(dead, []);
  });

  it('reports dead exports declared in an export list', () => {
    const dead = analyze([
      source('a.ts', 'const hidden = 1;\nexport { hidden };\n'),
    ]);

    assert.deepEqual(dead, [{ fileName: '/repo/src/a.ts', line: 1, name: 'hidden' }]);
  });

  it('counts references within the declaring module', () => {
    const dead = analyze([
      source(
        'a.ts',
        'export function helper() { return 1; }\nexport function caller() { return helper(); }\n',
      ),
    ]);

    assert.deepEqual(dead, [{ fileName: '/repo/src/a.ts', line: 2, name: 'caller' }]);
  });

  it('reports re-exported symbols at their declaration once', () => {
    const dead = analyze([
      source('a.ts', 'export const value = 1;\n'),
      source('b.ts', "export { value } from './a';\n"),
    ]);

    assert.deepEqual(dead, [{ fileName: '/repo/src/a.ts', line: 1, name: 'value' }]);
  });

  it('counts imports through a re-export as uses', () => {
    const dead = analyze([
      source('a.ts', 'export const value = 1;\n'),
      source('b.ts', "export { value } from './a';\n"),
      source('c.ts', "import { value } from './b';\nexport const doubled = value + value;\n"),
    ]);

    assert.deepEqual(
      dead.map((entry) => entry.name),
      ['doubled'],
    );
  });

  it('reports 1-based line numbers for each dead declaration', () => {
    const dead = analyze([
      source('a.ts', 'export const one = 1;\n\nexport const two = 2;\n'),
    ]);

    assert.deepEqual(dead, [
      { fileName: '/repo/src/a.ts', line: 1, name: 'one' },
      { fileName: '/repo/src/a.ts', line: 3, name: 'two' },
    ]);
  });
});
