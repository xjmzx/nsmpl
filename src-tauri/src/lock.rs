// Publishing is refused for anything made from a release ndisc has locked.
//
// ndisc owns the locks and writes them to `catalogue.json` (version 2 and up);
// this only reads them. ntree has the same check for its clips. The rule is the
// suite's: ndisc's SUITE.md, "One writer per shared file".
//
// Known by folder alone, so an edited or renamed clip is still covered while it
// stays in the clip tree. A file saved anywhere else has no link back to a
// release, and is not held.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::{load_roots_manifest, suite_shared_dir, RootsManifest};

#[derive(Deserialize)]
struct Release {
    #[serde(default)]
    artist: String,
    #[serde(default)]
    title: String,
    dir: String,
    #[serde(default)]
    locked: bool,
}

#[derive(Deserialize, Default)]
struct Catalogue {
    /// A version-1 file says nothing about locks.
    #[serde(default)]
    version: u32,
    #[serde(default)]
    releases: Vec<Release>,
}

/// `Ok(None)` when there is no catalogue: ndisc has never run here.
fn load_catalogue() -> Result<Option<Catalogue>, String> {
    let Some(p) = suite_shared_dir().map(|d| d.join("catalogue.json")) else {
        return Ok(None);
    };
    let raw = match std::fs::read_to_string(&p) {
        Ok(raw) => raw,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    serde_json::from_str(&raw).map(Some).map_err(|e| e.to_string())
}

/// The root `path` is under, by the deepest match, and the path within it.
fn root_of<'a>(m: &'a RootsManifest, path: &Path) -> Option<(&'a str, PathBuf)> {
    m.roots
        .iter()
        .flat_map(|(name, e)| e.paths.iter().map(move |p| (name, Path::new(p.trim()))))
        .filter(|(_, p)| !p.as_os_str().is_empty())
        .filter_map(|(name, p)| Some((name, p, path.strip_prefix(p).ok()?)))
        .max_by_key(|(_, p, _)| p.components().count())
        .map(|(name, _, rel)| (name.as_str(), rel.to_path_buf()))
}

/// Where `path` would be in the library itself: a clip, or a web copy of one,
/// is traced back through `mirrorOf`; anything else is where it is.
fn library_paths(m: &RootsManifest, path: &Path, web_root: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![path.to_path_buf()];
    // The web tree mirrors a clip tree but is nsmpl's own setting, so roots.json
    // may not name it. `<clips>_comp` says which one; any other name could be
    // any of them.
    let web = web_root.filter(|_| root_of(m, path).is_none());
    if let Some((web, rel)) = web.and_then(|w| Some((w, path.strip_prefix(w).ok()?))) {
        let clips = |p: &&Path| Path::new(&format!("{}_comp", p.display())) == web;
        let trees: Vec<&Path> = m
            .roots
            .values()
            .filter(|e| e.mirror_of.is_some())
            .flat_map(|e| e.paths.iter().map(|p| Path::new(p.trim())))
            .collect();
        let named: Vec<&Path> = trees.iter().copied().filter(|p| clips(p)).collect();
        paths = if named.is_empty() { trees } else { named }.iter().map(|p| p.join(rel)).collect();
    }
    // Library ← clips ← web copies: two steps, with room to spare.
    for _ in 0..4 {
        paths = paths
            .into_iter()
            .flat_map(|p| {
                let up = root_of(m, &p).and_then(|(name, rel)| {
                    let source = m.roots.get(m.roots.get(name)?.mirror_of.as_ref()?)?;
                    Some(source.paths.iter().map(|s| Path::new(s.trim()).join(&rel)).collect())
                });
                up.unwrap_or_else(|| vec![p])
            })
            .collect();
    }
    paths
}

/// Why `path` must not be published, or None.
fn block_from(
    path: &Path,
    web_root: Option<&Path>,
    catalogue: &Catalogue,
    m: &RootsManifest,
) -> Option<String> {
    let releases: &[Release] = if catalogue.version >= 2 { &catalogue.releases } else { &[] };
    let by_dir: BTreeMap<&Path, &Release> =
        releases.iter().map(|r| (Path::new(&r.dir), r)).collect();
    let paths = library_paths(m, path, web_root);
    // Climb: a multi-disc release keeps its tracks in <release>/CD1.
    let found: Vec<&Release> = paths
        .iter()
        .filter_map(|p| p.ancestors().skip(1).find_map(|d| by_dir.get(d).copied()))
        .collect();
    if !found.is_empty() {
        let r = found.into_iter().find(|r| r.locked)?;
        return Some(format!("{} — {} is in a locked collection in ndisc", r.artist, r.title));
    }
    // Not catalogued yet: ndisc will file it into a collection, and creates that
    // collection locked.
    paths.iter().find_map(|p| {
        let (name, _) = root_of(m, p)?;
        let c = m.roots[name].collection.as_deref().map(str::trim).filter(|c| !c.is_empty())?;
        Some(format!("it is from {name}, which ndisc files into {c}; rescan in ndisc first"))
    })
}

/// Why this file must not be published, or None. A catalogue that is there but
/// can't be read holds everything back: its locks are unknown, not absent.
#[tauri::command]
pub async fn publish_block(path: String, web_root: Option<String>) -> Option<String> {
    let catalogue = match load_catalogue() {
        Ok(c) => c.unwrap_or_default(),
        Err(e) => return Some(format!("ndisc's list of locked releases can't be read ({e})")),
    };
    let roots = load_roots_manifest().unwrap_or(RootsManifest { roots: BTreeMap::new() });
    let web = web_root.filter(|w| !w.trim().is_empty());
    block_from(Path::new(&path), web.as_deref().map(Path::new), &catalogue, &roots)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOTS: &str = r#"{"roots":{
        "music":       {"type":"source","paths":["/d/music"]},
        "music_clips": {"type":"output","paths":["/d/music_clips"],"mirrorOf":"music"},
        "music_mixes": {"type":"source","paths":["/d/music_mixes"],"collection":"Mixes"},
        "music_mixes_clips": {"type":"output","paths":["/d/music_mixes_clips"],"mirrorOf":"music_mixes"}
    }}"#;
    const CATALOGUE: &str = r#"{"version":2,"releases":[
        {"artist":"FSOL","title":"Archive","dir":"/d/music/FSOL/Archive","locked":true},
        {"artist":"FSOL","title":"Lifeforms","dir":"/d/music/FSOL/Lifeforms"},
        {"artist":"FSOL","title":"1994","dir":"/d/music_mixes/FSOL/1994","locked":true},
        {"artist":"SDEM","title":"Live","dir":"/d/music_mixes/SDEM/Live"}
    ]}"#;

    fn blocked(path: &str) -> bool {
        blocked_with(path, CATALOGUE)
    }
    fn blocked_with(path: &str, catalogue: &str) -> bool {
        block_from(
            Path::new(path),
            Some(Path::new("/d/music_clips_comp")),
            &serde_json::from_str(catalogue).unwrap(),
            &serde_json::from_str(ROOTS).unwrap(),
        )
        .is_some()
    }

    #[test]
    fn a_locked_release_holds_its_tracks_clips_and_web_copies() {
        assert!(blocked("/d/music/FSOL/Archive/01.flac"));
        assert!(blocked("/d/music/FSOL/Archive/CD1/01.flac"));
        assert!(blocked("/d/music_clips/FSOL/Archive/01.10s.flac"));
        assert!(blocked("/d/music_clips/FSOL/Archive/my edit.wav"), "renamed");
        assert!(blocked("/d/music_clips_comp/FSOL/Archive/01.10s.m4a"));
        assert!(blocked("/d/music_mixes_clips/FSOL/1994/a.10s.flac"));
    }

    #[test]
    fn everything_else_is_publishable() {
        assert!(!blocked("/d/music/FSOL/Lifeforms/01.flac"));
        assert!(!blocked("/d/music_clips/FSOL/Lifeforms/01.10s.flac"));
        assert!(!blocked("/d/music_mixes/SDEM/Live/a.mp3"), "taken out of Mixes");
        assert!(!blocked("/d/music/New/Album/01.flac"), "not catalogued, no filing root");
        assert!(!blocked("/d/samples/kick.wav"));
        assert!(!blocked("/d/music/FSOL/Archive 2/01.flac"), "a longer name is another folder");
    }

    #[test]
    fn a_web_copy_is_traced_to_its_own_clip_tree() {
        assert!(!blocked("/d/music_clips_comp/FSOL/Lifeforms/01.10s.m4a"));
        assert!(!blocked("/d/music_clips_comp/New/Album/01.10s.m4a"));
        // A web folder named otherwise: any tree could be the one, so a lock in
        // either holds it.
        let other = |rel: &str| {
            block_from(
                &Path::new("/web").join(rel),
                Some(Path::new("/web")),
                &serde_json::from_str(CATALOGUE).unwrap(),
                &serde_json::from_str(ROOTS).unwrap(),
            )
            .is_some()
        };
        assert!(other("FSOL/Archive/01.10s.m4a") && other("FSOL/1994/a.10s.m4a"));
        assert!(!other("FSOL/Lifeforms/01.10s.m4a"));
    }

    #[test]
    fn a_new_mix_is_held_until_ndisc_has_seen_it() {
        assert!(blocked("/d/music_mixes/New/Mix/a.mp3"));
        assert!(blocked("/d/music_mixes_clips/New/Mix/a.10s.flac"));
    }

    #[test]
    fn a_catalogue_without_lock_flags_is_not_read_as_unlocked() {
        let old = r#"{"version":1,"releases":[{"dir":"/d/music_mixes/SDEM/Live"}]}"#;
        assert!(blocked_with("/d/music_mixes/SDEM/Live/a.mp3", old));
    }
}
