import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Globe,
  Music,
  Radio,
  Film,
  FolderInput,
  FolderOpen,
  RefreshCw,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { Section } from "./Section";
import { LeafIcon, LeafDots, CountBadge } from "./LeafIcon";
import {
  clipsRoot,
  folderCoverage,
  libraries as loadLibraries,
  listAudioFiles,
  listLeafFolders,
  pathExists,
  releasedRels,
  type AudioFile,
  type ClipCoverage,
  type FolderEntry,
  type LibraryPair,
} from "../lib/tauri";
import { setMasterRoots } from "../lib/roots";
import { cn } from "../lib/cn";
import { ClipBar, CoverageBar } from "./CoverageBar";
import { matches, searchKey } from "../lib/search";

type Density = "super-slim" | "slim" | "wide";

// Density-dependent classNames. Mirrors the Player component's DENSITY
// map so the Library and the track panels scale together when the user
// toggles the global density selector.
// Matches Player's DENSITY map — Library steps section padding +
// control sizing in lockstep with the per-track Player. Heavier
// transforms (list container size, row text bumps) didn't read as
// well in practice; the right-column spacer in App.tsx now keeps the
// two-column heights consistent so Library doesn't have to do the
// heavy lifting on its own.
const DENSITY: Record<Density, {
  section: string;
  control: string;
}> = {
  // Lockstep with the Player's vertical diet — each tier one notch slimmer.
  "super-slim": {
    section: "p-1.5 gap-1",
    control: "px-2 py-0.5 text-[11px]",
  },
  slim: {
    section: "p-2 gap-1.5",
    control: "px-2 py-1 text-[11px]",
  },
  wide: {
    section: "p-3 gap-2",
    control: "px-2.5 py-1.5 text-xs",
  },
};

interface FileBrowserProps {
  onSelect?: (file: AudioFile) => void;
  selected?: AudioFile | null;
  // Bump this from the parent to force a re-list of the current dir
  // (used after a trim so the new file appears). Initial value 0 is
  // ignored so the browser doesn't reload before the user picks a dir.
  reloadKey?: number;
  // Fired after every successful directory listing — the parent uses
  // this to restore persisted Track 1 / Track 2 selections once the
  // library is back.
  onListing?: (files: AudioFile[]) => void;
  // Fired with the directory path after every successful listing — lets the
  // parent treat the loaded dir as the de-facto root for relative-path display.
  onDir?: (dir: string) => void;
  // Whole-panel collapse — when false, only the title bar renders.
  expanded?: boolean;
  /** Slim/wide density — matches the per-track Player's density so the
   *  Library compresses + expands in lockstep with the rest of the work
   *  area. Defaults to "slim" to stay consistent with the app default. */
  density?: Density;
  onToggleExpand?: () => void;
}

const DIR_KEY = "smpl-tool.lib.dir";
// Per-app roots for the three suite dirs (option 2 — no shared-manifest change).
// Clips uses the manifest `home`; Source + Web are these persisted per-app paths.
const SRC_ROOT_KEY = "smpl-tool.root.source";
const WEB_ROOT_KEY = "smpl-tool.root.web";
const DEFAULT_SOURCE_ROOT = "/data/music";
const DEFAULT_CLIPS_ROOT = "/data/music_clips";
const DEFAULT_WEB_ROOT = "/data/music_clips_comp";
const SORT_KEY = "smpl-tool.lib.sort";
const RECENT_KEY = "smpl-tool.lib.recent";

/** How many of each we surface. Two is the ask, and it's the right number —
 *  more and the strip competes with the list it exists to serve. */
const RECENT_SHOWN = 2;
/** Keep a few more than we show, so dipping into a third artist and back
 *  doesn't evict the pair you were actually working between. */
const RECENT_KEPT = 6;

/** A directory the user has browsed, classified by its depth under the clips
 *  root: one level down is an ARTIST, two or more is a RELEASE (a multi-disc
 *  set surfaces `Artist/Release/Disc 1`, which is still the release you were
 *  in). The root itself is neither — that's what Home is for. */
type RecentKind = "artist" | "release";
interface Recent {
  path: string;
  label: string;
  kind: RecentKind;
}

function loadRecents(): Recent[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const arr = raw ? (JSON.parse(raw) as Recent[]) : [];
    return Array.isArray(arr) ? arr.filter((r) => r?.path && r?.kind) : [];
  } catch {
    return [];
  }
}

function classify(path: string, root: string | null): Recent | null {
  if (!root) return null;
  const r = root.replace(/\/+$/, "");
  if (!path.startsWith(r + "/")) return null;
  const parts = path.slice(r.length + 1).split("/").filter(Boolean);
  if (parts.length === 0) return null; // the root itself — Home covers it
  return {
    path,
    label: parts[parts.length - 1],
    kind: parts.length === 1 ? "artist" : "release",
  };
}

type SortKey = "name" | "size" | "modified" | "duration";
type SortDir = "asc" | "desc";
type Sort = { key: SortKey; dir: SortDir };

const DEFAULT_SORT: Sort = { key: "name", dir: "asc" };

function loadSort(): Sort {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (!raw) return DEFAULT_SORT;
    const parsed = JSON.parse(raw);
    const keyOk =
      parsed.key === "name" ||
      parsed.key === "size" ||
      parsed.key === "modified" ||
      parsed.key === "duration";
    const dirOk = parsed.dir === "asc" || parsed.dir === "desc";
    return keyOk && dirOk ? parsed : DEFAULT_SORT;
  } catch {
    return DEFAULT_SORT;
  }
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtModified(unixSec: number): string {
  if (!unixSec) return "—";
  const d = new Date(unixSec * 1000);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  }
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
  });
}

// Clip length from the filename convention "<stem>.<N>s.<ext>" (e.g.
// "Moog Dub.10s.flac" → 10). Instant, no probe — the clip + web trees always
// carry it; source tracks (no suffix) return null and fall back to the probe.
function clipSecsFromName(name: string): number | null {
  const m = name.match(/\.(\d+)s\.[^.]+$/);
  return m ? parseInt(m[1], 10) : null;
}

// A file's duration in seconds: the filename nominal first (instant + stable
// for sorting in the clip/web views), else the live-probed length from
// folderCoverage — the same header-read the Sample panel shows, and how source
// tracks (which carry no ".Ns." suffix) get a length at all.
function durationOf(
  f: AudioFile,
  coverage: Map<string, ClipCoverage>,
): number | null {
  return clipSecsFromName(f.name) ?? coverage.get(f.path)?.clipSecs ?? null;
}

// Sub-minute reads as "Ns" (a clip shows "10s"); longer as m:ss / h:mm:ss.
function fmtLen(secs: number): string {
  if (secs < 60) return `${Math.round(secs)}s`;
  const s = Math.round(secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// Three-column grid shared by header + rows so the headers line up with
// their values.
const GRID_CLS =
  "grid grid-cols-[1fr_4rem_4.5rem_4.5rem_5rem_auto] gap-3 items-center";
// Folder-mode grid: artist | release | leaf meter. The leaf meter doubles as
// the audio-presence cue — lit (green) leaves when the release holds audio,
// all-dim when it's a sampling gap — so no separate dot column is needed.
const FOLDER_GRID_CLS =
  "grid grid-cols-[1fr_1fr_3.5rem] gap-2 items-center";

// Split a folder rel ("Artist/Release[/Disc]") into artist + release columns.
function splitRel(rel: string): { artist: string; release: string } {
  const parts = rel.split("/");
  return {
    artist: parts[0] || rel,
    release: parts.slice(1).join("/"),
  };
}

export function FileBrowser({
  onSelect,
  selected,
  reloadKey,
  onListing,
  onDir,
  expanded = true,
  onToggleExpand,
  density = "slim",
}: FileBrowserProps) {
  const D = DENSITY[density];
  const [dir, setDir] = useState(() => localStorage.getItem(DIR_KEY) ?? "");
  // Source (music) + Web (AAC) roots — the two per-app quick-jump targets that
  // complement the manifest-derived Clips `home`. Shift-click their toolbar
  // buttons to re-point them.
  const [sourceRoot, setSourceRoot] = useState(
    () => localStorage.getItem(SRC_ROOT_KEY) ?? DEFAULT_SOURCE_ROOT,
  );
  const [webRoot, setWebRoot] = useState(
    () => localStorage.getItem(WEB_ROOT_KEY) ?? DEFAULT_WEB_ROOT,
  );
  const [files, setFiles] = useState<AudioFile[]>([]);
  // Folder mode: the loaded dir held no direct audio, so we list its leaf
  // folders (release-grain, artist/release columns + has-audio dot) instead of
  // a file list. Clicking a folder drills in to its files (flat mode).
  const [folderMode, setFolderMode] = useState(false);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [audioFilter, setAudioFilter] = useState<"all" | "has" | "none">("all");
  // Releases ndisc has published (relpaths under the library root). null = no
  // manifest exported — the filter is simply not offered, rather than offered
  // and matching nothing.
  const [released, setReleased] = useState<Set<string> | null>(null);
  const [releasedFilter, setReleasedFilter] = useState(false);
  // Home = the clip tree's root, from the suite roots manifest (not hardcoded).
  const [home, setHome] = useState<string | null>(null);
  // Every library in roots.json (music, music_mixes, …), each with its own clip
  // tree. Re-read on reload, so an edited roots.json needs no restart.
  const [manifestLibs, setManifestLibs] = useState<LibraryPair[]>([]);
  // Per-clip coverage for the OPEN folder — clip length ÷ resolved source
  // length, probed live on folder-open (header-only ffprobe, no scan). Keyed by
  // clip path; cached per folder so revisits are free.
  const [coverage, setCoverage] = useState<Map<string, ClipCoverage>>(new Map());
  const coverageCache = useRef<Map<string, ClipCoverage[]>>(new Map());
  const coverageDirRef = useRef("");
  const [recents, setRecents] = useState<Recent[]>(loadRecents);
  useEffect(() => {
    clipsRoot()
      .then((h) => {
        setHome(h);
        // Fresh install (nothing persisted) → land on the FLAC clips tree,
        // the default working set. A returning user keeps their last dir.
        if (!localStorage.getItem(DIR_KEY)) loadDir(h ?? DEFAULT_CLIPS_ROOT);
      })
      .catch(() => setHome(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const readLibraries = useCallback(() => {
    loadLibraries()
      .then((l) => {
        setMasterRoots(l.map((x) => x.source));
        setManifestLibs(l);
      })
      .catch(() => {}); // keep what we had: fewer masters would allow edits
  }, []);
  useEffect(readLibraries, [readLibraries]);
  // The one holding `home` is the main library, whose source folder is this
  // app's own setting (shift-click). Without a manifest it is the only one.
  const libs = useMemo<LibraryPair[]>(() => {
    const main = manifestLibs.find((l) => l.clips !== null && l.clips === home);
    const own = { name: main?.name ?? "library", source: sourceRoot, clips: home };
    return [
      own,
      ...manifestLibs.filter((l) => l !== main && l.source !== sourceRoot),
    ];
  }, [manifestLibs, home, sourceRoot]);
  useEffect(() => {
    releasedRels()
      .then((r) => setReleased(r ? new Set(r) : null))
      .catch(() => setReleased(null));
  }, []);

  // The clip tree mirrors the source tree, so a clip folder's rel IS the
  // release's rel — but walk UP as well, because a multi-disc release surfaces
  // its CD folders as the leaves ("Artist/Release/Disc 1") while the manifest
  // names the release ("Artist/Release").
  const inReleased = useCallback(
    (rel: string) => {
      if (!released) return false;
      let p = rel;
      while (p) {
        if (released.has(p)) return true;
        const i = p.lastIndexOf("/");
        if (i < 0) break;
        p = p.slice(0, i);
      }
      return false;
    },
    [released],
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<Sort>(loadSort);
  const [query, setQuery] = useState("");

  // Ref-pipe onListing so an unstable parent callback doesn't re-fire
  // the listing effect (or, in the worst case, cause an infinite loop).
  const onListingRef = useRef(onListing);
  onListingRef.current = onListing;
  const onDirRef = useRef(onDir);
  onDirRef.current = onDir;
  // loadDir is a plain function re-created each render, but it can be called
  // from effects that closed over an older one — read `home` through a ref so a
  // listing never classifies against a stale root.
  const clipRootsRef = useRef<(string | null)[]>([]);
  clipRootsRef.current = libs.map((l) => l.clips);

  async function loadDir(path: string) {
    if (!path) return;
    setLoading(true);
    setError(null);
    try {
      // Flat listing first; if the directory has no direct audio (e.g. the
      // user opened /data/music_clips at the artist level), fall back to its
      // leaf folders so the parent shows releases, not a flat clip dump.
      const items = await listAudioFiles(path);
      let folderList: FolderEntry[] = [];
      if (items.length === 0) {
        folderList = await listLeafFolders(path);
      }
      setFiles(items);
      setFolders(folderList);
      setFolderMode(folderList.length > 0);
      // Coverage bars for the open folder — probe clip + source durations live.
      // Fire-and-forget so the listing shows immediately; bars fill in when the
      // header-only ffprobe returns. Guard so a stale folder can't overwrite a
      // newer one that resolved first.
      coverageDirRef.current = path;
      if (items.length > 0) {
        const cached = coverageCache.current.get(path);
        if (cached) {
          setCoverage(new Map(cached.map((c) => [c.path, c])));
        } else {
          setCoverage(new Map());
          folderCoverage(path, webRoot)
            .then((rows) => {
              coverageCache.current.set(path, rows);
              if (coverageDirRef.current === path) {
                setCoverage(new Map(rows.map((c) => [c.path, c])));
              }
            })
            .catch(() => {});
        }
      } else {
        setCoverage(new Map());
      }
      setDir(path);
      localStorage.setItem(DIR_KEY, path);
      // Remember where we've been. Newest first, deduped by path — so
      // re-entering a folder promotes it rather than duplicating it.
      const rec = clipRootsRef.current.reduce<Recent | null>(
        (got, root) => got ?? classify(path, root),
        null,
      );
      if (rec) {
        setRecents((prev) => {
          const next = [rec, ...prev.filter((r) => r.path !== rec.path)].slice(
            0,
            RECENT_KEPT,
          );
          localStorage.setItem(RECENT_KEY, JSON.stringify(next));
          return next;
        });
      }
      onListingRef.current?.(items);
      onDirRef.current?.(path);
    } catch (e) {
      setError(String(e));
      setFiles([]);
      setFolders([]);
      setFolderMode(false);
      setCoverage(new Map());
    } finally {
      setLoading(false);
    }
  }

  // Auto-load on mount if a previous dir is remembered.
  useEffect(() => {
    if (dir) loadDir(dir);
    // run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist sort preference across sessions.
  useEffect(() => {
    localStorage.setItem(SORT_KEY, JSON.stringify(sort));
  }, [sort]);

  // Parent-triggered reload (e.g. after a trim writes a new file).
  useEffect(() => {
    if (!reloadKey || !dir) return;
    loadDir(dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  async function browse() {
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Choose samples folder",
      defaultPath: dir || undefined,
    });
    if (typeof picked === "string") loadDir(picked);
  }

  // Shift-click a root button → pick + persist that root, then jump to it.
  async function pickRoot(which: "source" | "web") {
    const cur = which === "source" ? sourceRoot : webRoot;
    const picked = await open({
      directory: true,
      multiple: false,
      title:
        which === "source"
          ? "Set the source library root"
          : "Set the web (AAC) clips root",
      defaultPath: cur || undefined,
    });
    if (typeof picked !== "string") return;
    if (which === "source") {
      setSourceRoot(picked);
      localStorage.setItem(SRC_ROOT_KEY, picked);
    } else {
      setWebRoot(picked);
      localStorage.setItem(WEB_ROOT_KEY, picked);
    }
    loadDir(picked);
  }

  // Every root, for prefix-matching the current dir.
  const rootBases = () =>
    [
      ...libs.flatMap((l) => [l.source, l.clips]),
      home ?? DEFAULT_CLIPS_ROOT,
      webRoot,
    ].filter(Boolean) as string[];

  // Is `dir` inside this root's tree? (`+ "/"` guards the music / music_clips /
  // music_clips_comp prefix overlap.) Drives the active-view highlight.
  const underRoot = (root: string | null) =>
    !!root && (dir === root || dir.startsWith(root + "/"));

  // Switch to `target` root but KEEP the current sub-path relative to whichever
  // root we're in — /data/music/214/Fuel Cells → 214/Fuel Cells under the target
  // tree. Falls back to the target root when that mirrored folder doesn't exist
  // yet (e.g. an album not sampled/compressed).
  async function switchRoot(target: string) {
    if (!target) return;
    const base = rootBases().find((b) => dir === b || dir.startsWith(b + "/"));
    const rel = base ? dir.slice(base.length).replace(/^\/+/, "") : "";
    const candidate = rel ? `${target}/${rel}` : target;
    const dest = (await pathExists(candidate).catch(() => false))
      ? candidate
      : target;
    loadDir(dest);
  }

  // The library being browsed: the one holding `dir`, else (a web copy, or a
  // folder outside them all) the main one. Source and Clips act on this one.
  const lib =
    libs.find((l) => underRoot(l.source) || underRoot(l.clips)) ?? libs[0];

  // Another library: its clips if clips are on show, else its originals. An
  // empty clip tree would look like a broken switch, so that opens originals.
  async function switchLibrary(to: LibraryPair) {
    if (to.clips && underRoot(lib.clips)) {
      const made = await listLeafFolders(to.clips).catch(() => []);
      if (made.length > 0) return loadDir(to.clips);
    }
    loadDir(to.source);
  }

  function toggleSort(key: SortKey) {
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" },
    );
  }

  const sortedFiles = useMemo(() => {
    const q = searchKey(query.trim());
    const arr = q ? files.filter((f) => matches(f.name, q)) : [...files];
    arr.sort((a, b) => {
      let v: number;
      if (sort.key === "name") {
        v = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      } else if (sort.key === "size") {
        v = a.size - b.size;
      } else if (sort.key === "duration") {
        const da = durationOf(a, coverage);
        const db = durationOf(b, coverage);
        // Unknown lengths (a source track not probed yet) sort last.
        v = da == null && db == null ? 0 : (da ?? Infinity) - (db ?? Infinity);
      } else {
        v = a.modified - b.modified;
      }
      return sort.dir === "asc" ? v : -v;
    });
    return arr;
  }, [files, sort, query, coverage]);

  // Folder-mode rows: filtered by the search box (on rel) and the has/no-audio
  // toggle. Already sorted by rel from the backend.
  const shownFolders = useMemo(() => {
    const q = searchKey(query.trim());
    return folders.filter((f) => {
      if (q && !matches(f.rel, q)) return false;
      if (audioFilter === "has" && f.audioCount === 0) return false;
      if (audioFilter === "none" && f.audioCount > 0) return false;
      if (releasedFilter && !inReleased(f.rel)) return false;
      return true;
    });
  }, [folders, query, audioFilter, releasedFilter, inReleased]);

  // Tally for the filter chips (over the search-filtered set).
  const folderTotals = useMemo(() => {
    const q = searchKey(query.trim());
    const base = q ? folders.filter((f) => matches(f.rel, q)) : folders;
    const has = base.filter((f) => f.audioCount > 0).length;
    return { all: base.length, has, none: base.length - has };
  }, [folders, query]);

  // Navigate up one directory level (used to climb back out of a drilled-in
  // release folder to the release/audit view).
  function goUp() {
    const parent = dir.replace(/\/+$/, "").replace(/\/[^/]*$/, "");
    if (parent) loadDir(parent);
  }

  // Which kind of suite tree this listing belongs to — drives the single
  // per-view type marker, so a glance says whether you're browsing (and about
  // to select from) source FLAC, 10s FLAC clips, or AAC web copies. null when
  // the dir sits outside every root. The `+ "/"` in underRoot guards the
  // music / music_clips / music_clips_comp prefix overlap.
  const viewType: "source" | "clip" | "web" | null = underRoot(lib.source)
    ? "source"
    : underRoot(lib.clips)
      ? "clip"
      : underRoot(webRoot)
        ? "web"
        : null;
  const filterActive = query.trim().length > 0;
  const noMatches =
    filterActive && !folderMode && sortedFiles.length === 0;

  return (
    <Section
      title="Library"
      icon={<FolderOpen size={16} />}
      onTitleClick={onToggleExpand}
      elastic={expanded}
      className={cn(
        "border-digital/30",
        // Collapsed, the Library still stretches to fill the row height
        // (via the grid's items-stretch) so it matches the full-height
        // Sample/Publish flanks instead of leaving dead space beneath a
        // short box. min-h-[5rem] is just a floor for a very short row.
        !expanded && "min-h-[5rem]",
        D.section,
      )}
    >
      {!expanded ? (
        <p
          className="text-xs text-digital truncate font-mono"
          title={dir || ""}
        >
          {dir
            ? folderMode
              ? `${dir} · ${folders.length} release${folders.length === 1 ? "" : "s"}`
              : `${dir} · ${files.length} file${files.length === 1 ? "" : "s"}`
            : "no directory loaded"}
        </p>
      ) : (
        <>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={dir}
          onChange={(e) => setDir(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && loadDir(dir)}
          placeholder="/path/to/samples"
          className={cn(
            "flex-1 rounded-md bg-surface text-fg",
            "placeholder:text-muted outline-none border border-transparent",
            "focus:border-accent/50",
            D.control,
          )}
          spellCheck={false}
        />
        <button
          onClick={goUp}
          disabled={loading || !dir}
          className={cn(
            "rounded-md bg-surface hover:bg-surfaceHover",
            "text-fg disabled:opacity-50 disabled:cursor-not-allowed",
            "flex items-center",
            D.control,
          )}
          title="Up one folder"
          aria-label="Up one folder"
        >
          <FolderInput size={14} className="-scale-y-100" />
        </button>
        {/* Which library: only with more than one in roots.json. */}
        {libs.length > 1 && (
          <div className="flex gap-0.5" role="group" aria-label="Library">
            {libs.map((l) => (
              <button
                key={l.source}
                onClick={() => switchLibrary(l)}
                disabled={loading}
                aria-pressed={l === lib}
                title={`${l.source}${l.clips ? ` · clips in ${l.clips}` : ""}`}
                className={cn(
                  "rounded-md max-w-[8rem] truncate disabled:opacity-50",
                  l === lib
                    ? "bg-accent text-bg"
                    : "bg-surface hover:bg-surfaceHover text-fg",
                  D.control,
                )}
              >
                {l.name}
              </button>
            ))}
          </div>
        )}
        {/* Root switcher — two quick-jumps (Source · Clips) within that library,
            acting on the path field to their left. Clips is the manifest home (source resolution +
            coverage read from it); Source is a per-app root (shift-click to
            re-point). The web (AAC) tree is no longer a browse target — it's
            surfaced as a per-row "web copy exists" chip in the clip view instead.
            The active view is inverted so the current tree reads at a glance. */}
        <div className="flex gap-0.5">
          <button
            onClick={(e) =>
              (e.shiftKey && lib === libs[0]
                ? pickRoot("source")
                : switchRoot(lib.source))
            }
            disabled={loading || !lib.source}
            className={cn(
              "rounded-md flex items-center",
              "disabled:opacity-50 disabled:cursor-not-allowed",
              underRoot(lib.source)
                ? "bg-accent text-bg"
                : "bg-surface hover:bg-surfaceHover text-fg",
              D.control,
            )}
            title={
              `Source library (${lib.source}) — keeps sub-path · ` +
              (lib === libs[0] ? "shift-click to set" : "set in roots.json")
            }
            aria-label="Source library root"
          >
            <DiscIcon size={14} />
          </button>
          <button
            onClick={() => lib.clips && switchRoot(lib.clips)}
            disabled={loading || !lib.clips}
            className={cn(
              "rounded-md flex items-center",
              "disabled:opacity-50 disabled:cursor-not-allowed",
              underRoot(lib.clips)
                ? "bg-accent text-bg"
                : "bg-surface hover:bg-surfaceHover text-fg",
              D.control,
            )}
            title={
              lib.clips
                ? `Clips — the FLAC clip tree root (${lib.clips}) — keeps sub-path`
                : "No clips root in the suite roots manifest"
            }
            aria-label="Clips — clip tree root"
          >
            <SamplerIcon size={14} />
          </button>
        </div>
        <button
          onClick={browse}
          disabled={loading}
          className={cn(
            "rounded-md bg-surface hover:bg-surfaceHover",
            "text-fg disabled:opacity-50 disabled:cursor-not-allowed",
            "flex items-center gap-1.5",
            D.control,
          )}
          title="Browse for folder"
        >
          <FolderOpen size={14} />
          Browse
        </button>
        <button
          onClick={() => {
            readLibraries();
            loadDir(dir);
          }}
          disabled={loading || !dir}
          className={cn(
            "rounded-md bg-surface hover:bg-surfaceHover",
            "text-fg disabled:opacity-50 disabled:cursor-not-allowed",
            "flex items-center",
            D.control,
          )}
          title="Reload"
          aria-label="Reload"
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      {error && (
        <p className="mt-2 text-xs text-alert font-mono break-all">{error}</p>
      )}

      {/* In-listing search — case-insensitive substring on filename. */}
      <div className="relative mt-2">
        <Search
          size={12}
          className="absolute left-2 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            folderMode
              ? `Filter ${folders.length} releases…`
              : files.length > 0
                ? `Filter ${files.length} files…`
                : "Filter files…"
          }
          aria-label="Filter library"
          spellCheck={false}
          disabled={files.length === 0 && folders.length === 0}
          className="w-full pl-7 pr-7 py-1.5 rounded-md bg-surface text-fg text-xs
                     placeholder:text-muted outline-none border border-transparent
                     focus:border-accent/50 disabled:opacity-50"
        />
        {filterActive && (
          <button
            onClick={() => setQuery("")}
            title="Clear filter"
            aria-label="Clear filter"
            className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-alert"
          >
            <X size={11} />
          </button>
        )}
      </div>

      {/* Where you've been. Two artists and two releases — enough to pivot
          between the pair you're actually working across, without the strip
          competing with the list it exists to serve. Artists are digital-tinted
          (the Library's own colour), releases accent. */}
      {(() => {
        const artists = recents
          .filter((r) => r.kind === "artist")
          .slice(0, RECENT_SHOWN);
        const releases = recents
          .filter((r) => r.kind === "release")
          .slice(0, RECENT_SHOWN);
        if (!artists.length && !releases.length) return null;
        const chip = (r: Recent, tone: string) => (
          <button
            key={r.path}
            onClick={() => loadDir(r.path)}
            disabled={loading || dir === r.path}
            title={r.path}
            className={cn(
              "px-1.5 py-0.5 rounded max-w-[10rem] truncate transition-colors",
              "disabled:opacity-40 disabled:cursor-default",
              tone,
            )}
          >
            {r.label}
          </button>
        );
        return (
          <div className="flex items-center gap-1.5 text-[10px] font-mono flex-wrap">
            {artists.length > 0 && (
              <>
                <span className="text-muted/70 uppercase tracking-wide">artists</span>
                {artists.map((r) =>
                  chip(r, "bg-digital/15 text-digital hover:bg-digital/25"),
                )}
              </>
            )}
            {releases.length > 0 && (
              <>
                <span className="text-muted/70 uppercase tracking-wide ml-1">
                  releases
                </span>
                {releases.map((r) =>
                  chip(r, "bg-accent/15 text-accent hover:bg-accent/25"),
                )}
              </>
            )}
          </div>
        );
      })()}

      {/* Folder-mode audio filter — a single cycling leaf toggle, the same
          control ndisc.tree uses: off → has audio (green) → no audio /
          sampling gaps (purple) → off. */}
      {folderMode && (
        <div className="mt-2 flex items-center gap-2 text-[10px]">
          {(() => {
            const next = { all: "has", has: "none", none: "all" } as const;
            const STATE = {
              all: {
                cls: "bg-surface text-muted hover:text-fg",
                title: `All ${folderTotals.all} releases. Click to show only releases with audio.`,
                label: "all releases",
              },
              has: {
                cls: "bg-accent text-bg",
                title: `${folderTotals.has} releases with audio. Click to show only sampling gaps.`,
                label: "with audio",
              },
              none: {
                cls: "bg-mauve text-bg",
                title: `${folderTotals.none} sampling gaps (no audio). Click to clear.`,
                label: "sampling gaps",
              },
            };
            const s = STATE[audioFilter];
            return (
              <>
                <button
                  type="button"
                  onClick={() => setAudioFilter(next[audioFilter])}
                  aria-pressed={audioFilter !== "all"}
                  aria-label="Audio filter"
                  title={s.title}
                  className={cn(
                    "flex items-center justify-center h-7 w-7 rounded-md transition-colors",
                    s.cls,
                  )}
                >
                  <LeafIcon size={18} className="rotate-[10deg]" />
                </button>
                <span className="text-muted">{s.label}</span>
              </>
            );
          })()}

          {/* ndisc-released scope. Only rendered when a manifest exists — a
              control that silently matches nothing is worse than no control.
              This is read-only awareness of ndisc's discography; nsmpl records
              no publish state of its own. */}
          {released && (
            <button
              type="button"
              onClick={() => setReleasedFilter((v) => !v)}
              aria-pressed={releasedFilter}
              title={
                releasedFilter
                  ? `Showing only clips inside the ${released.size.toLocaleString()} releases ndisc has published to Nostr (kind:31237). Click to clear.`
                  : `Show only clips inside the ${released.size.toLocaleString()} releases ndisc has published to Nostr (kind:31237).`
              }
              className={cn(
                "ml-auto flex items-center gap-1 h-7 px-2 rounded-md transition-colors",
                releasedFilter
                  ? "bg-mauve/20 text-mauve"
                  : "bg-surface text-muted hover:text-fg",
              )}
            >
              <Radio size={12} />
              released
            </button>
          )}
        </div>
      )}

      {/* Fills the section's elastic children area. The old max-h-[20rem]
          capped the list at ~10 rows no matter how much height was available —
          which is exactly what made browsing a 2,455-folder clip tree painful.
          It now grows to the section, and the list scrolls inside. */}
      <div className="mt-1 rounded-md bg-bg/50 overflow-hidden flex flex-col flex-1 min-h-[10rem]">
        <div
          className={cn(
            folderMode ? FOLDER_GRID_CLS : GRID_CLS,
            "px-3 py-1 text-[10px] uppercase tracking-wide text-muted",
            "border-b border-surface/60",
          )}
        >
          {folderMode ? (
            <>
              <span>artist</span>
              <span>release</span>
              <span className="flex justify-end">
                <LeafIcon size={11} className="rotate-[10deg]" />
              </span>
            </>
          ) : (
            <>
              <SortHeader
                label="name"
                k="name"
                sort={sort}
                onToggle={toggleSort}
              />
              <SortHeader
                label="length"
                k="duration"
                sort={sort}
                onToggle={toggleSort}
                align="right"
              />
              <SortHeader
                label="size"
                k="size"
                sort={sort}
                onToggle={toggleSort}
                align="right"
              />
              <SortHeader
                label="modified"
                k="modified"
                sort={sort}
                onToggle={toggleSort}
                align="right"
              />
              <span
                className="flex items-center"
                title="clip coverage of this folder"
              >
                <CoverageBar rows={[...coverage.values()]} />
              </span>
              {/* Column header names the current view's type; in the clip view
                  a dim Globe labels the per-row "web copy exists" chip. */}
              {viewType ? (
                <span className="flex items-center justify-end gap-1.5">
                  <ViewMarker type={viewType} showLabel />
                  {viewType === "clip" && (
                    <Globe size={11} className="text-muted/40" />
                  )}
                </span>
              ) : (
                <span />
              )}
            </>
          )}
        </div>

        <ul className="flex-1 min-h-0 overflow-auto divide-y divide-surface/60">
          {folderMode ? (
            <>
              {shownFolders.length === 0 && !loading && !error && (
                <li className="px-3 py-3 text-muted text-xs">
                  No releases match.
                </li>
              )}
              {shownFolders.map((fld) => {
                const { artist, release } = splitRel(fld.rel);
                const hasAudio = fld.audioCount > 0;
                // A video-only folder isn't a sampling "gap" — don't dim it.
                const hasMedia = hasAudio || fld.videoCount > 0;
                return (
                  <li
                    key={fld.path}
                    onClick={() => loadDir(fld.path)}
                    className={cn(
                      FOLDER_GRID_CLS,
                      "px-3 py-1 text-xs font-mono cursor-pointer hover:bg-surface/40",
                      !hasMedia && "text-muted",
                    )}
                    title={
                      `${fld.path} · ${fld.audioCount} audio file${fld.audioCount === 1 ? "" : "s"}` +
                      (fld.videoCount > 0
                        ? ` · ${fld.videoCount} video file${fld.videoCount === 1 ? "" : "s"}`
                        : "")
                    }
                  >
                    <span className="truncate text-muted">{artist}</span>
                    <span className="truncate">{release}</span>
                    <span className="shrink-0 flex items-center justify-end gap-1.5">
                      {fld.videoCount > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 text-mauve/60"
                          title={`${fld.videoCount} video file${fld.videoCount === 1 ? "" : "s"}`}
                        >
                          <Film size={11} className="shrink-0" />
                          {fld.videoCount > 1 && (
                            <span className="text-[10px]">{fld.videoCount}</span>
                          )}
                        </span>
                      )}
                      <LeafDots
                        n={fld.audioCount}
                        unit="audio file"
                        maxCols={8}
                        maxRows={4}
                      />
                      {/* Disc count — a numbered circle for multi-disc releases
                          (CD1/CD2/… collapsed), matching ndisc: circle = disc
                          count, distinct from the per-file dots. Single-disc
                          releases stay unmarked. */}
                      {fld.discCount > 1 && (
                        <CountBadge
                          value={fld.discCount}
                          title={`${fld.discCount} discs`}
                          shapeClassName="rounded-full"
                          colorClassName="bg-medium text-bg"
                        />
                      )}
                    </span>
                  </li>
                );
              })}
            </>
          ) : (
            <>
              {sortedFiles.length === 0 && !loading && !error && (
                <li className="px-3 py-3 text-muted text-xs">
                  {files.length === 0
                    ? "No directory loaded. Click Browse, or type a path and press Enter."
                    : noMatches
                      ? `No files match “${query.trim()}”.`
                      : "No files."}
                </li>
              )}
              {sortedFiles.map((f) => {
                const dur = durationOf(f, coverage);
                const web = coverage.get(f.path)?.webExists ?? false;
                return (
                <li
                  key={f.path}
                  onClick={() => onSelect?.(f)}
                  className={cn(
                    GRID_CLS,
                    "px-3 py-1 text-xs font-mono cursor-pointer",
                    "hover:bg-surface/40",
                    selected?.path === f.path && "bg-surface/70 text-accent",
                  )}
                  title={f.isVideo ? `${f.path} · video` : f.path}
                >
                  <span className="truncate inline-flex items-center gap-1.5 min-w-0">
                    {f.isVideo && (
                      <Film
                        size={11}
                        className="shrink-0 text-mauve/60"
                        aria-label="video"
                      />
                    )}
                    <span className="truncate">{f.name}</span>
                  </span>
                  <span className="text-muted text-right shrink-0 tabular-nums">
                    {dur != null ? fmtLen(dur) : "—"}
                  </span>
                  <span className="text-muted text-right shrink-0">
                    {fmtSize(f.size)}
                  </span>
                  <span className="text-muted text-right shrink-0">
                    {fmtModified(f.modified)}
                  </span>
                  <ClipBar cov={coverage.get(f.path)} />
                  {viewType ? (
                    <span className="flex items-center justify-end gap-1.5 shrink-0">
                      <ViewMarker type={viewType} />
                      {/* AAC web-copy presence — surfaced here instead of a
                          separate web browse view (the tree is a FLAC mirror). */}
                      {viewType === "clip" && (
                        <span
                          title={`AAC web copy — ${web ? "present" : "absent"}`}
                          className={cn(
                            "inline-flex",
                            web ? "text-web" : "text-muted/30",
                          )}
                        >
                          <Globe size={12} />
                        </span>
                      )}
                    </span>
                  ) : (
                    <span />
                  )}
                </li>
                );
              })}
            </>
          )}
        </ul>
      </div>
        </>
      )}
    </Section>
  );
}

// The three library views and their type marks. Source keeps the Music icon;
// the clip view marks with a plain suite dot (the neutral --c-medium mark used
// for leaf/coverage dots across the suite — off-white in mono, green in colour);
// The web copy keeps its stable identity — the --c-web blue + Globe icon set in ntree.
const VIEW_MARK: Record<
  "source" | "clip" | "web",
  { Icon?: LucideIcon; cls: string; label: string; short: string }
> = {
  source: { Icon: Music, cls: "text-medium", label: "source audio", short: "source" },
  clip: { cls: "text-medium", label: "10s FLAC clip", short: "clip" },
  web: { Icon: Globe, cls: "text-web", label: "AAC web copy", short: "aac" },
};

// A single per-view type marker: which of the three trees this listing belongs
// to. Distributed one-per-view (not three-per-row) so the indicator says what
// you're browsing and about to select. `showLabel` names it in the header. An
// entry with no Icon (the clip view) renders as the neutral suite dot.
function ViewMarker({
  type,
  showLabel,
}: {
  type: "source" | "clip" | "web";
  showLabel?: boolean;
}) {
  const M = VIEW_MARK[type];
  const Icon = M.Icon;
  return (
    <span
      className={cn("flex items-center justify-end gap-1", M.cls)}
      title={M.label}
    >
      {Icon ? (
        <Icon size={showLabel ? 11 : 12} />
      ) : (
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-current" />
      )}
      {showLabel && M.short}
    </span>
  );
}

// Custom suite glyphs for the Library root switcher, monochrome / currentColor
// so they theme + invert with the button state (unlike the source SVGs' baked
// colours). DiscIcon = the Source tree (a record you sample from); SamplerIcon =
// the Clip tree (the sample device). SamplerIcon is a distilled MPC — the master
// art's 7 pads + fader don't survive a 14px button, so it's body + screen + a
// 2×3 pad grid.
function DiscIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 400 400"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="200" cy="200" r="192" fill="currentColor" />
      <circle cx="200" cy="200" r="62" fill="currentColor" opacity="0.3" />
      <circle cx="200" cy="200" r="14" fill="currentColor" />
    </svg>
  );
}

function SamplerIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="3"
        y="2.5"
        width="18"
        height="19"
        rx="2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <rect x="6" y="5" width="12" height="3.4" rx="1" />
      <rect x="6" y="11" width="3.2" height="3.2" rx="0.7" />
      <rect x="10.4" y="11" width="3.2" height="3.2" rx="0.7" />
      <rect x="14.8" y="11" width="3.2" height="3.2" rx="0.7" />
      <rect x="6" y="15.4" width="3.2" height="3.2" rx="0.7" />
      <rect x="10.4" y="15.4" width="3.2" height="3.2" rx="0.7" />
      <rect x="14.8" y="15.4" width="3.2" height="3.2" rx="0.7" />
    </svg>
  );
}

function SortHeader({
  label,
  k,
  sort,
  onToggle,
  align = "left",
}: {
  label: string;
  k: SortKey;
  sort: Sort;
  onToggle: (k: SortKey) => void;
  align?: "left" | "right";
}) {
  const active = sort.key === k;
  return (
    <button
      type="button"
      onClick={() => onToggle(k)}
      title={`Sort by ${label}`}
      className={cn(
        "inline-flex items-center gap-0.5 hover:text-fg transition-colors",
        align === "right" ? "justify-end" : "justify-start",
        active && "text-accent",
      )}
    >
      <span>{label}</span>
      {active &&
        (sort.dir === "asc" ? (
          <ChevronUp size={10} />
        ) : (
          <ChevronDown size={10} />
        ))}
    </button>
  );
}
