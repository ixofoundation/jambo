// webpack loader for @matrix-org/matrix-sdk-crypto-wasm/index.mjs (browser build; copied from the
// IXO Portal, where it runs as a Turbopack loader). Points the package's
// `new URL("./pkg/matrix_sdk_crypto_wasm_bg.wasm", import.meta.url)` at a copy of that wasm
// without debug custom sections (wasm-strip.js): the 18.9.2-ixo.1 release still carries its
// 2.6 MB `name` section. webpack still emits it as a content-hashed /_next/static/media asset
// (immutable caching) and the package still loads it with WebAssembly.instantiateStreaming.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { checkStripped, stripWasm } = require("./wasm-strip");

const WASM_URL_NEEDLE = 'new URL("./pkg/matrix_sdk_crypto_wasm_bg.wasm", import.meta.url)';
const WASM_FILE = "matrix_sdk_crypto_wasm_bg.wasm";
// The package keeps the first load promise, also a rejected one: one dropped connection during
// the 1.5 MB download would make every later Retry / "Use here" fail at once until a reload.
// Forget a failed load, so the next initAsync downloads again.
const MEMO_NEEDLE = "if (!modPromise) modPromise = loadModuleAsync(url);";
const MEMO_REPLACEMENT =
  "if (!modPromise) modPromise = loadModuleAsync(url).catch((err) => { modPromise = null; throw err; });";

function writeAtomically(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
}

function strippedWasmFor(originalPath, cacheDir) {
  const original = new Uint8Array(fs.readFileSync(originalPath));
  const key = crypto.createHash("sha256").update(original).digest("hex").slice(0, 16);
  const target = path.join(cacheDir, key, WASM_FILE);
  if (fs.existsSync(target)) {
    const existing = new Uint8Array(fs.readFileSync(target));
    try {
      checkStripped(original, existing);
      return target;
    } catch {
      // A partial or foreign file: rebuild it below.
    }
  }
  const stripped = stripWasm(original);
  checkStripped(original, stripped.bytes);
  writeAtomically(target, stripped.bytes);
  return target;
}

function rewriteCryptoWasmUrl(source, resourcePath, cacheDir) {
  if (!cacheDir || !path.isAbsolute(cacheDir)) throw new Error("crypto-wasm-loader: the cacheDir option must be an absolute path");
  if (!source.includes(WASM_URL_NEEDLE)) {
    throw new Error(`crypto-wasm-loader: wasm URL pattern not found in ${resourcePath} (package changed?)`);
  }
  const originalWasm = path.join(path.dirname(resourcePath), "pkg", WASM_FILE);
  const strippedWasm = strippedWasmFor(originalWasm, cacheDir);
  let relative = path.relative(path.dirname(resourcePath), strippedWasm).split(path.sep).join("/");
  if (!relative.startsWith(".")) relative = `./${relative}`;
  if (!source.includes(MEMO_NEEDLE)) {
    throw new Error(`crypto-wasm-loader: initAsync memo pattern not found in ${resourcePath} (package changed?)`);
  }
  const code = source
    .replace(WASM_URL_NEEDLE, `new URL(${JSON.stringify(relative)}, import.meta.url)`)
    .replace(MEMO_NEEDLE, MEMO_REPLACEMENT);
  return { code, originalWasm, strippedWasm };
}

module.exports = function cryptoWasmLoader(source) {
  const options = typeof this.getOptions === "function" ? this.getOptions() : this.query || {};
  const { code, originalWasm } = rewriteCryptoWasmUrl(String(source), this.resourcePath, options.cacheDir);
  if (typeof this.addDependency === "function") this.addDependency(originalWasm);
  return code;
};

module.exports.rewriteCryptoWasmUrl = rewriteCryptoWasmUrl;
module.exports.WASM_URL_NEEDLE = WASM_URL_NEEDLE;
module.exports.MEMO_NEEDLE = MEMO_NEEDLE;
