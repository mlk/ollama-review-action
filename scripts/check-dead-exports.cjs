// Fails when an exported symbol under src/ is not referenced by production
// code under src/ (references within its own module count). References from
// tests do not count: an export that only exists for its own test is dead
// API surface. Import/export specifier names are not usages; only real
// references in code count.
//
// Known limitations: default exports and destructured export bindings
// (for example `export const { a } = ...`) are not tracked.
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
const tsPath = (filePath) => filePath.replace(/\\/g, '/').toLowerCase();
const fileSet = new Set(files.map(tsPath));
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
  if (sourceFile.isDeclarationFile || !fileSet.has(tsPath(sourceFile.fileName))) {
    continue;
  }

  const declarationNameNode = (symbol) => {
    for (const declaration of symbol.declarations ?? []) {
      if (
        (ts.isFunctionDeclaration(declaration) ||
          ts.isClassDeclaration(declaration) ||
          ts.isInterfaceDeclaration(declaration) ||
          ts.isTypeAliasDeclaration(declaration) ||
          ts.isEnumDeclaration(declaration)) &&
        declaration.name
      ) {
        return declaration.name;
      }
      if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
        return declaration.name;
      }
    }
    return undefined;
  };

  const visit = (node) => {
    let nameNodes = [];
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      const isDefault =
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
      if (hasExportModifier(node) && node.name && !isDefault) {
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
      exportedDeclarations.push({
        symbol,
        name: nameNode.text,
        skipNodes: new Set([nameNode]),
      });
    }

    if (
      ts.isExportDeclaration(node) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const specifier of node.exportClause.elements) {
        const localSymbol = checker.getExportSpecifierLocalTargetSymbol(specifier);
        if (!localSymbol) {
          continue;
        }
        const declarationNode = declarationNameNode(localSymbol) ?? specifier.name;
        exportedDeclarations.push({
          symbol: localSymbol,
          name: specifier.name.text,
          skipNodes: new Set([declarationNode, specifier.name]),
        });
      }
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
  if (sourceFile.isDeclarationFile || !fileSet.has(tsPath(sourceFile.fileName))) {
    continue;
  }
  const visit = (node) => {
    const isSpecifierName =
      ts.isIdentifier(node) &&
      node.parent !== undefined &&
      (ts.isImportSpecifier(node.parent) ||
        ts.isExportSpecifier(node.parent) ||
        ts.isImportClause(node.parent) ||
        ts.isNamespaceImport(node.parent));
    if (ts.isIdentifier(node) && !isSpecifierName) {
      const isShorthandName =
        node.parent !== undefined &&
        ts.isShorthandPropertyAssignment(node.parent) &&
        node.parent.name === node;
      const symbol = isShorthandName
        ? checker.getShorthandAssignmentValueSymbol(node.parent) ?? checker.getSymbolAtLocation(node)
        : checker.getSymbolAtLocation(node);
      if (symbol) {
        const canonical = canonicalSymbol(symbol);
        for (const entry of exportedBySymbol.get(canonical) ?? []) {
          if (!entry.skipNodes.has(node)) {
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
  const seen = new Set();
  for (const entry of dead) {
    const declarationNode = [...entry.skipNodes][0];
    const declarationFile = declarationNode.getSourceFile();
    const position = declarationNode.getStart();
    const key = `${declarationFile.fileName}:${position}:${entry.name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const { line } = declarationFile.getLineAndCharacterOfPosition(position);
    const relative = path.relative(root, declarationFile.fileName);
    console.error(`  ${relative}:${line + 1} ${entry.name}`);
  }
  console.error('Remove the dead export or reference it from production code (tests do not count).');
  process.exit(1);
}
