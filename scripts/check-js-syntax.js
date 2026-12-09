'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// Every directory of hand-written JavaScript: the product, the composition
// roots in bin/, and the tooling in scripts/ (this file included). test/ is
// executed by the test runner, so a syntax error there cannot pass silently.
const ROOTS = ['src', 'bin', 'scripts'];
const EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

const files = ROOTS.flatMap((root) => walk(path.join(ROOT, root))).sort();
for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
console.log(`checked JavaScript syntax in ${files.length} files under ${ROOTS.join('/, ')}/`);
