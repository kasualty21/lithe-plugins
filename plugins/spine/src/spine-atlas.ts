type Pair = [number, number];
type Quad = [number, number, number, number];

export interface SpineAtlasRegion {
  name: string;
  index: number;
  /** Page x/y, followed by the trimmed size before packing rotation. */
  bounds: Quad;
  /** Trim from left and bottom, followed by the original width and height. */
  offsets: Quad;
  rotation: 0 | 90 | 180 | 270;
}

export interface SpineAtlasPage {
  image: string;
  size?: Pair;
  premultipliedAlpha: boolean;
  scale: number;
  regions: SpineAtlasRegion[];
}

function integers<T extends Pair | Quad>(value: string, size: T['length'], context: string): T {
  const parts = value.split(',').map(part => part.trim());
  const numbers = parts.map(Number);
  if (numbers.length !== size || parts.some(part => !/^-?\d+$/.test(part)) ||
      numbers.some(number => !Number.isSafeInteger(number))) {
    throw new Error(`${context}: expected ${size} integers`);
  }
  return numbers as T;
}

function region(name: string, fields: Map<string, string>, page: SpineAtlasPage): SpineAtlasRegion {
  const bounds = integers<Quad>(fields.get('bounds') ?? '', 4, `${name}.bounds`);
  const [x, y, width, height] = bounds;
  const offsets = fields.has('offsets') ? integers<Quad>(fields.get('offsets')!, 4, `${name}.offsets`)
    : [0, 0, width, height] satisfies Quad;
  const [left, bottom, originalWidth, originalHeight] = offsets;
  const rawRotation = fields.get('rotate') ?? 'false';
  const rotation = rawRotation === 'true' ? 90 : rawRotation === 'false' || rawRotation === '360' ? 0 : Number(rawRotation);
  if (rawRotation === '' || (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270)) {
    throw new Error(`${name}.rotate: unsupported rotation ${rawRotation}`);
  }
  const index = Number(fields.get('index') ?? -1);
  const [packedWidth, packedHeight] = rotation === 90 || rotation === 270 ? [height, width] : [width, height];
  if (x < 0 || y < 0 || width <= 0 || height <= 0 ||
      (page.size && (x + packedWidth > page.size[0] || y + packedHeight > page.size[1]))) {
    throw new Error(`${name}.bounds: region outside ${page.image} or empty`);
  }
  if (left < 0 || bottom < 0 || left + width > originalWidth || bottom + height > originalHeight) {
    throw new Error(`${name}.offsets: trimmed rectangle exceeds original image`);
  }
  if (!Number.isSafeInteger(index) || index < -1 || fields.get('index') === '') {
    throw new Error(`${name}.index: expected an integer >= -1`);
  }
  return { name, index, bounds, offsets, rotation };
}

/** Inspect modern Spine atlases using bounds/offsets records. Coordinates are still in page pixels. */
export function parseSpineAtlas(text: string): SpineAtlasPage[] {
  const pages: SpineAtlasPage[] = [];
  const groups = text.replace(/^\uFEFF/, '').trim().split(/\r?\n[\t ]*\r?\n/);
  for (const group of groups) {
    const lines = group.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const image = lines.shift();
    if (!image) continue;
    if (image.includes(':')) throw new Error(`Atlas page: expected an image name before ${image}`);
    const page: SpineAtlasPage = { image, premultipliedAlpha: false, scale: 1, regions: [] };
    let name: string | undefined;
    let fields = new Map<string, string>();

    const finishEntry = () => {
      if (name !== undefined) {
        page.regions.push(region(name, fields, page));
        return;
      }
      const size = fields.get('size');
      if (size !== undefined) {
        const pair = integers<Pair>(size, 2, `${image}.size`);
        if (pair.some(dimension => dimension <= 0)) throw new Error(`${image}.size: expected positive dimensions`);
        page.size = pair;
      }
      const pma = fields.get('pma') ?? 'false';
      if (pma !== 'true' && pma !== 'false') throw new Error(`${image}.pma: expected true or false`);
      page.premultipliedAlpha = pma === 'true';
      page.scale = Number(fields.get('scale') ?? 1);
      if (!Number.isFinite(page.scale) || page.scale <= 0) throw new Error(`${image}.scale: expected a positive number`);
    };

    for (const line of lines) {
      const colon = line.indexOf(':');
      if (colon < 0) {
        finishEntry();
        name = line;
        fields = new Map();
      } else {
        fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      }
    }
    finishEntry();
    pages.push(page);
  }
  if (pages.length === 0) throw new Error('Atlas has no pages');
  return pages;
}
