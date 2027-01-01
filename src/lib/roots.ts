import type { LibraryPair } from "./tauri";

// The suite's folders. roots.json says where they are, library by library
// (`libraries()` in lib/tauri): Source = masters, Clips = the editable FLAC
// working set, Web = derived AAC copies. What is below fills in for a computer
// whose roots.json doesn't say, or that has none.
//
// Source can also be set in the app (shift-click), which wins over roots.json.
// Web can't any more; a folder saved by an older version still counts, but only
// where roots.json lists none.
export const SRC_ROOT_KEY = "smpl-tool.root.source";
const WEB_ROOT_KEY = "smpl-tool.root.web";
export const DEFAULT_SOURCE_ROOT = "/data/music";
export const DEFAULT_CLIPS_ROOT = "/data/music_clips";
const DEFAULT_WEB_ROOT = "/data/music_clips_comp";

/** Every library in roots.json. Filled by FileBrowser at startup; until then
 *  only the app's own folders are known. */
let libs: LibraryPair[] = [];
export function setLibraries(l: LibraryPair[]): void {
  libs = l;
}

/** The source folder set in the app, or null. */
export function savedSourceRoot(): string | null {
  return localStorage.getItem(SRC_ROOT_KEY);
}
/** The web folder for a library whose web copies roots.json doesn't list. */
export function fallbackWebRoot(): string {
  return localStorage.getItem(WEB_ROOT_KEY) ?? DEFAULT_WEB_ROOT;
}

export function under(path: string, root: string): boolean {
  const r = root.replace(/\/+$/, "");
  return !!r && (path === r || path.startsWith(r + "/"));
}

/**
 * Destructive edits (trim / prune / gain / pad) must never touch a SOURCE master
 * or a derived WEB (AAC) copy — only the FLAC clips are the working set. Returns
 * a short human reason when a path is off-limits, else null (editable).
 */
export function editGuardReason(path: string | null | undefined): string | null {
  if (!path) return null;
  const sources = [savedSourceRoot() ?? DEFAULT_SOURCE_ROOT, ...libs.map((l) => l.source)];
  if (sources.some((r) => under(path, r))) return "source master";
  const webs = [fallbackWebRoot(), ...libs.map((l) => l.web)];
  if (webs.some((r) => r && under(path, r))) return "web (AAC) copy";
  return null;
}
