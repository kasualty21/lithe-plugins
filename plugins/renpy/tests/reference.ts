// Reference frames from Lithe's own L2DCharacter, for the Python port's parity tests.
//
//   npx tsx plugins/renpy/tests/reference.ts <character.l2db|.l2d.json> <scenario.json>  > frames.json
//
// A scenario is { "options": CharacterOptions, "steps": [[call, ...args], ...] }. Calls: play, setLayer,
// clearLayer, setParam, seek, setSkin, tap, pause, resume, autoBlink (one boolean), update (dt).
// Every update records a frame: the drawn items (name, positions, tint, blend, clip), the events
// fired, and the skeleton's world matrices. Math.random is pinned to 0 so tap reactions match.

import { readFileSync } from 'node:fs';
import { L2DCharacter, type CharacterDrawItem } from '@lithe/runtime/character';
import { decodeRuntime, isBinaryRuntimeBytes } from '@lithe/runtime/binary';
import type { RuntimeData } from '@lithe/runtime/format';

export interface Scenario {
  options?: Record<string, unknown>;
  steps: [string, ...unknown[]][];
}

export function loadCharacterData(file: string): RuntimeData {
  const bytes = new Uint8Array(readFileSync(file));
  return isBinaryRuntimeBytes(bytes) ? decodeRuntime(bytes) : (JSON.parse(new TextDecoder().decode(bytes)) as RuntimeData);
}

function item(i: CharacterDrawItem) {
  return {
    name: i.name,
    positions: Array.from(i.positions),
    tint: Array.from(i.tint),
    blend: i.blend,
    ...(i.clip ? { clip: { polygon: Array.from(i.clip.polygon), invert: i.clip.invert } } : {}),
  };
}

export function runScenario(data: RuntimeData, scenario: Scenario) {
  const random = Math.random;
  Math.random = () => 0;
  try {
    const c = new L2DCharacter(data, scenario.options ?? {});
    const frames: unknown[] = [];
    const log: unknown[] = [];
    c.onComplete = (name) => log.push(['complete', name]);
    c.onTap = (box, anim) => log.push(['tap', box, anim]);
    for (const [call, ...args] of scenario.steps) {
      const a = args as any[];
      switch (call) {
        case 'update': {
          const f = c.update(a[0] as number);
          frames.push({
            step: frames.length,
            animation: c.animation ?? null,
            time: c.time,
            playing: c.playing,
            items: f.items.map(item),
            events: f.events.map((e) => ({ ...e })),
            world: c.skeleton.world.map((m) => Array.from(m)),
            log: log.splice(0),
          });
          break;
        }
        case 'autoBlink': c.autoBlink = a[0] as boolean; break;
        case 'play': c.play(a[0], a[1]); break;
        case 'setLayer': c.setLayer(a[0], a[1], a[2]); break;
        case 'clearLayer': c.clearLayer(a[0], a[1]); break;
        case 'setParam': c.setParam(a[0], a[1]); break;
        case 'seek': c.seek(a[0]); break;
        case 'setSkin': c.setSkin(a[0]); break;
        case 'tap': log.push(['tapResult', c.tap(a[0], a[1]) ?? null]); break;
        case 'pause': c.pause(); break;
        case 'resume': c.resume(); break;
        default: throw new Error(`unknown scenario call "${call}"`);
      }
    }
    return { frames, animations: c.animations, expressions: c.expressions, skins: c.skins, parameters: c.parameters };
  } finally {
    Math.random = random;
  }
}

if (process.argv[1] && /reference\.ts$/.test(process.argv[1])) {
  const [file, scenarioFile] = process.argv.slice(2);
  const result = runScenario(loadCharacterData(file), JSON.parse(readFileSync(scenarioFile, 'utf8')) as Scenario);
  process.stdout.write(JSON.stringify(result));
}
