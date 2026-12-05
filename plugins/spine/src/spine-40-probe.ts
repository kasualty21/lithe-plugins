/** The 4.0.47 setup sections, in Spine coordinates and original draw order. */
export interface Spine40SetupProbe {
  version: string;
  bounds: { x: number; y: number; width: number; height: number };
  nonessential: boolean;
  bones: Spine40Bone[];
  slots: Spine40Slot[];
  ikCount: number;
}

interface Spine40Bone {
  name: string;
  parent: number | null;
  rotation: number;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  shearX: number;
  shearY: number;
  length: number;
  transformMode: number;
  skinRequired: boolean;
}

interface Spine40Slot {
  name: string;
  bone: number;
  color: string;
  darkColor: string | null;
  attachment: string | null;
  blendMode: number;
}

class BinaryInput {
  private offset = 0;
  private readonly view: DataView;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private take(length: number): number {
    const start = this.offset;
    if (length > this.bytes.length - start) throw new Error(`Truncated Spine binary at byte ${start}`);
    this.offset += length;
    return start;
  }

  skip(length: number): void { this.take(length); }
  byte(): number { return this.view.getUint8(this.take(1)); }
  uint32(): number { return this.view.getUint32(this.take(4)); }

  float(): number {
    const value = this.view.getFloat32(this.take(4));
    if (!Number.isFinite(value)) throw new Error(`Invalid float at byte ${this.offset - 4}`);
    return value;
  }

  bool(): boolean {
    const value = this.byte();
    if (value > 1) throw new Error(`Invalid boolean at byte ${this.offset - 1}`);
    return value === 1;
  }

  uint(): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte > 15) break;
      value += (byte & 127) * 2 ** shift;
      if ((byte & 128) === 0) return value;
    }
    throw new Error(`Invalid varint ending at byte ${this.offset}`);
  }

  string(): string | null {
    const length = this.uint();
    if (length === 0) return null;
    const start = this.take(length - 1);
    return this.decoder.decode(this.bytes.subarray(start, this.offset));
  }

  name(label: string): string {
    const value = this.string();
    if (!value) throw new Error(`Missing ${label} name at byte ${this.offset}`);
    return value;
  }

  index(count: number, label: string): number {
    const value = this.uint();
    if (value >= count) throw new Error(`Invalid ${label} index ${value} at byte ${this.offset}`);
    return value;
  }

  records<T>(label: string, minBytes: number, read: (index: number) => T): T[] {
    const count = this.uint();
    if (count > (this.bytes.length - this.offset) / minBytes) {
      throw new Error(`${label} count exceeds remaining Spine binary data`);
    }
    return Array.from({ length: count }, (_, index) => read(index));
  }
}

const hexColor = (color: number) => color.toString(16).padStart(8, '0');

/** Read only the header, string table, setup bones and slots, and first constraint count. */
export function probeSpine40Setup(bytes: Uint8Array): Spine40SetupProbe {
  const input = new BinaryInput(bytes);
  input.skip(8); // 4.0.47 stores the skeleton hash in eight bytes before the version string.
  const version = input.string();
  if (version !== '4.0.47') throw new Error(`Binary setup probe supports Spine 4.0.47; found ${version ?? 'no version'}`);
  const bounds = { x: input.float(), y: input.float(), width: input.float(), height: input.float() };
  const nonessential = input.bool();
  if (nonessential) {
    input.float(); // FPS
    input.string(); // Images path
    input.string(); // Audio path
  }
  const strings = input.records('Shared string', 1, () => input.name('shared string'));
  const bones = input.records('Bone', 34, (index): Spine40Bone => {
    const bone = {
      name: input.name('bone'), parent: index === 0 ? null : input.index(index, 'parent bone'),
      rotation: input.float(), x: input.float(), y: input.float(), scaleX: input.float(), scaleY: input.float(),
      shearX: input.float(), shearY: input.float(), length: input.float(),
      transformMode: input.index(5, 'inheritance mode'), skinRequired: input.bool(),
    };
    if (nonessential) input.skip(4); // Editor bone color
    return bone;
  });
  if (bones.length === 0) throw new Error('Spine binary has no setup bones');

  const slots = input.records('Slot', 12, (): Spine40Slot => {
    const name = input.name('slot');
    const bone = input.index(bones.length, 'slot bone');
    const color = hexColor(input.uint32());
    const dark = input.uint32();
    const ref = input.index(strings.length + 1, 'attachment string');
    const blendMode = input.index(4, 'blend mode');
    return { name, bone, color, darkColor: dark === 0xffffffff ? null : hexColor(dark),
      attachment: ref === 0 ? null : strings[ref - 1], blendMode };
  });
  return { version, bounds, nonessential, bones, slots, ikCount: input.uint() };
}
