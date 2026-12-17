#!/usr/bin/env node
// Bundle sizes of the last `next build` (see docs/performance.md).
//
//   yarn size [out.json]
//
// For every route: the JS and CSS loaded on first visit (the route's files plus /_app's),
// raw / gzip (level 9) / brotli (quality 11) in kB, then the shared /_app files, totals for all
// emitted JS, CSS and wasm, and the largest files. Reads .next/build-manifest.json; no
// dependencies. Compare builds made with the same env.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const nextDir = path.join(process.cwd(), '.next');
const outFile = process.argv[2];
const manifestFile = path.join(nextDir, 'build-manifest.json');
if (!fs.existsSync(manifestFile)) {
  console.error('No .next/build-manifest.json: run `yarn build` first.');
  process.exit(1);
}

const cache = new Map();
function size(file) {
  if (!cache.has(file)) {
    const bytes = fs.readFileSync(file);
    cache.set(file, {
      raw: bytes.length,
      gz: zlib.gzipSync(bytes, { level: 9 }).length,
      br: zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
    });
  }
  return cache.get(file);
}
const ZERO = { raw: 0, gz: 0, br: 0 };
const add = (a, b) => ({ raw: a.raw + b.raw, gz: a.gz + b.gz, br: a.br + b.br });
const sum = (files) => files.map(size).reduce(add, ZERO);
const kB = (n) => (n / 1000).toFixed(1);
const fmt = (s) => `${kB(s.raw)} / ${kB(s.gz)} / ${kB(s.br)}`;

const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const shared = manifest.pages['/_app'] || [];
const routes = {};
for (const route of Object.keys(manifest.pages)) {
  const files = [...new Set([...shared, ...manifest.pages[route]])].map((f) => path.join(nextDir, f));
  routes[route] = {
    js: sum(files.filter((f) => f.endsWith('.js'))),
    css: sum(files.filter((f) => f.endsWith('.css'))),
  };
}

const walk = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const all = walk(path.join(nextDir, 'static'));
const total = {
  js: sum(all.filter((f) => f.endsWith('.js'))),
  css: sum(all.filter((f) => f.endsWith('.css'))),
  wasm: sum(all.filter((f) => f.endsWith('.wasm'))),
};
const largest = all
  .map((f) => ({ file: path.relative(nextDir, f), ...size(f) }))
  .sort((a, b) => b.raw - a.raw)
  .slice(0, 25);

console.log('| route | first-load JS raw / gz / br kB | CSS raw / gz / br kB |');
console.log('|---|---|---|');
for (const route of Object.keys(routes).sort())
  console.log(`| ${route} | ${fmt(routes[route].js)} | ${fmt(routes[route].css)} |`);
console.log('\nshared (/_app):');
for (const f of shared) console.log(`  ${f}  ${fmt(size(path.join(nextDir, f)))}`);
console.log(`\ntotal JS ${fmt(total.js)}   CSS ${fmt(total.css)}   wasm ${fmt(total.wasm)}`);
console.log('\nlargest files:');
for (const f of largest) console.log(`  ${f.file}  ${fmt(f)}`);

if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify({ routes, shared, total, largest }, null, 1));
  console.log(`\nwritten: ${outFile}`);
}
