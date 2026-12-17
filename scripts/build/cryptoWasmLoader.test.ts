// Copied from the IXO Portal (__tests__/unit/build/cryptoWasmLoader.test.ts) with the import paths adjusted.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { checkStripped, stripWasm, wasmSections } = require("./wasm-strip.js");
const { WASM_URL_NEEDLE, rewriteCryptoWasmUrl } = require("./crypto-wasm-loader.js");

const sdkDir = path.dirname(realpathSync(require.resolve("matrix-js-sdk/package.json")));
const cryptoPkg = path.resolve(path.dirname(createRequire(path.join(sdkDir, "package.json")).resolve("@matrix-org/matrix-sdk-crypto-wasm")));
const indexMjs = path.join(cryptoPkg, "index.mjs");
const packageWasm = path.join(cryptoPkg, "pkg", "matrix_sdk_crypto_wasm_bg.wasm");

const cacheDir = mkdtempSync(path.join(tmpdir(), "crypto-wasm-loader-"));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

const customNames = (bytes: Uint8Array) => wasmSections(bytes).flatMap((s: { id: number; name?: string }) => (s.id === 0 ? [s.name] : []));

describe("crypto wasm stripping", () => {
  const original = new Uint8Array(readFileSync(packageWasm));

  it("drops only debug custom sections and keeps code, imports and exports", () => {
    const { bytes, dropped } = stripWasm(original);
    expect(dropped.map((d: { name: string }) => d.name)).toContain("name");
    expect(customNames(bytes).filter((n: string) => n === "name" || n === "producers" || n.startsWith(".debug_"))).toEqual([]);
    expect(bytes.length).toBeLessThan(original.length * 0.7);
    expect(() => checkStripped(original, bytes)).not.toThrow();
  });

  it("refuses a module that is not WebAssembly", () => {
    expect(() => stripWasm(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).toThrow(/bad magic/);
  });

  it("runs real Olm work from the stripped module", async () => {
    const bindings = await import(/* @vite-ignore */ pathToFileURL(path.join(cryptoPkg, "pkg", "matrix_sdk_crypto_wasm_bg.js")).href);
    const { instance } = await WebAssembly.instantiate(stripWasm(original).bytes, { "./matrix_sdk_crypto_wasm_bg.js": bindings });
    bindings.__wbg_set_wasm(instance.exports);
    (instance.exports.__wbindgen_start as () => void)();
    const machine = await bindings.OlmMachine.initialize(new bindings.UserId("@alice:example.org"), new bindings.DeviceId("DEVICE"));
    const keys = machine.identityKeys;
    expect(keys.ed25519.toBase64()).toMatch(/^[A-Za-z0-9+/]{43}$/);
    expect(keys.curve25519.toBase64()).toMatch(/^[A-Za-z0-9+/]{43}$/);
    machine.close();
  });
});

describe("crypto wasm loader", () => {
  it("points the package's wasm URL at the stripped copy", () => {
    const source = readFileSync(indexMjs, "utf8");
    expect(source).toContain(WASM_URL_NEEDLE);
    const { code, strippedWasm } = rewriteCryptoWasmUrl(source, indexMjs, cacheDir);
    expect(code).not.toContain(WASM_URL_NEEDLE);
    const url = code.match(/new URL\("([^"]+)", import\.meta\.url\)/)?.[1];
    expect(url).toBeDefined();
    expect(path.resolve(path.dirname(indexMjs), url!)).toBe(strippedWasm);
    expect(strippedWasm.startsWith(cacheDir)).toBe(true);
    expect(() => checkStripped(new Uint8Array(readFileSync(packageWasm)), new Uint8Array(readFileSync(strippedWasm)))).not.toThrow();
  });

  it("rebuilds a damaged cached copy", () => {
    const source = readFileSync(indexMjs, "utf8");
    const first = rewriteCryptoWasmUrl(source, indexMjs, cacheDir).strippedWasm;
    require("node:fs").writeFileSync(first, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const second = rewriteCryptoWasmUrl(source, indexMjs, cacheDir).strippedWasm;
    expect(second).toBe(first);
    expect(() => checkStripped(new Uint8Array(readFileSync(packageWasm)), new Uint8Array(readFileSync(second)))).not.toThrow();
  });

  it("fails loudly when the package changes its wasm URL", () => {
    expect(() => rewriteCryptoWasmUrl('const u = new URL("./other.wasm", import.meta.url);', indexMjs, cacheDir)).toThrow(/pattern not found/);
  });

  it("requires an absolute cache directory", () => {
    expect(() => rewriteCryptoWasmUrl(readFileSync(indexMjs, "utf8"), indexMjs, "relative/dir")).toThrow(/absolute/);
  });
});

// Review finding 3: the package memoises the first `loadModuleAsync` promise, also a rejected one,
// so one dropped connection during the wasm download made every later Retry fail at once.
describe("crypto wasm loader: a failed download can be retried", () => {
  it("clears the memo when loading fails, so the next initAsync downloads again", async () => {
    const { code } = rewriteCryptoWasmUrl(readFileSync(indexMjs, "utf8"), indexMjs, cacheDir);
    // The package's own initAsync, run with a stub loadModuleAsync: first download fails, then works.
    const start = code.indexOf("let modPromise = null;");
    const end = code.indexOf("// Re-export everything");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = code
      .slice(start, end)
      .replace(/async function loadModuleAsync\(url\) \{[\s\S]*?\n\}\n/, "")
      .replace("export async function initAsync(url = defaultURL)", "async function initAsync(url = 'x')");
    let calls = 0;
    const loadModuleAsync = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("Failed to fetch");
    };
    const initAsync = new Function("loadModuleAsync", `${body}\nreturn initAsync;`)(loadModuleAsync);
    await expect(initAsync()).rejects.toThrow("Failed to fetch");
    await expect(initAsync()).resolves.toBeUndefined();
    await expect(initAsync()).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it("fails loudly when the package changes its memo line", () => {
    const source = `${WASM_URL_NEEDLE}\nexport async function initAsync(url) { await load(url); }`;
    expect(() => rewriteCryptoWasmUrl(source, indexMjs, cacheDir)).toThrow(/memo pattern not found/);
  });
});
