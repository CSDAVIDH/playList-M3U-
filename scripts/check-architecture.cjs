const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = process.cwd();
const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const options = ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.tsx?$/.test(file)) files.push(file);
  }
}
walk(path.join(root, 'app'));
walk(path.join(root, 'src'));
const graph = new Map();
const clients = [];
const errors = [];
for (const file of files) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const imports = [];
  if (source.statements.some(statement => ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === 'use client')) clients.push(file);
  if (file.startsWith(path.join(root, 'src/backend/')) &&
      !source.statements.some(statement => ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === 'server-only')) {
    errors.push(`${path.relative(root, file)}: falta server-only`);
  }
  function visit(node) {
    let specifier;
    let typeOnly = false;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(item => item.isTypeOnly)));
      } else {
        typeOnly = node.isTypeOnly;
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteral(specifier)) {
      const resolved = ts.resolveModuleName(specifier.text, file, options, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved && resolved.startsWith(root + path.sep) && !resolved.includes('/node_modules/') && /\.tsx?$/.test(resolved)) {
        imports.push({ target: path.normalize(resolved), typeOnly });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  graph.set(file, imports);
  if (['frontend', 'modules', 'shared'].some(layer => file.startsWith(path.join(root, 'src', layer) + path.sep))) {
    for (const edge of imports) {
      if (edge.target.startsWith(path.join(root, 'src/backend/'))) errors.push(`${path.relative(root, file)} -> ${path.relative(root, edge.target)}: dependencia privada`);
    }
  }
}
for (const client of clients) {
  const visited = new Set();
  function check(file) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const edge of graph.get(file) || []) {
      if (edge.target.startsWith(path.join(root, 'src/backend/'))) errors.push(`${path.relative(root, client)} -> ${path.relative(root, edge.target)}: dependencia privada`);
      else if (!edge.typeOnly) check(edge.target);
    }
  }
  check(client);
}
const done = new Set();
const visiting = new Set();
function checkCycle(file, stack) {
  if (visiting.has(file)) {
    errors.push(`Ciclo: ${[...stack.slice(stack.indexOf(file)), file].map(item => path.relative(root, item)).join(' -> ')}`);
    return;
  }
  if (done.has(file)) return;
  visiting.add(file);
  for (const edge of graph.get(file) || []) if (!edge.typeOnly && graph.has(edge.target)) checkCycle(edge.target, [...stack, file]);
  visiting.delete(file);
  done.add(file);
}
for (const file of files) checkCycle(file, []);
if (errors.length) {
  console.error([...new Set(errors)].join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Arquitectura verificada: ${files.length} archivos, sin ciclos de ejecución ni dependencias cliente/backend.`);
}
