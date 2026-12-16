// Fails when an exported symbol under src/ is not referenced by any other
// production code under src/. References from tests do not count: an export
// that only exists for its own test is dead API surface.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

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

function hasExportModifier(node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

const files = collectTsFiles(srcDir);
const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
});
const checker = program.getTypeChecker();

const exportedDeclarations = [];
for (const sourceFile of program.getSourceFiles()) {
  if (sourceFile.isDeclarationFile || !files.includes(sourceFile.fileName)) {
    continue;
  }

  const visit = (node) => {
    let nameNodes = [];
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      if (hasExportModifier(node) && node.name) {
        nameNodes = [node.name];
      }
    } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
      nameNodes = node.declarationList.declarations
        .map((declaration) => declaration.name)
        .filter((name) => ts.isIdentifier(name));
    }

    for (const nameNode of nameNodes) {
      const symbol = checker.getSymbolAtLocation(nameNode);
      if (!symbol) {
        continue;
      }
      exportedDeclarations.push({ symbol, name: nameNode.text, node: nameNode, sourceFile });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function canonicalSymbol(symbol) {
  if (symbol.flags & ts.SymbolFlags.Alias) {
    return checker.getAliasedSymbol(symbol);
  }
  return symbol;
}

const exportedBySymbol = new Map();
for (const entry of exportedDeclarations) {
  const canonical = canonicalSymbol(entry.symbol);
  const list = exportedBySymbol.get(canonical) ?? [];
  list.push(entry);
  exportedBySymbol.set(canonical, list);
}

const used = new Set();
for (const sourceFile of program.getSourceFiles()) {
  if (sourceFile.isDeclarationFile || !files.includes(sourceFile.fileName)) {
    continue;
  }
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol) {
        const canonical = canonicalSymbol(symbol);
        for (const entry of exportedBySymbol.get(canonical) ?? []) {
          if (node !== entry.node) {
            used.add(entry);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const dead = exportedDeclarations.filter((entry) => !used.has(entry));
if (dead.length > 0) {
  console.error('Found exported symbols with no reference in src/:');
  for (const entry of dead) {
    const { line } = entry.sourceFile.getLineAndCharacterOfPosition(entry.node.getStart());
    const relative = path.relative(root, entry.sourceFile.fileName);
    console.error(`  ${relative}:${line + 1} ${entry.name}`);
  }
  console.error('Remove the dead export or reference it from production code (tests do not count).');
  process.exit(1);
}
