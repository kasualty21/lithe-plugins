# Brief 62: Spine 4.1 / 4.2 binary `.skel` timeline & curve compatibility

**Priority:** P3 | **Size:** small | **Wave:** 1 (Parallel) | **Depends on:** None | **Branch:** `brief/62-spine-42-binary-curves`

## Goal

During corpus analysis of 20 NIKKE character `.skel` files, 19/20 parsed cleanly via `src/core/interop/spine-40-binary.ts`, whereas `c016_01` (Rapi: Red Hood) failed with `Spine binary: Unknown curve type 240 at byte 205980` inside its `action` animation due to Spine 4.1 / 4.2 binary format additions (timeline types / header fields / curve byte offsets causing byte-stream desync). Extend L2D's clean-room binary reader so Spine 4.1 and 4.2 `.skel` files parse cleanly without byte desync.

## Context you need

- Read before editing: `src/core/interop/spine-40-binary.ts`, `src/core/interop/spine-40-binary.test.ts`, `src/core/interop/spine-mapping.ts`, `src/core/interop/spine-import.ts` (or `src/cli/spine-import.ts`), `AGENTS.md` (Spine interchange rules).
- Reference strictly public Spine format documentation — never read, copy, or port code from `spine-runtimes`.

## Rules

- Do not run `npm install` or `pip install`.
- Do not run `git checkout`, `git restore`, `git stash` or `git reset`. Work on branch `brief/62-spine-42-binary-curves`; commit there.
- **Strictly clean-room:** Do NOT copy, port, or reference `spine-runtimes` source code, and do not add it as a dependency. Use public format documentation and binary stream inspection only.
- Do not commit any third-party game `.skel` / `.atlas` / `.png` files into the repository.

## What to build

1. **Version-aware Spine 4.0 / 4.1 / 4.2 binary parsing (`src/core/interop/spine-40-binary.ts`):**
   - Parse the skeleton header `version` string (`4.0.*`, `4.1.*`, `4.2.*`) and gate version-specific binary layout differences cleanly (such as 4.1/4.2 bone `inherit` enums, physics constraints block if present, sequence attachment fields, and any updated slot/deform/ik/transform timeline header or curve fields specified in the public Spine 4.1/4.2 format docs).
   - Ensure Spine 4.0.47 binary parsing stays 100% unchanged and backward-compatible.
   - Where a newer 4.2-only constraint/timeline type has no L2D equivalent yet (e.g., Spine physics constraints or sequence attachments), advance the cursor accurately without desyncing subsequent animations and emit a clear warning string.
2. **Docs:** Update `AGENTS.md` Spine interchange notes with the supported binary `.skel` version range (`4.0–4.2`).

## Tests

- `src/core/interop/spine-40-binary.test.ts`:
  - Synthetic Spine 4.0.47 binary fixture continues to parse identically.
  - Synthetic Spine 4.1 and 4.2 binary fixtures (including bezier/stepped timelines, `inherit` mode bytes, and 4.2-specific sections) parse cleanly end-to-end without unknown-curve desync errors and preserve trailing animations.

## How to check your work

- `npx tsc --noEmit` passes.
- `npm run test:quick` passes (including `src/core/interop/spine-40-binary.test.ts`).
- If available locally outside the repo (such as `C:\Users\Rick\AppData\Local\Lumen HUD\characters\c016_01`), test parsing `c016_01` locally without committing any assets and confirm it loads all animations without error.

## Report back

Under 250 words: branch and commit, files changed, `tsc` and `vitest` test counts, and parsed animation count verification.
