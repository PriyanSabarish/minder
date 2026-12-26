/**
 * Fast Expo-ready boundary check for frontend/src/core/ using the TypeScript AST.
 * Fails with exit code 1 if any DOM/browser global, DOM type, adapter import,
 * react-dom import, or CSS/style import appears inside frontend/src/core/.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const coreDir = path.resolve(__dirname, '../src/core');

const FORBIDDEN_IDENTIFIERS = new Set([
  'window',
  'Window',
  'document',
  'Document',
  'navigator',
  'Navigator',
  'localStorage',
  'sessionStorage',
  'Storage',
  'MediaRecorder',
  'MediaSource',
  'MediaStream',
  'SourceBuffer',
  'Audio',
  'HTMLAudioElement',
  'HTMLElement',
  'Element',
  'Node',
  'AudioContext',
  'webkitAudioContext',
  'speechSynthesis',
  'SpeechSynthesisUtterance',
  'DOMException',
]);

const FORBIDDEN_IMPORT_RE = /\.(?:css|scss|sass|less)$|^react-dom(?:\/|$)|(?:^|\/)adapters(?:\/|$)/i;

function collectFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function formatLine(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${line + 1}:${character + 1}`;
}

const files = collectFiles(coreDir).sort();
if (files.length === 0) {
  console.error(`FAIL: No files found in ${coreDir}`);
  process.exit(1);
}

const violations = [];

for (const filePath of files) {
  const rel = path.relative(path.resolve(__dirname, '..'), filePath).replace(/\\/g, '/');
  if (!filePath.endsWith('.ts') || filePath.endsWith('.tsx')) {
    violations.push(`${rel}: Only pure .ts files are allowed in src/core/ (no .tsx/.css).`);
    continue;
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, raw, ts.ScriptTarget.ES2022, true);

  function visit(node) {
    // 1. Check import/export module specifiers
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (FORBIDDEN_IMPORT_RE.test(spec)) {
        violations.push(`${rel}:${formatLine(sourceFile, node)}: Forbidden import '${spec}'`);
      }
    }

    // 2. Check dynamic import('...')
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      if (FORBIDDEN_IMPORT_RE.test(spec)) {
        violations.push(`${rel}:${formatLine(sourceFile, node)}: Forbidden dynamic import '${spec}'`);
      }
    }

    // 3. Check URL.createObjectURL / URL.revokeObjectURL
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      (node.name.text === 'createObjectURL' || node.name.text === 'revokeObjectURL')
    ) {
      violations.push(
        `${rel}:${formatLine(sourceFile, node)}: Forbidden browser API 'URL.${node.name.text}'`,
      );
    }

    // 4. Check forbidden DOM/browser identifiers (skip property names like obj.window)
    if (ts.isIdentifier(node) && FORBIDDEN_IDENTIFIERS.has(node.text)) {
      const parent = node.parent;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isMethodSignature(parent) && parent.name === node);

      if (!isPropertyName) {
        violations.push(
          `${rel}:${formatLine(sourceFile, node)}: Forbidden DOM/browser identifier '${node.text}'`,
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

if (violations.length > 0) {
  console.error('FAIL: Expo-ready boundary violations found in frontend/src/core/:');
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `PASS: Verified ${files.length} pure TypeScript files in frontend/src/core/ (zero DOM, browser, adapter, or CSS imports).`,
);
for (const f of files) {
  console.log(`  - ${path.relative(path.resolve(__dirname, '..'), f).replace(/\\/g, '/')}`);
}
