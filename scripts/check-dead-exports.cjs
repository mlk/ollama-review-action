// CLI wrapper around scripts/dead-exports.cjs: walks src/ from disk, runs the
// in-memory analyzer, prints diagnostics and exits non-zero when it finds dead
// exports.
const fs = require('node:fs');
const path = require('node:path');
const { findDeadExports } = require('./dead-exports.cjs');

const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'src');

function collectTsFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      found.push(full);
    }
  }
  return found;
}

const sources = collectTsFiles(srcDir).map((fileName) => ({
  fileName,
  text: fs.readFileSync(fileName, 'utf8'),
}));
const dead = findDeadExports(sources, { allowDiskFallback: true });
if (dead.length > 0) {
  console.error('Found exported symbols with no reference in src/:');
  for (const entry of dead) {
    const relative = path.relative(root, entry.fileName);
    console.error(`  ${relative}:${entry.line} ${entry.name}`);
  }
  console.error('Remove the dead export or reference it from production code (tests do not count).');
  process.exit(1);
}
