// Unity serialized files (format 17-22, with type trees): list the objects, read an object into
// values by its type tree, write values back, and rebuild the file with changed objects.
// Written from the public descriptions of the format.

export const enum ClassId { TextAsset = 49, Texture2D = 28, MonoBehaviour = 114 }

/** Unity's built-in type-tree strings (offsets with the high bit set point here). */
const COMMON: Record<number, string> = {
  0: 'AABB', 5: 'AnimationClip', 19: 'AnimationCurve', 34: 'AnimationState', 49: 'Array', 55: 'Base', 60: 'BitField', 69: 'bitset',
  76: 'bool', 81: 'char', 86: 'ColorRGBA', 96: 'Component', 106: 'data', 111: 'deque', 117: 'double', 124: 'dynamic_array',
  138: 'FastPropertyName', 155: 'first', 161: 'float', 167: 'Font', 172: 'GameObject', 183: 'Generic Mono', 196: 'GradientNEW',
  208: 'GUID', 213: 'GUIStyle', 222: 'int', 226: 'list', 231: 'long long', 241: 'map', 245: 'Matrix4x4f', 256: 'MdFour',
  263: 'MonoBehaviour', 277: 'MonoScript', 288: 'm_ByteSize', 299: 'm_Curve', 307: 'm_EditorClassIdentifier', 331: 'm_EditorHideFlags',
  349: 'm_Enabled', 359: 'm_ExtensionPtr', 374: 'm_GameObject', 387: 'm_Index', 395: 'm_IsArray', 405: 'm_IsStatic', 416: 'm_MetaFlag',
  427: 'm_Name', 434: 'm_ObjectHideFlags', 452: 'm_PrefabInternal', 469: 'm_PrefabParentObject', 490: 'm_Script', 499: 'm_StaticEditorFlags',
  519: 'm_Type', 526: 'm_Version', 536: 'Object', 543: 'pair', 548: 'PPtr<Component>', 564: 'PPtr<GameObject>', 581: 'PPtr<Material>',
  596: 'PPtr<MonoBehaviour>', 616: 'PPtr<MonoScript>', 633: 'PPtr<Object>', 646: 'PPtr<Prefab>', 659: 'PPtr<Sprite>', 672: 'PPtr<TextAsset>',
  688: 'PPtr<Texture>', 702: 'PPtr<Texture2D>', 718: 'PPtr<Transform>', 734: 'Prefab', 741: 'Quaternionf', 753: 'Rectf', 759: 'RectInt',
  767: 'RectOffset', 778: 'second', 785: 'set', 789: 'short', 795: 'size', 800: 'SInt16', 807: 'SInt32', 814: 'SInt64', 821: 'SInt8',
  827: 'staticvector', 840: 'string', 847: 'TextAsset', 857: 'TextMesh', 866: 'Texture', 874: 'Texture2D', 884: 'Transform',
  894: 'TypelessData', 907: 'UInt16', 914: 'UInt32', 921: 'UInt64', 928: 'UInt8', 934: 'unsigned int', 947: 'unsigned long long',
  966: 'unsigned short', 981: 'vector', 988: 'Vector2f', 997: 'Vector3f', 1006: 'Vector4f', 1015: 'm_ScriptingClassIdentifier',
  1042: 'Gradient', 1051: 'Type*', 1057: 'int2_storage', 1070: 'int3_storage', 1083: 'BoundsInt', 1093: 'm_CorrespondingSourceObject',
  1121: 'm_PrefabInstance', 1138: 'm_PrefabAsset', 1152: 'FileSize', 1161: 'Hash128',
};

export interface TypeNode { type: string; name: string; size: number; flags: number; meta: number; children: TypeNode[] }
export interface SerializedType { classId: number; tree?: TypeNode }
export interface SerializedObject { pathId: bigint; classId: number; typeIndex: number; data: Uint8Array; /** byte offset of its table entry */ entry: number; /** where it was in the data region, and its size then */ start: number; size: number }

export interface SerializedFile {
  version: number;
  little: boolean;
  types: SerializedType[];
  objects: SerializedObject[];
  /** The bytes before the data region (header + metadata), patched on write. */
  head: Uint8Array;
  dataOffset: number;
  /** The original file size (bytes after the last object are kept). */
  length: number;
  tail: Uint8Array;
}

const ALIGN = 0x4000;

export function readSerialized(bytes: Uint8Array): SerializedFile {
  const bv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let version = bv.getUint32(8);
  let dataOffset = bv.getUint32(12);
  let p = 16;
  if (version < 17 || version > 22) throw new Error(`Unity serialized file format ${version} is not supported (17-22 are)`);
  const little = bytes[p] === 0; p += 4;
  if (version >= 22) { dataOffset = Number(bv.getBigUint64(p + 12)); p += 28; }
  const u32 = () => { const v = bv.getUint32(p, little); p += 4; return v; };
  const i32 = () => { const v = bv.getInt32(p, little); p += 4; return v; };
  const cstr = () => { let e = p; while (bytes[e]) e++; const s = new TextDecoder().decode(bytes.subarray(p, e)); p = e + 1; return s; };
  cstr(); // engine version
  i32(); // target platform
  const hasTrees = bytes[p++] !== 0;
  const types: SerializedType[] = [];
  const nTypes = i32();
  for (let t = 0; t < nTypes; t++) {
    const classId = i32();
    p += 1; // stripped
    const scriptIndex = bv.getInt16(p, little); p += 2;
    if (classId === 114 || classId < 0 || scriptIndex >= 0) p += 16;
    p += 16;
    let tree: TypeNode | undefined;
    if (hasTrees) {
      const nNodes = i32(), strSize = i32();
      const nodeSize = version >= 19 ? 32 : 24;
      const at = p;
      p += nNodes * nodeSize;
      const strings = bytes.subarray(p, p + strSize); p += strSize;
      const str = (o: number) => {
        if (o & 0x80000000) return COMMON[o & 0x7fffffff] ?? `?${o & 0x7fffffff}`;
        let e = o; while (strings[e]) e++;
        return new TextDecoder().decode(strings.subarray(o, e));
      };
      const flat: (TypeNode & { level: number })[] = [];
      for (let i = 0; i < nNodes; i++) {
        const o = at + i * nodeSize;
        flat.push({
          level: bytes[o + 2], flags: bytes[o + 3],
          type: str(bv.getUint32(o + 4, little)), name: str(bv.getUint32(o + 8, little)),
          size: bv.getInt32(o + 12, little), meta: bv.getUint32(o + 20, little), children: [],
        });
      }
      const stack: (TypeNode & { level: number })[] = [];
      for (const n of flat) {
        while (stack.length && stack[stack.length - 1].level >= n.level) stack.pop();
        if (stack.length) stack[stack.length - 1].children.push(n);
        stack.push(n);
      }
      tree = flat[0];
      if (version >= 21) { const deps = i32(); p += deps * 4; }
    }
    types.push({ classId, tree });
  }
  const nObjects = i32();
  p = (p + 3) & ~3;
  const objects: SerializedObject[] = [];
  for (let i = 0; i < nObjects; i++) {
    const entry = p;
    const pathId = bv.getBigInt64(p, little); p += 8;
    const start = version >= 22 ? Number(bv.getBigInt64(p, little)) : bv.getUint32(p, little); p += version >= 22 ? 8 : 4;
    const size = u32();
    const typeIndex = i32();
    objects.push({ pathId, classId: types[typeIndex].classId, typeIndex, data: bytes.slice(dataOffset + start, dataOffset + start + size), entry, start, size });
  }
  const end = Math.max(0, ...objects.map((o) => o.start + o.size));
  return { version, little, types, objects, head: bytes.slice(0, dataOffset), dataOffset, length: bytes.length, tail: bytes.slice(dataOffset + end) };
}

/**
 * Rebuild the file: same metadata, objects in their original order and with their original
 * padding between them, each moved by however much the ones before it grew.
 */
export function writeSerialized(f: SerializedFile): Uint8Array {
  const order = [...f.objects.keys()].sort((a, b) => f.objects[a].start - f.objects[b].start);
  const starts = new Array<number>(f.objects.length);
  let at = 0, prevEnd = 0;
  for (const i of order) {
    const o = f.objects[i];
    const gap = Math.max(0, o.start - prevEnd);
    at += gap;
    if (at % 8 && o.start % 8 === 0) at = (at + 7) & ~7;
    starts[i] = at;
    at += o.data.length;
    prevEnd = o.start + o.size;
  }
  const size = f.dataOffset + at + f.tail.length;
  const out = new Uint8Array(size);
  out.set(f.head, 0);
  out.set(f.tail, f.dataOffset + at);
  const v = new DataView(out.buffer);
  f.objects.forEach((o, i) => {
    out.set(o.data, f.dataOffset + starts[i]);
    let p = o.entry + 8;
    if (f.version >= 22) { v.setBigInt64(p, BigInt(starts[i]), f.little); p += 8; } else { v.setUint32(p, starts[i], f.little); p += 4; }
    v.setUint32(p, o.data.length, f.little);
  });
  if (f.version >= 22) v.setBigUint64(24, BigInt(size)); else v.setUint32(4, size);
  return out;
}

// ---- values by type tree -------------------------------------------------------------------

/** A value: number / bigint / boolean, Uint8Array for strings and byte arrays, arrays, or a record of fields. */
export type UValue = number | bigint | boolean | Uint8Array | UValue[] | { [field: string]: UValue };

const BYTE_TYPES = new Set(['UInt8', 'SInt8', 'char', 'bool']);

export function readObject(tree: TypeNode, data: Uint8Array, little: boolean): Record<string, UValue> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 0;
  const align = (n: TypeNode) => { if (n.meta & ALIGN) p = (p + 3) & ~3; };
  const prim = (n: TypeNode): UValue => {
    let r: UValue;
    switch (n.type) {
      case 'bool': r = data[p] !== 0; break;
      case 'SInt8': r = v.getInt8(p); break;
      case 'UInt8': case 'char': r = data[p]; break;
      case 'SInt16': case 'short': r = v.getInt16(p, little); break;
      case 'UInt16': case 'unsigned short': r = v.getUint16(p, little); break;
      case 'SInt32': case 'int': r = v.getInt32(p, little); break;
      case 'UInt32': case 'unsigned int': case 'Type*': r = v.getUint32(p, little); break;
      case 'SInt64': case 'long long': r = v.getBigInt64(p, little); break;
      case 'UInt64': case 'unsigned long long': case 'FileSize': r = v.getBigUint64(p, little); break;
      case 'float': r = v.getFloat32(p, little); break;
      case 'double': r = v.getFloat64(p, little); break;
      default: throw new Error(`unknown primitive "${n.type}"`);
    }
    p += n.size;
    return r;
  };
  const array = (arr: TypeNode): UValue => {
    const count = v.getInt32(p, little); p += 4;
    const elem = arr.children[1];
    let r: UValue;
    if (BYTE_TYPES.has(elem.type) && !elem.children.length) { r = data.slice(p, p + count); p += count; }
    else { const a: UValue[] = []; for (let i = 0; i < count; i++) a.push(node(elem)); r = a; }
    align(arr);
    return r;
  };
  const node = (n: TypeNode): UValue => {
    let r: UValue;
    if (n.type === 'string' || n.type === 'TypelessData') r = array(n.children[0].flags & 1 ? n.children[0] : n);
    else if (n.flags & 1) r = array(n);
    else if (n.children.length === 1 && n.children[0].flags & 1) r = array(n.children[0]);
    else if (!n.children.length) r = prim(n);
    else { const o: Record<string, UValue> = {}; for (const c of n.children) o[c.name] = node(c); r = o; }
    align(n);
    return r;
  };
  const out: Record<string, UValue> = {};
  for (const c of tree.children) out[c.name] = node(c);
  if (p !== data.length) throw new Error(`type tree read ${p} of ${data.length} bytes of a ${tree.type}`);
  return out;
}

export function writeObject(tree: TypeNode, value: Record<string, UValue>, little: boolean): Uint8Array {
  let buf = new Uint8Array(1024);
  let v = new DataView(buf.buffer);
  let p = 0;
  const need = (n: number) => {
    if (p + n <= buf.length) return;
    const next = new Uint8Array(Math.max(buf.length * 2, p + n));
    next.set(buf); buf = next; v = new DataView(buf.buffer);
  };
  const align = (n: TypeNode) => { if (n.meta & ALIGN) { const a = (p + 3) & ~3; need(a - p); p = a; } };
  const prim = (n: TypeNode, x: UValue) => {
    need(n.size);
    switch (n.type) {
      case 'bool': buf[p] = x ? 1 : 0; break;
      case 'SInt8': v.setInt8(p, x as number); break;
      case 'UInt8': case 'char': buf[p] = x as number; break;
      case 'SInt16': case 'short': v.setInt16(p, x as number, little); break;
      case 'UInt16': case 'unsigned short': v.setUint16(p, x as number, little); break;
      case 'SInt32': case 'int': v.setInt32(p, x as number, little); break;
      case 'UInt32': case 'unsigned int': case 'Type*': v.setUint32(p, x as number, little); break;
      case 'SInt64': case 'long long': v.setBigInt64(p, BigInt(x as bigint), little); break;
      case 'UInt64': case 'unsigned long long': case 'FileSize': v.setBigUint64(p, BigInt(x as bigint), little); break;
      case 'float': v.setFloat32(p, x as number, little); break;
      case 'double': v.setFloat64(p, x as number, little); break;
      default: throw new Error(`unknown primitive "${n.type}"`);
    }
    p += n.size;
  };
  const array = (arr: TypeNode, x: UValue) => {
    const elem = arr.children[1];
    if (x instanceof Uint8Array) { need(4 + x.length); v.setInt32(p, x.length, little); p += 4; buf.set(x, p); p += x.length; }
    else { const a = x as UValue[]; need(4); v.setInt32(p, a.length, little); p += 4; for (const e of a) node(elem, e); }
    align(arr);
  };
  const node = (n: TypeNode, x: UValue) => {
    if (n.type === 'string' || n.type === 'TypelessData') array(n.children[0].flags & 1 ? n.children[0] : n, x);
    else if (n.flags & 1) array(n, x);
    else if (n.children.length === 1 && n.children[0].flags & 1) array(n.children[0], x);
    else if (!n.children.length) prim(n, x);
    else { const o = x as Record<string, UValue>; for (const c of n.children) node(c, o[c.name]); }
    align(n);
  };
  for (const c of tree.children) node(c, value[c.name]);
  return buf.slice(0, p);
}

export const text = (v: UValue) => new TextDecoder().decode(v as Uint8Array);
