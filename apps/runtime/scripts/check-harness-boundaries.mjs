#!/usr/bin/env node
// Fails when a module reaches past the harness contract (program design §18, ADR 0007):
//
// - a file outside `src/harnesses/` imports a harness folder or `native-ref`;
// - a file outside `src/harnesses/` imports `roster`, or names `implementation` or `harnesses` in an import from the
//   harnesses module;
// - a file under `src/harnesses/observation/` imports a harness folder;
// - a file under `src/harnesses/<name>/terminal/` imports from `src/harnesses/<name>/sdk/`, or the reverse.
//
// A harness folder is any directory directly under `src/harnesses/` that contains a `harness.ts`, so a new harness is
// covered without editing this script.
//
// Only import and export specifiers are read, so a local variable that happens to share a name trips nothing. Tests
// are held to the same rules; a test outside `harnesses/` that needs fixtures or internals uses `harnesses/testing.ts`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/', import.meta.url));
const harnesses = join(source, 'harnesses');
const harnessFolders = readdirSync(harnesses, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(harnesses, entry.name, 'harness.ts')))
  .map((entry) => entry.name);

function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name)) yield path;
  }
}

// `import … from '…'`, `export … from '…'`, `import '…'` and `import('…')`, with the imported names when given.
const importPattern =
  /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?([^'"]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|[\s;])import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsOf(text) {
  const found = [];
  for (const match of text.matchAll(importPattern)) {
    const specifier = match[2] ?? match[3] ?? match[4];
    found.push({ specifier, clause: match[1] ?? '' });
  }
  return found;
}

/** The names a clause imports, as the exporting module spells them (`a as b` imports `a`). */
function importedNames(clause) {
  const braces = clause.match(/\{([^}]*)\}/);
  if (!braces) return [];
  return braces[1]
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        .trim(),
    )
    .filter(Boolean);
}

const inside = (path, directory) => path === directory || path.startsWith(directory + sep);
const withoutExtension = (path) => path.replace(/\.(js|ts|mjs|mts)$/, '');

const violations = [];
for (const file of sourceFiles(source)) {
  const inHarnesses = inside(file, harnesses);
  const inObservation = inside(file, join(harnesses, 'observation'));
  const parts = inHarnesses ? relative(harnesses, file).split(sep) : [];
  const [driverHarness, driverFolder] = parts;
  const ownDriver =
    parts.length >= 3 &&
    harnessFolders.includes(driverHarness) &&
    (driverFolder === 'terminal' || driverFolder === 'sdk')
      ? {
          name: driverHarness,
          from: driverFolder,
          forbidden: driverFolder === 'terminal' ? 'sdk' : 'terminal',
        }
      : null;
  if (inHarnesses && !inObservation && !ownDriver) continue;
  for (const { specifier, clause } of importsOf(readFileSync(file, 'utf8'))) {
    if (!specifier.startsWith('.')) continue;
    const target = withoutExtension(resolve(dirname(file), specifier));
    if (!inside(target, harnesses)) continue;
    const at = relative(source, file);
    if (ownDriver) {
      if (inside(target, join(harnesses, ownDriver.name, ownDriver.forbidden))) {
        violations.push(
          `${at}: ${ownDriver.name}: ${ownDriver.from}/ imports ${ownDriver.forbidden}/ (${specifier})`,
        );
      }
      continue;
    }
    const into = relative(harnesses, target);
    const folder = harnessFolders.find((name) => inside(target, join(harnesses, name)));
    if (folder !== undefined) {
      violations.push(`${at}: imports the ${folder} harness folder (${specifier})`);
      continue;
    }
    if (inHarnesses) continue;
    if (into === 'native-ref') {
      violations.push(`${at}: imports harnesses/native-ref (${specifier})`);
    } else if (into === 'roster') {
      violations.push(`${at}: imports harnesses/roster (${specifier})`);
    } else {
      for (const name of importedNames(clause)) {
        if (name === 'implementation' || name === 'harnesses')
          violations.push(`${at}: imports \`${name}\` from the harnesses module (${specifier})`);
      }
    }
  }
}

if (violations.length > 0) {
  process.stderr.write(
    `Harness boundary check failed (see apps/runtime/scripts/check-harness-boundaries.mjs for rules):\n${violations
      .map((line) => `  ${line}`)
      .join('\n')}\n`,
  );
  process.exit(1);
}
