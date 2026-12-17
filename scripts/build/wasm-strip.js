// Strips debug-only custom sections from a WebAssembly module (the Matrix
// crypto wasm, see crypto-wasm-loader.js). Copied unchanged from the IXO Portal
// (scripts/build/wasm-strip.js). No dependency: the binary format
// is small enough to walk here. Same rules as the Yo wallet's
// build-wasm-strip.mjs, which has shipped them since 4 Dec 2026.
//
// Module: magic `\0asm`, version 1 (both 4 bytes), then sections. Section:
// a 1-byte id, its payload size (unsigned LEB128, u32), the payload. A
// custom section (id 0) starts its payload with a name (LEB128 length +
// UTF-8). WebAssembly core spec 5.5.2-5.5.3 and appendix 7.4 (name section);
// tool conventions for `producers`, `target_features`, `.debug_*`,
// `sourceMappingURL` and `external_debug_info`.
//
// Engines ignore every custom section for execution (spec 5.5.3: "they are
// ignored by the WebAssembly semantics"). Only these are dropped, all of
// them debug or provenance data that nothing reads at run time:
//   name                 function and local names (stack traces show
//                        `wasm-function[N]` without it)
//   producers            which compiler and tools made the module
//   .debug_*             DWARF
//   sourceMappingURL     a source map's address
//   external_debug_info  the address of separate DWARF
// Kept: `target_features` and any custom section not named above (unknown,
// so not shown to be unused). Every other section is copied byte for byte,
// header included, in order.

const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const VERSION = [0x01, 0x00, 0x00, 0x00];

/** Custom section names dropped as they are (see above). */
const DROPPED_CUSTOM_SECTIONS = ["name", "producers", "sourceMappingURL", "external_debug_info"];

/** Whether a custom section of this name is dropped. */
function isDroppedCustomSection(name) {
  return DROPPED_CUSTOM_SECTIONS.includes(name) || name.startsWith(".debug_");
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * An unsigned LEB128 u32 at `pos`, not past `end`. Throws when it runs past
 * `end`, takes more than 5 bytes, or does not fit in 32 bits.
 */
function readU32(bytes, pos, end, what) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (pos + i >= end) throw new Error(`wasm: ${what} runs past the end at byte ${pos + i}`);
    const b = bytes[pos + i];
    if (i === 4 && b & 0xf0) throw new Error(`wasm: ${what} at byte ${pos} does not fit in 32 bits`);
    value += (b & 0x7f) * 2 ** (7 * i);
    if (!(b & 0x80)) return { value, next: pos + i + 1 };
  }
  throw new Error(`wasm: ${what} at byte ${pos} is longer than 5 bytes`);
}

/**
 * Walks the module's sections. Each: `{ id, start, end, name? }` where
 * `start..end` is the whole section (id byte to end of payload) and `name`
 * is set for custom sections. Throws on a bad header, a size past the end of
 * the module, a custom section name past the end of its section or not
 * UTF-8, or bytes after the last section that do not form one.
 */
function wasmSections(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("wasm: expected a Uint8Array");
  if (bytes.length < 8) throw new Error("wasm: shorter than the 8-byte header");
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== MAGIC[i]) throw new Error("wasm: bad magic (not a WebAssembly module)");
    if (bytes[4 + i] !== VERSION[i]) throw new Error("wasm: unsupported version (expected 1)");
  }
  const sections = [];
  let pos = 8;
  while (pos < bytes.length) {
    const start = pos;
    const id = bytes[pos];
    const size = readU32(bytes, pos + 1, bytes.length, `section ${id} size`);
    const end = size.next + size.value;
    if (end > bytes.length) {
      throw new Error(`wasm: section ${id} at byte ${start} claims ${size.value} bytes, only ${bytes.length - size.next} left`);
    }
    const section = { id, start, end };
    if (id === 0) {
      const len = readU32(bytes, size.next, end, `custom section name length at byte ${start}`);
      if (len.next + len.value > end) throw new Error(`wasm: custom section name at byte ${start} runs past its section`);
      section.name = utf8.decode(bytes.subarray(len.next, len.next + len.value));
    }
    sections.push(section);
    pos = end;
  }
  return sections;
}

/**
 * The module without the dropped custom sections. Returns the new bytes
 * (a Uint8Array; the input is not changed), and the dropped and kept custom
 * sections (`{ name, size }`, size in bytes including the section header).
 */
function stripWasm(bytes) {
  const sections = wasmSections(bytes);
  const keep = [];
  const dropped = [];
  const keptCustom = [];
  for (const s of sections) {
    const entry = { name: s.name, size: s.end - s.start };
    if (s.id === 0 && isDroppedCustomSection(s.name)) {
      dropped.push(entry);
      continue;
    }
    if (s.id === 0) keptCustom.push(entry);
    keep.push(s);
  }
  const out = new Uint8Array(8 + keep.reduce((n, s) => n + s.end - s.start, 0));
  out.set(bytes.subarray(0, 8), 0);
  let at = 8;
  for (const s of keep) {
    out.set(bytes.subarray(s.start, s.end), at);
    at += s.end - s.start;
  }
  return { bytes: out, dropped, kept: keptCustom };
}

const shape = (mod) => JSON.stringify({ imports: WebAssembly.Module.imports(mod), exports: WebAssembly.Module.exports(mod) });

/**
 * Proves `stripped` is `original` minus dropped custom sections and nothing
 * else: it validates; its imports and exports (names, kinds, order) equal
 * the original's; its sections are exactly the original's kept sections,
 * byte for byte; no dropped custom section is left. Throws otherwise.
 */
function checkStripped(original, stripped) {
  if (!WebAssembly.validate(stripped)) throw new Error("wasm: the stripped module does not validate");
  const a = new WebAssembly.Module(original);
  const b = new WebAssembly.Module(stripped);
  if (shape(a) !== shape(b)) throw new Error("wasm: the stripped module imports or exports differ from the original");
  const want = wasmSections(original).filter((s) => !(s.id === 0 && isDroppedCustomSection(s.name)));
  const got = wasmSections(stripped);
  if (want.length !== got.length) throw new Error(`wasm: expected ${want.length} sections after stripping, got ${got.length}`);
  want.forEach((w, i) => {
    const g = got[i];
    const wb = Buffer.from(original.buffer, original.byteOffset + w.start, w.end - w.start);
    const gb = Buffer.from(stripped.buffer, stripped.byteOffset + g.start, g.end - g.start);
    if (w.id !== g.id || !wb.equals(gb)) {
      throw new Error(`wasm: section ${i} (id ${w.id}) changed while stripping`);
    }
  });
  for (const s of got) {
    if (s.id === 0 && isDroppedCustomSection(s.name)) throw new Error(`wasm: custom section "${s.name}" left after stripping`);
  }
}

module.exports = { DROPPED_CUSTOM_SECTIONS, isDroppedCustomSection, wasmSections, stripWasm, checkStripped };
