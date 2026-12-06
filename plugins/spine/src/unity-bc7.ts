// BC7 (BPTC) block decoding, from the public BC7 format description. Partition and anchor tables
// are data from bcdec (iOrange/bcdec, MIT or Unlicense), which follows the ARB_texture_compression_bptc tables.

const P2 = '0011001100110011000100010001000101110111011101110001001100110111000000010001001100110111011111110001001101111111000000010011011100000000000100110011011111111111000000010111111100000000000101110001011111111111000000001111111100001111111111110000000000001111000010001110111101110001000000000000000010001110011100110001000000110001000000000000100011001110000000001000110001110011001100010011000100010000000010001000110001100110011001100011011001101100000101111110100000001111111100000111000110001110001110011001110001010101010101010000111100001111010110100101101000110011110011000011110000111100010101011010101001101001011010010101101010100101011100111100111000010011110010000011001001001100001110111101110001101001100101100011110011000011011001101001100100000110011000000100111001000000001001110010000000000010011100100000010011100100011011001001001100110110110010010110001110011100001110011100011001101100110010010110001100111001011111101000000100011000111001110000111100110011001100111111000000100010111011100100010001110111';
const A2_1 = [15,15,15,15,15,15,15,15,15,15,15,15,15,15,15,15,15,2,8,2,2,8,8,15,2,8,2,2,8,8,2,2,15,15,6,8,2,8,15,15,2,8,2,2,2,15,15,6,6,2,6,8,15,15,2,2,15,15,15,15,15,2,2,15];
const P3 = '0011001102212222000100112211222100002001221122110222002200110111000000001122112200110011002200220022002211111111001100112211221100000000111122220000111111112222000011112222222200120012001200120112011201120112012201220122012200110112112212220011200122002220000100110112112201110011200122000000112211221122002200220022111101110111022202220001000122212221000000110122012200001100221022100122012200110000001200121122222201101221122101100000011012211221002211021102002201100110200222220011012201220011000020002211222100000002112212220222002200120011001100120022022201200120012001200000111122220000012012012012012001202012120101200011220011220011001111222200001101010101222222220000000021212121002211220022112200220011002200110220122102201221010122222222010100002121212121210101010101012222022201110222011100021112000211120000211221122112022201110111022200021112111200020110011001102222000000002112211201100110222222220022001100110022002211221122002200000000000021120002000100020001022212220222122201012222222222220111201122012220';
const A3_1 = [3,3,15,15,8,3,15,15,8,8,6,6,6,5,3,3,3,3,8,15,3,3,6,10,5,8,8,6,8,5,15,15,8,15,3,5,6,10,8,15,15,3,15,5,15,15,15,15,3,15,5,5,5,8,5,10,5,10,8,13,15,12,3,3];
const A3_2 = [15,8,8,3,15,15,3,8,15,15,15,15,15,15,15,8,15,8,15,3,15,8,15,8,3,15,6,10,15,15,10,8,15,3,15,10,10,8,9,10,6,15,8,15,3,6,6,8,15,3,15,15,15,15,15,15,15,15,15,15,3,15,15,8];

const W2 = [0, 21, 43, 64], W3 = [0, 9, 18, 27, 37, 46, 55, 64], W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];
const WEIGHTS: Record<number, number[]> = { 2: W2, 3: W3, 4: W4 };

// ns, partition bits, rotation bits, index-selection bit, colour bits, alpha bits, endpoint p-bits, shared p-bits, index bits, second index bits
const MODES = [
  [3, 4, 0, 0, 4, 0, 1, 0, 3, 0],
  [2, 6, 0, 0, 6, 0, 0, 1, 3, 0],
  [3, 6, 0, 0, 5, 0, 0, 0, 2, 0],
  [2, 6, 0, 0, 7, 0, 1, 0, 2, 0],
  [1, 0, 2, 1, 5, 6, 0, 0, 2, 3],
  [1, 0, 2, 0, 7, 8, 0, 0, 2, 2],
  [1, 0, 0, 0, 7, 7, 1, 0, 4, 0],
  [2, 6, 0, 0, 5, 5, 1, 0, 2, 0],
];

function subsetOf(ns: number, part: number, i: number): number {
  return ns === 1 ? 0 : Number((ns === 2 ? P2 : P3)[part * 16 + i]);
}
function isAnchor(ns: number, part: number, i: number): boolean {
  if (i === 0) return true;
  if (ns === 2) return A2_1[part] === i;
  if (ns === 3) return A3_1[part] === i || A3_2[part] === i;
  return false;
}

/** Decode one 16-byte block into 16 RGBA pixels (row-major in the block). */
export function decodeBc7Block(b: Uint8Array, at: number, out: Uint8Array): void {
  let pos = 0;
  const bits = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) v |= ((b[at + (pos >> 3)] >> (pos & 7)) & 1) << i;
    return v;
  };
  let mode = 0;
  while (mode < 8 && !bits(1)) mode++;
  if (mode === 8) { out.fill(0); return; }
  const [ns, pb, rb, isb, cb, ab, epb, spb, ib, ib2] = MODES[mode];
  const part = bits(pb), rot = bits(rb), sel = bits(isb);
  const ne = ns * 2;
  const ep: number[][] = Array.from({ length: ne }, () => [0, 0, 0, 255]);
  for (let c = 0; c < 3; c++) for (let e = 0; e < ne; e++) ep[e][c] = bits(cb);
  if (ab) for (let e = 0; e < ne; e++) ep[e][3] = bits(ab);
  const pbits: number[] = [];
  if (epb) for (let e = 0; e < ne; e++) pbits.push(bits(1));
  if (spb) for (let s = 0; s < ns; s++) { const p = bits(1); pbits.push(p, p); }
  const expand = (v: number, n: number) => { v <<= 8 - n; return v | (v >> n); };
  for (let e = 0; e < ne; e++) {
    for (let c = 0; c < 4; c++) {
      if (c === 3 && !ab) continue;
      const n = c === 3 ? ab : cb;
      if (pbits.length) ep[e][c] = expand((ep[e][c] << 1) | pbits[e], n + 1);
      else ep[e][c] = expand(ep[e][c], n);
    }
  }
  const idx1: number[] = [], idx2: number[] = [];
  for (let i = 0; i < 16; i++) idx1.push(bits(isAnchor(ns, part, i) ? ib - 1 : ib));
  if (ib2) for (let i = 0; i < 16; i++) idx2.push(bits(i === 0 ? ib2 - 1 : ib2));
  const mix = (a: number, z: number, w: number) => ((64 - w) * a + w * z + 32) >> 6;
  for (let i = 0; i < 16; i++) {
    const s = subsetOf(ns, part, i);
    const e0 = ep[s * 2], e1 = ep[s * 2 + 1];
    let ci = idx1[i], cw = WEIGHTS[ib], ai = idx1[i], aw = WEIGHTS[ib];
    if (ib2) {
      if (sel) { ci = idx2[i]; cw = WEIGHTS[ib2]; }
      else { ai = idx2[i]; aw = WEIGHTS[ib2]; }
    }
    const px = [mix(e0[0], e1[0], cw[ci]), mix(e0[1], e1[1], cw[ci]), mix(e0[2], e1[2], cw[ci]), ab ? mix(e0[3], e1[3], aw[ai]) : 255];
    if (rot) { const t = px[3]; px[3] = px[rot - 1]; px[rot - 1] = t; }
    out.set(px, i * 4);
  }
}

export function decodeBc7(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4), block = new Uint8Array(64);
  let p = 0;
  for (let by = 0; by < h; by += 4) {
    for (let bx = 0; bx < w; bx += 4, p += 16) {
      decodeBc7Block(src, p, block);
      for (let i = 0; i < 16; i++) {
        const x = bx + (i & 3), y = by + (i >> 2);
        if (x < w && y < h) out.set(block.subarray(i * 4, i * 4 + 4), (y * w + x) * 4);
      }
    }
  }
  return out;
}
