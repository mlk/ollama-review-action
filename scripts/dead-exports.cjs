// Pure analyzer behind scripts/check-dead-exports.cjs. Returns diagnostics
// for exported symbols under src/ that are not referenced by production code
// under src/ (references within their own module count). References from tests
// do not count: an export that only exists for its own test is dead API
// surface. Import/export specifier names are not usages; only real references
// in code count.
//
// Known limitations: default exports and destructured export bindings
// (for example `export const { a } = ...`) are not tracked.
const path = require('node:path');
const ts = require('typescript');

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/').toLowerCase();
}

function hasExportModifier(node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function declarationNameNode(symbol) {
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
}

/**
 * Finds exports in `sources` that are never referenced by production code in
 * another (or the same) source file.
 *
 * @param {Array<{ fileName: string; text: string }>} sources
 * @param {{ allowDiskFallback?: boolean }} [options] when
 *   `allowDiskFallback` is true, unresolved paths may be read from disk (used
 *   by the CLI for package imports); it defaults to false so the analyzer is
 *   hermetic.
 * @returns {Array<{ fileName: string; line: number; name: string }>} diagnostics
 *   with 1-based line numbers, deduplicated by declaration.
 */
function findDeadExports(sources, { allowDiskFallback = false } = {}) {
  const sourcesByPath = new Map();
  for (const source of sources) {
    sourcesByPath.set(normalizePath(source.fileName), source);
  }

  const directories = new Set();
  for (const source of sources) {
    let directory = path.posix.dirname(normalizePath(source.fileName));
    while (directory !== '.' && !directories.has(directory)) {
      directories.add(directory);
      const parent = path.posix.dirname(directory);
      if (parent === directory) {
        break;
      }
      directory = parent;
    }
  }

  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    // Shared with the CLI run on purpose: the analysis only resolves symbols
    // declared in src/, so it does not need lib.d.ts or @types.
    noLib: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const defaultGetSourceFile = host.getSourceFile.bind(host);
  const defaultFileExists = host.fileExists.bind(host);
  const defaultReadFile = host.readFile.bind(host);
  const defaultDirectoryExists = host.directoryExists?.bind(host);
  const disk = allowDiskFallback
    ? {
        getSourceFile: defaultGetSourceFile,
        fileExists: defaultFileExists,
        readFile: defaultReadFile,
        directoryExists: (directory) =>
          defaultDirectoryExists ? defaultDirectoryExists(directory) : false,
      }
    : {
        getSourceFile: () => undefined,
        fileExists: () => false,
        readFile: () => undefined,
        directoryExists: () => false,
      };

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const source = sourcesByPath.get(normalizePath(fileName));
    if (source) {
      return ts.createSourceFile(fileName, source.text, languageVersion, true);
    }
    return disk.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };
  host.fileExists = (fileName) =>
    sourcesByPath.has(normalizePath(fileName)) || disk.fileExists(fileName);
  host.readFile = (fileName) =>
    sourcesByPath.get(normalizePath(fileName))?.text ?? disk.readFile(fileName);
  host.directoryExists = (directory) =>
    directories.has(normalizePath(directory)) || disk.directoryExists(directory);
  host.realpath = (filePath) => filePath;

  const program = ts.createProgram(
    sources.map((source) => source.fileName),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const projectSourceFiles = program
    .getSourceFiles()
    .filter(
      (sourceFile) =>
        !sourceFile.isDeclarationFile && sourcesByPath.has(normalizePath(sourceFile.fileName)),
    );

  const exportedDeclarations = [];
  for (const sourceFile of projectSourceFiles) {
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
          node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) ??
          false;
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

  const canonicalSymbol = (symbol) =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  const exportedBySymbol = new Map();
  for (const entry of exportedDeclarations) {
    const canonical = canonicalSymbol(entry.symbol);
    const list = exportedBySymbol.get(canonical) ?? [];
    list.push(entry);
    exportedBySymbol.set(canonical, list);
  }

  const used = new Set();
  for (const sourceFile of projectSourceFiles) {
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
          ? checker.getShorthandAssignmentValueSymbol(node.parent) ??
            checker.getSymbolAtLocation(node)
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
  const diagnostics = [];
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
    diagnostics.push({
      fileName: declarationFile.fileName,
      line: line + 1,
      name: entry.name,
    });
  }
  return diagnostics;
}

module.exports = { findDeadExports };
