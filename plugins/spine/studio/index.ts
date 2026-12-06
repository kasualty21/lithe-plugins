// Spine plugin, Studio part: the "Mod" tab, for projects opened from a game's Spine files as a mod
// (mod/mod.json). It lists what a build would change in the game's files (the plugin's `mod/status`
// route: a dry-run build of the saved project) and builds them into a folder (`mod/build`). It also
// tells the Inspector which game slot each layer draws in ("New attachment in slot…").

import type { StudioPluginApi } from '@lithe/app/studioPlugins';

export interface ModStatus {
  mod: boolean;
  source?: { skeleton: string; atlas: string; spine: string; binary: boolean; /** The Unity asset bundle the skeleton came from. */ bundle?: string };
  /** Imported layers: the Spine slot, attachment and skin each came from. */
  layers?: Record<string, { slot: string; attachment: string; skin: string }>;
  changes?: string[];
  warnings?: string[];
  unchanged?: boolean;
  defaultOut?: string;
  /** Why the dry run failed (for example a rig validation error); the project is still a mod. */
  error?: string;
}

export interface ModBuildResult {
  ok: boolean;
  outDir: string;
  changes: string[];
  warnings: string[];
  files: string[];
  unchanged: boolean;
}

/** The game slot a layer draws in: from the mod manifest, or the `<slot>` of a `<slot>~<name>` layer. */
export function modSlotOf(status: ModStatus | null, layer: string): string | undefined {
  if (!status?.mod) return undefined;
  const known = status.layers?.[layer]?.slot;
  if (known) return known;
  const cut = layer.indexOf('~');
  return cut > 0 ? layer.slice(0, cut) : undefined;
}

const CSS = `
.mod-list { margin: 0; padding-left: 18px; font-size: 12px; max-height: 32vh; overflow: auto; }
.mod-list li { margin: 2px 0; overflow-wrap: anywhere; }
.mod-warnings li { color: var(--amber); }
.mod-error { color: var(--red, #f87171); white-space: pre-wrap; font-size: 12px; }
`;

export function register(studio: StudioPluginApi): void {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);

  let status: ModStatus | null = null;

  studio.setLayerSlots((layer) => modSlotOf(status, layer));
  studio.setSkinRenameNote(() => (status?.mod ? 'renaming a skin that came from the game changes a name the game looks up' : undefined));

  studio.addTab({
    id: 'mod',
    label: 'Mod',
    title: "What Build writes into the game's Spine files",
    hidden: true,
    mount(root, tab) {
      let stale = true;
      let loading: Promise<void> | null = null;
      let building = false;
      let lastBuild: ModBuildResult | null = null;
      let outDir = '';

      const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined) node.textContent = text;
        return node;
      };
      const list = (items: string[], cls: string) => {
        const ul = el('ul', `mod-list ${cls}`);
        for (const item of items) ul.append(el('li', undefined, item));
        return ul;
      };

      function render(): void {
        root.replaceChildren();
        if (!status?.mod) {
          root.append(el('div', 'empty', 'This project is not a mod. To mod a game character, use New from file… (or drop the files on the window): choose its Spine skeleton (.skel or .json) with the .atlas and page PNGs and tick "Open as a mod", or choose the Unity asset bundle that holds it.'));
          return;
        }
        const src = status.source;
        const head = el('div', 'insp-head');
        head.append(el('strong', undefined, `Mod of ${src?.bundle ?? src?.skeleton ?? 'a Spine skeleton'}`));
        if (src) head.append(el('span', 'pill', `Spine ${src.spine || '?'} ${src.binary ? 'binary' : 'JSON'}`));
        root.append(head);
        root.append(el('p', 'meta', 'What Build writes into the game\'s files, read from the saved project. Unsaved edits are not included: save first (Ctrl+S).'));

        const bar = el('div', 'pane-toolbar');
        const refresh = el('button', 'sm', loading ? 'Checking…' : 'Refresh');
        refresh.dataset.action = 'mod-refresh';
        studio.ui.setDisabled(refresh, !!loading && 'Already checking');
        refresh.onclick = () => { void load(); };
        bar.append(refresh);
        root.append(bar);

        if (status.error) root.append(el('p', 'mod-error', status.error));
        const changes = status.changes ?? [];
        const box = el('div', 'insp-box');
        box.append(el('strong', undefined, `Changes (${changes.length})`));
        if (changes.length) box.append(list(changes, 'mod-changes'));
        else if (!status.error) box.append(el('p', 'meta', 'No changes yet. Build would write exact copies of the original files.'));
        root.append(box);

        const warnings = status.warnings ?? [];
        if (warnings.length) {
          const warn = el('div', 'insp-box');
          warn.append(el('strong', undefined, `Warnings (${warnings.length})`));
          warn.append(list(warnings, 'mod-warnings'));
          root.append(warn);
        }

        const buildBox = el('div', 'insp-box');
        buildBox.append(el('strong', undefined, 'Build'));
        const row = el('div', 'insp-row');
        const input = el('input');
        input.type = 'text';
        input.id = 'mod-out';
        input.placeholder = status.defaultOut ?? 'mod/out';
        input.value = outDir;
        input.title = 'Folder for the built files (empty: the project\'s mod/out folder). Files with the same names are replaced.';
        input.style.flex = '1';
        input.oninput = () => { outDir = input.value; };
        row.append(input);
        if (studio.chooseFolder) {
          const browse = el('button', 'sm', 'Browse…');
          browse.onclick = async () => {
            const picked = await studio.chooseFolder!();
            if (picked) { outDir = picked; input.value = picked; }
          };
          row.append(browse);
        }
        const build = el('button', 'sm primary', building ? 'Building…' : 'Build');
        build.dataset.action = 'mod-build';
        studio.ui.setDisabled(build, building ? 'Already building' : status.error ? 'Fix the error above first' : false);
        build.onclick = () => { void runBuild(); };
        row.append(build);
        buildBox.append(row);
        buildBox.append(el('p', 'meta', src?.bundle
          ? `Writes ${src.bundle}, a copy of the Unity asset bundle with only the changed skeleton, atlas and pages replaced, so it can replace the original. Edited images must keep their size. Check the result in the game: Lithe's preview does not run Spine physics.`
          : `Writes ${src ? `${src.skeleton}, ${src.atlas} and the page PNGs` : 'the skeleton, atlas and pages'} under their original names, so they can replace the game's files. Check the result in the game: Lithe's preview does not run Spine physics.`));
        if (lastBuild) {
          buildBox.append(el('p', 'meta', `Built into ${lastBuild.outDir}${lastBuild.unchanged ? ' (no changes: exact copies)' : ''}:`));
          buildBox.append(list(lastBuild.files, 'mod-files'));
        }
        root.append(buildBox);
      }

      async function runBuild(): Promise<void> {
        if (building) return;
        if (studio.unsaved()) { studio.toast('Save first (Ctrl+S): Build uses the saved project'); return; }
        building = true;
        render();
        try {
          const result = await studio.route<ModBuildResult>('mod/build', outDir.trim() ? { outDir: outDir.trim() } : {});
          lastBuild = result;
          studio.toast(`Built ${result.files.length} file(s) into ${result.outDir}`, 5000);
        } catch (error) {
          studio.toast(error instanceof Error ? error.message : String(error), 6000);
        } finally {
          building = false;
          render();
        }
      }

      function load(): Promise<void> {
        if (loading) return loading;
        stale = false;
        loading = (async () => {
          render();
          try {
            status = await studio.route<ModStatus>('mod/status');
          } catch {
            // Plugin off, or a server without the route (static build): not a mod for Studio.
            status = null;
          }
          loading = null;
          tab.setVisible(!!status?.mod);
          studio.refresh();
          render();
        })();
        return loading;
      }

      // The first status shows the tab and the Inspector's "New attachment in slot…".
      void load();
      return {
        shown() { if (stale) void load(); },
        changed() { if (root.hidden) stale = true; else void load(); },
      };
    },
  });
}
