# Read an exported character: the binary .l2db or the .l2d.json. Port of Lithe's
# src/runtime/binary.ts (decoding only). Both give the same RuntimeData dict.

import json
import struct
import sys
from array import array

BINARY_MAGIC = b'L2DB'
RUNTIME_FORMAT = 'l2d-runtime'
HEADER_BYTES = 16
ENTRY_BYTES = 12
# Element types: u8, u16, u32, f32, f64.
_TYPECODES = ('B', 'H', 'I', 'f', 'd')
_SIZES = (1, 2, 4, 4, 8)
_BIG_ENDIAN = sys.byteorder == 'big'


def _align4(n):
    return n + ((4 - (n % 4)) % 4)


def is_binary(data):
    return len(data) >= 4 and data[:4] == BINARY_MAGIC


class _Buffers(object):
    def __init__(self, data, entries):
        self.data = data
        self.entries = entries

    def read(self, index):
        if not isinstance(index, int) or index < 0 or index >= len(self.entries):
            raise ValueError('L2DB: invalid buffer index %r (buffer count %d)' % (index, len(self.entries)))
        offset, length, kind = self.entries[index]
        arr = array(_TYPECODES[kind])
        if arr.itemsize != _SIZES[kind]:
            # 'I' is 4 bytes on every platform Ren'Py runs on; guard anyway.
            arr = array('L' if kind == 2 else _TYPECODES[kind])
        arr.frombytes(self.data[offset:offset + length * _SIZES[kind]])
        if _BIG_ENDIAN and kind:
            arr.byteswap()
        return arr


def _decode_mesh(raw, bufs):
    verts = bufs.read(raw['vertices']['$buf'])
    uvs_raw = bufs.read(raw['uvs']['$buf'])
    tris = bufs.read(raw['triangles']['$buf'])
    wref = raw['weights']['$weights']
    counts = bufs.read(wref['count'])
    bones = bufs.read(wref['bones'])
    vals = bufs.read(wref['values'])
    weights = []
    p = 0
    for i, c in enumerate(counts):
        if p + c > len(bones) or p + c > len(vals):
            raise ValueError('L2DB: truncated weight stream at vertex %d' % i)
        if c == 1:
            weights.append([bones[p], 1.0])
            p += 1
        else:
            lst = []
            total = 0.0
            for k in range(c):
                w = vals[p + k] / 65535.0
                lst.append(bones[p + k])
                lst.append(w)
                total += w
            if total > 0:
                for k in range(1, len(lst), 2):
                    lst[k] /= total
            weights.append(lst)
            p += c
    return {
        'vertices': list(verts),
        'uvs': [u / 65535.0 for u in uvs_raw],
        'triangles': list(tris),
        'weights': weights,
        'page': raw['page'],
    }


def _decode_offsets(raw, bufs, max_sparse_len):
    if '$sparse' in raw:
        sp = raw['$sparse']
        length = sp['len']
        if not isinstance(length, int) or length < 0 or length % 2 or length > max_sparse_len:
            raise ValueError('L2DB: invalid sparse deform length %r (max %d)' % (length, max_sparse_len))
        idx = bufs.read(sp['indices'])
        vals = bufs.read(sp['values'])
        if len(vals) < len(idx) * 2:
            raise ValueError('L2DB: truncated sparse deform values')
        out = [0.0] * length
        for i, vi in enumerate(idx):
            v = vi * 2
            if v + 1 >= length:
                raise ValueError('L2DB: sparse deform index %d out of bounds for length %d' % (vi, length))
            out[v] = vals[i * 2]
            out[v + 1] = vals[i * 2 + 1]
        return out
    return list(bufs.read(raw['$buf']))


def _decode_keys(raw, bufs):
    if isinstance(raw, list):
        return raw
    ref = raw['$keys']
    t = bufs.read(ref['t'])
    v = bufs.read(ref['v'])
    if len(t) != len(v):
        raise ValueError('L2DB: mismatched keyframe time/value buffer lengths')
    curves = ref.get('curves')
    out = []
    for i in range(len(t)):
        k = {'t': t[i], 'v': v[i]}
        if curves:
            c = curves.get(str(i))
            if c is not None:
                k['curve'] = c
        out.append(k)
    return out


def decode_runtime(data):
    """Decode .l2db bytes into a RuntimeData dict."""
    data = bytes(data)
    if len(data) < HEADER_BYTES:
        raise ValueError('L2DB: truncated file (%d bytes)' % len(data))
    if not is_binary(data):
        raise ValueError('L2DB: bad magic header (expected "L2DB")')
    bin_version, _flags, json_len, count = struct.unpack_from('<HHII', data, 4)
    if bin_version not in (1, 2):
        raise ValueError('L2DB: unsupported binary version %d (this reader supports 1..2)' % bin_version)
    json_end = HEADER_BYTES + json_len
    table = HEADER_BYTES + _align4(json_len)
    table_end = table + count * ENTRY_BYTES
    if json_end > len(data) or table_end > len(data):
        raise ValueError('L2DB: truncated file (header/table requires %d bytes, got %d)' % (table_end, len(data)))
    max_kind = 3 if bin_version == 1 else 4
    entries = []
    for i in range(count):
        offset, length, kind = struct.unpack_from('<IIB', data, table + i * ENTRY_BYTES)
        if kind > max_kind:
            raise ValueError('L2DB: unknown buffer element type %d at buffer %d' % (kind, i))
        if offset < table_end:
            raise ValueError('L2DB: buffer %d offset %d lies before end of table (%d)' % (i, offset, table_end))
        if offset + length * _SIZES[kind] > len(data):
            raise ValueError('L2DB: truncated buffer %d' % i)
        entries.append((offset, length, kind))
    try:
        raw = json.loads(data[HEADER_BYTES:json_end].decode('utf-8'))
    except ValueError as e:
        raise ValueError('L2DB: invalid JSON header: %s' % e)
    if not isinstance(raw, dict):
        raise ValueError('L2DB: invalid JSON header: expected a JSON object')
    if raw.get('format') != RUNTIME_FORMAT:
        raise ValueError('L2DB: invalid runtime format "%s"' % raw.get('format'))
    if raw.get('version') not in (1, 2):
        raise ValueError('L2DB: unsupported runtime version %r (expected 2)' % raw.get('version'))
    if not isinstance(raw.get('layers'), list) or not isinstance(raw.get('animations'), list):
        raise ValueError('L2DB: invalid JSON header: missing layers or animations array')

    bufs = _Buffers(data, entries)
    max_sparse_len = (len(data) - table_end) // 4
    for layer in raw['layers']:
        layer['mesh'] = _decode_mesh(layer['mesh'], bufs)
    for anim in raw['animations']:
        anim['tracks'] = [{'bone': tr['bone'], 'prop': tr['prop'], 'keys': _decode_keys(tr['keys'], bufs)} for tr in anim['tracks']]
        if anim.get('constraintTracks'):
            cts = []
            for ct in anim['constraintTracks']:
                out = {'constraint': ct['constraint'], 'prop': ct['prop'], 'keys': _decode_keys(ct['keys'], bufs)}
                if ct.get('flags'):
                    out['flags'] = ct['flags']
                cts.append(out)
            anim['constraintTracks'] = cts
        if anim.get('deforms'):
            for d in anim['deforms']:
                for k in d['keys']:
                    k['offsets'] = _decode_offsets(k['offsets'], bufs, max_sparse_len)
        if anim.get('warps'):
            max_warp = max(max_sparse_len, 16 * 16 * 2)
            for wt in anim['warps'].values():
                for k in wt['keys']:
                    k['deltas'] = _decode_offsets(k['deltas'], bufs, max_warp)
    for skin in raw.get('skins') or []:
        for entry in skin['layers'].values():
            if entry.get('mesh'):
                entry['mesh'] = _decode_mesh(entry['mesh'], bufs)
    return raw


def load_runtime(data):
    """A RuntimeData dict from the bytes of a .l2db or the text/bytes of a .l2d.json."""
    if isinstance(data, (bytes, bytearray, memoryview)) and is_binary(bytes(data[:4])):
        return decode_runtime(data)
    if isinstance(data, (bytes, bytearray, memoryview)):
        data = bytes(data).decode('utf-8')
    raw = json.loads(data)
    if not isinstance(raw, dict) or raw.get('format') != RUNTIME_FORMAT:
        raise ValueError('not a Lithe character export (expected format "%s")' % RUNTIME_FORMAT)
    if raw.get('version') not in (1, 2):
        raise ValueError('unsupported Lithe runtime version %r (expected 1 or 2)' % raw.get('version'))
    return raw
