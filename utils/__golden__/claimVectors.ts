/**
 * Inputs for the claim-signer golden test. The expected outputs in
 * `claimCredential.golden.json` were produced by the OLD Veramo signer
 * (`veramoReference.ts`) with `scripts`-free regeneration: run the golden test with
 * `REGENERATE_CLAIM_GOLDEN=1` ONLY against the Veramo reference (never the new signer).
 */
const longText = Array.from({ length: 400 }, (_, i) => `Line ${i}: the quick brown fox — ñ ü ø ß 漢字 🌍.`).join('\n');

export const MNEMONICS = [
  'test test test test test test test test test test test junk',
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
];

export const DIDS = [
  'did:ixo:ixo1qtsxgj6l8zhsc3w5qjm39fq4u6shqvmsfh9pyq',
  'did:ixo:ixo1xq3h8k7w0lkw3n6kz9q0d5h3u2vx3f4sn5e2s7',
];

export const NOWS = ['2026-01-02T03:04:05.678Z', '2026-12-16T00:00:00.000Z', '2027-06-30T23:59:59.999Z'];

export const VECTORS: Array<{ name: string; data: Record<string, any> }> = [
  { name: 'empty', data: {} },
  { name: 'text', data: { fullName: 'Thandiwe Nkosi', comment: 'Planted 12 trees near the school.' } },
  {
    name: 'nested-answers',
    data: { household: { members: 5, head: { name: 'Ann', age: 41 }, roof: { material: 'iron', ok: true } } },
  },
  {
    name: 'arrays',
    data: { crops: ['maize', 'beans', 'cassava'], scores: [1, 2, 3], mixed: [1, 'two', true, null, { a: 1 }, [2]] },
  },
  {
    name: 'numbers',
    data: { int: 42, neg: -7, zero: 0, float: 3.14159, tiny: 1e-7, big: 1e21, sum: 0.1 + 0.2, max: Number.MAX_SAFE_INTEGER },
  },
  { name: 'booleans-null', data: { yes: true, no: false, nothing: null } },
  { name: 'empty-values', data: { s: '', a: [], o: {}, nestedEmpty: { s: '', a: [] } } },
  {
    name: 'files',
    data: {
      photo: [
        {
          name: 'IMG_2041.jpg',
          type: 'image/jpeg',
          content: 'https://vfs.ixo.earth/files/bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
        },
      ],
      report: [
        { name: 'report.pdf', type: 'application/pdf', content: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi' },
        { name: 'notes (2).pdf', type: 'application/pdf', content: 'https://example.org/a b.pdf' },
      ],
    },
  },
  {
    name: 'unicode',
    data: {
      zulu: 'Ngiyabonga kakhulu',
      afrikaans: 'Baie dankie, ’n mooi dag — ê ë ï ô',
      emoji: '👩🏾‍🌾🌱✅',
      rtl: 'مرحبا بالعالم',
      cjk: '你好，世界',
      combining: 'é vs é',
      controls: 'tab\tnew\nline "quote" \\ slash',
      'clé-ünïcode': 'value',
    },
  },
  { name: 'long-text', data: { story: longText } },
  {
    name: 'dates',
    data: { date: '2026-12-16', datetime: '2026-12-16T14:30:00.000Z', time: '14:30', localDt: '2026-12-16T14:30' },
  },
  {
    name: 'colon-keys-are-signed',
    data: {
      'ixo:baseClaimCID': 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy',
      'schema:name': 'Signed value',
      'ex:num': 12.5,
      'ex:int': 7,
      'ex:bool': false,
      'ex:list': ['a', 'b'],
      'ex:nested': { 'ex:inner': 'x', plain: 'dropped' },
      'ex:unicode': '漢字 🌍 é',
      plain: 'not in context',
    },
  },
  {
    name: 'dynamic-panel',
    data: {
      people: [
        { name: 'Ann', age: 30, role: 'farmer' },
        { name: 'Bob', age: 25, role: 'teacher', notes: '' },
      ],
    },
  },
  {
    name: 'map-and-matrix',
    data: {
      location: { lat: -26.2041, lng: 28.0473, cells: ['8a2a1072b59ffff', '8a2a1072b597fff'] },
      matrix: { q1: 'agree', q2: 'neutral' },
      signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    },
  },
  { name: 'valid-nested-id', data: { thing: { id: 'https://example.org/thing/1', label: 'ok' } } },
  { name: 'type-override', data: { type: ['Other'] } },
  { name: 'subject-id-override-uri', data: { id: 'did:ixo:ixo1someoneelse' } },
  { name: 'key-order', data: { z: 1, a: 2, m: { z: 1, a: 2 }, '10': 'ten', '2': 'two' } },
];

/** Inputs that must FAIL with the same error message in old and new code. */
export const ERROR_VECTORS: Array<{ name: string; data: Record<string, any> }> = [
  { name: 'subject-id-not-uri', data: { id: 'not a uri' } },
  { name: 'nested-id-not-absolute', data: { thing: { id: 'relative/1' } } },
  { name: 'nested-at-id-not-absolute', data: { list: [{ '@id': 'x' }] } },
];
