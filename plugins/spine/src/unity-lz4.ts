// LZ4 block format (no frame): what Unity uses to compress asset bundle blocks.

export function lz4Decompress(src: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let i = 0, o = 0;
  while (i < src.length) {
    const tok = src[i++];
    let lit = tok >> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    if (o + lit > size || i + lit > src.length) throw new Error('LZ4: data runs past its block');
    out.set(src.subarray(i, i + lit), o); i += lit; o += lit;
    if (i >= src.length) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    if (off === 0 || off > o) throw new Error('LZ4: bad match offset');
    let len = tok & 15;
    if (len === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    len += 4;
    if (o + len > size) throw new Error('LZ4: match runs past its block');
    for (let k = 0; k < len; k++, o++) out[o] = out[o - off];
  }
  if (o !== size) throw new Error(`LZ4: block is ${o} bytes, expected ${size}`);
  return out;
}

/** Greedy LZ4 block compressor (hash of 4 bytes, 64 KB window). */
export function lz4Compress(src: Uint8Array): Uint8Array {
  const n = src.length;
  const out = new Uint8Array(n + Math.ceil(n / 255) + 16);
  const table = new Int32Array(1 << 16).fill(-1);
  const h = (p: number) => (Math.imul(src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24), 2654435761) >>> 16);
  let o = 0, anchor = 0, i = 0;
  const writeLen = (v: number) => { while (v >= 255) { out[o++] = 255; v -= 255; } out[o++] = v; };
  const emit = (litEnd: number, matchLen: number, off: number) => {
    const lit = litEnd - anchor;
    const tokPos = o++;
    out[tokPos] = (Math.min(lit, 15) << 4) | (matchLen < 0 ? 0 : Math.min(matchLen - 4, 15));
    if (lit >= 15) writeLen(lit - 15);
    out.set(src.subarray(anchor, litEnd), o); o += lit;
    if (matchLen >= 0) {
      out[o++] = off & 255; out[o++] = off >> 8;
      if (matchLen - 4 >= 15) writeLen(matchLen - 4 - 15);
    }
  };
  // The last 5 bytes are always literals, and the last match starts 12 or more bytes from the end.
  const limit = n - 12;
  while (i < limit) {
    const k = h(i);
    const ref = table[k];
    table[k] = i;
    if (ref >= 0 && i - ref < 65536 && src[ref] === src[i] && src[ref + 1] === src[i + 1] && src[ref + 2] === src[i + 2] && src[ref + 3] === src[i + 3]) {
      let len = 4;
      while (i + len < n - 5 && src[ref + len] === src[i + len]) len++;
      emit(i, len, i - ref);
      i += len;
      anchor = i;
    } else i++;
  }
  emit(n, -1, 0);
  return out.slice(0, o);
}
