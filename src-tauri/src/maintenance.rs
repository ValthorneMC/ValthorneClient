//! Keeping the installed instance healthy: what an upgrade leaves behind, damaged
//! files, and the folders players ask for. Worlds, options, screenshots, resource
//! packs, shaders and `mods/` are never touched.

use sha1::{Digest, Sha1};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn version_json(instance_dir: &Path, id: &str) -> Option<serde_json::Value> {
    read_json(&instance_dir.join("versions").join(id).join(format!("{id}.json")))
}

/// Library paths a version profile needs, in Mojang's and in Fabric's format.
fn referenced_libraries(profile: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    for library in profile["libraries"].as_array().into_iter().flatten() {
        let downloads = &library["downloads"];
        if let Some(path) = downloads["artifact"]["path"].as_str() {
            paths.push(path.to_string());
        }
        for classifier in downloads["classifiers"].as_object().into_iter().flat_map(|c| c.values()) {
            paths.extend(classifier["path"].as_str().map(str::to_string));
        }
        if downloads.is_null() {
            paths.extend(library["name"].as_str().and_then(|name| crate::launcher::maven_to_path(name).ok()));
        }
    }
    paths
}

fn remove_counting(path: &Path, removed: &mut u64) {
    if std::fs::remove_file(path).is_ok() {
        *removed += 1;
    }
}

/// Removes versions, libraries and assets the current game no longer uses. Does
/// nothing unless it can read every profile it has to keep. Returns files removed.
pub(crate) fn cleanup_old_versions(instance_dir: &Path, minecraft: &str, fabric_id: Option<&str>) -> u64 {
    let Some(vanilla) = version_json(instance_dir, minecraft) else { return 0 };
    let mut keep_versions = vec![minecraft.to_string()];
    let mut libraries = referenced_libraries(&vanilla);
    if libraries.is_empty() {
        return 0;
    }
    if let Some(id) = fabric_id {
        let Some(fabric) = version_json(instance_dir, id) else { return 0 };
        libraries.extend(referenced_libraries(&fabric));
        keep_versions.push(id.to_string());
    }

    let mut removed = 0;
    let mut outdated = false;
    for entry in std::fs::read_dir(instance_dir.join("versions")).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if entry.path().is_dir() && !keep_versions.contains(&name) {
            outdated |= std::fs::remove_dir_all(entry.path()).is_ok();
        }
    }
    if outdated {
        // Extracted again on the next start, for the new version
        let _ = std::fs::remove_dir_all(instance_dir.join("natives"));
        let _ = std::fs::remove_dir_all(instance_dir.join(".fabric"));
    }

    let libraries_dir = instance_dir.join("libraries");
    let keep: HashSet<PathBuf> = libraries.iter().map(|path| libraries_dir.join(path)).collect();
    let store = crate::dist::mods_store_dir(instance_dir);
    for entry in walkdir::WalkDir::new(&libraries_dir).contents_first(true).into_iter().flatten() {
        let path = entry.path();
        if path.starts_with(&store) {
            continue;
        }
        if entry.file_type().is_dir() {
            if entry.depth() > 0 {
                let _ = std::fs::remove_dir(path); // only succeeds when empty
            }
        } else if path.extension().is_some_and(|e| e == "jar") && !keep.contains(path) {
            remove_counting(path, &mut removed);
        }
    }

    cleanup_assets(instance_dir, &vanilla, &mut removed);
    removed + u64::from(outdated)
}

fn cleanup_assets(instance_dir: &Path, vanilla: &serde_json::Value, removed: &mut u64) {
    let Some(id) = vanilla["assetIndex"]["id"].as_str() else { return };
    let indexes = instance_dir.join("assets").join("indexes");
    let current = indexes.join(format!("{id}.json"));
    let Some(index) = read_json(&current) else { return };
    let used: HashSet<&str> = index["objects"].as_object().into_iter().flat_map(|o| o.values())
        .filter_map(|object| object["hash"].as_str())
        .collect();
    if used.is_empty() {
        return;
    }
    for entry in std::fs::read_dir(&indexes).into_iter().flatten().flatten() {
        if entry.path() != current {
            remove_counting(&entry.path(), removed);
        }
    }
    let objects = instance_dir.join("assets").join("objects");
    for entry in walkdir::WalkDir::new(objects).into_iter().flatten().filter(|e| e.file_type().is_file()) {
        if !entry.file_name().to_str().is_some_and(|name| used.contains(name)) {
            remove_counting(entry.path(), removed);
        }
    }
}

fn sha1_of_file(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha1::new();
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        match std::io::Read::read(&mut file, &mut buffer).ok()? {
            0 => return Some(crate::instances::hex_digest(hasher.finalize())),
            count => hasher.update(&buffer[..count]),
        }
    }
}

/// Deletes everything that does not match its published checksum, so the normal
/// preparation downloads it again. Launch only compares sizes for most of these.
/// Returns how many files were damaged.
pub(crate) fn purge_damaged(instance_dir: &Path, manifest: &crate::dist::Manifest) -> u64 {
    let mut damaged = 0;

    for file in manifest.files.iter().filter(|f| f.kind == "mod" && f.sha256.len() >= 2) {
        let path = crate::dist::mod_blob_path(instance_dir, &file.sha256);
        if path.exists() && crate::dist::sha256_of_file(&path).as_deref() != Some(file.sha256.as_str()) {
            remove_counting(&path, &mut damaged);
        }
    }

    let objects = instance_dir.join("assets").join("objects");
    for entry in walkdir::WalkDir::new(objects).into_iter().flatten().filter(|e| e.file_type().is_file()) {
        // An asset is named after the SHA-1 of its content
        if sha1_of_file(entry.path()).as_deref() != entry.file_name().to_str() {
            remove_counting(entry.path(), &mut damaged);
        }
    }

    let minecraft = &manifest.minecraft_version;
    let jar = instance_dir.join("versions").join(minecraft).join(format!("{minecraft}.jar"));
    let expected = version_json(instance_dir, minecraft)
        .and_then(|json| json["downloads"]["client"]["sha1"].as_str().map(str::to_string));
    if expected.is_some() && jar.exists() && sha1_of_file(&jar) != expected {
        remove_counting(&jar, &mut damaged);
    }

    // These carry no checksum worth trusting: rebuild them from scratch
    for entry in std::fs::read_dir(instance_dir.join("versions")).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with("fabric-loader-") {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
    for folder in ["natives", ".fabric", "assets/indexes", "libraries/net/fabricmc/fabric-loader"] {
        let _ = std::fs::remove_dir_all(instance_dir.join(folder));
    }

    damaged
}

/// Newest crash report written since `since`.
pub(crate) fn crash_report_since(instance_dir: &Path, since: std::time::SystemTime) -> Option<PathBuf> {
    std::fs::read_dir(instance_dir.join("crash-reports")).ok()?
        .flatten()
        .filter_map(|entry| Some((entry.metadata().ok()?.modified().ok()?, entry.path())))
        .filter(|(modified, _)| *modified >= since)
        .max_by_key(|(modified, _)| *modified)
        .map(|(_, path)| path)
}

fn open_in_system(path: &Path) -> Result<(), String> {
    let program = if cfg!(target_os = "windows") { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(program).arg(path).spawn().map(|_| ()).map_err(|e| format!("Failed to open {}: {e}", path.display()))
}

#[tauri::command]
pub async fn open_instance_folder(folder: String) -> Result<(), String> {
    if !["screenshots", "resourcepacks", "shaderpacks", "crash-reports"].contains(&folder.as_str()) {
        return Err("Unknown folder".to_string());
    }
    let path = crate::utils::valthorne_dir().join("valthorne").join(folder);
    tokio::fs::create_dir_all(&path).await.map_err(|e| e.to_string())?;
    open_in_system(&path)
}

/// Opens the report of a crash, or the game's last log when it left none.
#[tauri::command]
pub async fn open_crash_report(report: Option<String>) -> Result<(), String> {
    let instance = crate::utils::valthorne_dir().join("valthorne");
    let path = report
        .map(PathBuf::from)
        .filter(|path| path.starts_with(instance.join("crash-reports")) && path.is_file())
        .unwrap_or_else(|| instance.join("logs").join("latest.log"));
    open_in_system(&path)
}

#[derive(serde::Serialize)]
pub struct Versions {
    launcher: &'static str,
    pack: Option<String>,
    minecraft: Option<String>,
    fabric: Option<String>,
    java: Option<u8>,
}

#[tauri::command]
pub async fn installed_versions() -> Versions {
    let manifest = crate::dist::cached_manifest().await;
    let instance = crate::utils::valthorne_dir().join("valthorne");
    let java = match &manifest {
        Some(m) => Some(crate::java_install::required_java_version(&instance, &m.minecraft_version).await),
        None => None,
    };
    Versions {
        launcher: env!("CARGO_PKG_VERSION"),
        pack: manifest.as_ref().map(|m| m.version.clone()),
        minecraft: manifest.as_ref().map(|m| m.minecraft_version.clone()),
        fabric: manifest.and_then(|m| m.mod_loader).map(|loader| loader.version),
        java,
    }
}

/// The game's own bitmap font, so the preview's name tag matches it pixel for pixel.
#[tauri::command]
pub async fn get_minecraft_font() -> Result<Vec<u8>, String> {
    let versions = crate::utils::valthorne_dir().join("valthorne").join("versions");
    let version = crate::dist::cached_manifest().await.ok_or("No pack information yet")?.minecraft_version;
    tokio::task::spawn_blocking(move || {
        let jar = std::fs::File::open(versions.join(&version).join(format!("{version}.jar"))).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipArchive::new(jar).map_err(|e| e.to_string())?;
        let mut entry = archive.by_name("assets/minecraft/textures/font/ascii.png").map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut bytes).map_err(|e| e.to_string())?;
        Ok(bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str, contents: &str) {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    fn scratch() -> PathBuf {
        let root = std::env::temp_dir().join(format!("valthorne-care-{}", uuid::Uuid::new_v4()));
        write(&root, "versions/26.4/26.4.json", r#"{"assetIndex":{"id":"36"},"libraries":[{"downloads":{"artifact":{"path":"a/new.jar"}}}]}"#);
        write(&root, "versions/fabric-new/fabric-new.json", r#"{"libraries":[{"name":"net.fabricmc:loader:2"}]}"#);
        write(&root, "versions/26.1/26.1.json", "{}");
        write(&root, "libraries/a/new.jar", "keep");
        write(&root, "libraries/a/old.jar", "old");
        write(&root, "libraries/net/fabricmc/loader/2/loader-2.jar", "keep");
        write(&root, "libraries/valthorne/ab/abcd.jar", "pack mod");
        write(&root, "assets/indexes/36.json", r#"{"objects":{"x":{"hash":"aa11"}}}"#);
        write(&root, "assets/indexes/30.json", "{}");
        write(&root, "assets/objects/aa/aa11", "used");
        write(&root, "assets/objects/bb/bb22", "unused");
        for mine in ["saves/world/level.dat", "options.txt", "mods/mine.jar", "screenshots/1.png", "resourcepacks/p.zip"] {
            write(&root, mine, "player");
        }
        root
    }

    #[test]
    fn an_upgrade_removes_what_the_old_version_used_and_nothing_of_the_players() {
        let root = scratch();
        assert!(cleanup_old_versions(&root, "26.4", Some("fabric-new")) > 0);
        for gone in ["versions/26.1", "libraries/a/old.jar", "assets/indexes/30.json", "assets/objects/bb/bb22"] {
            assert!(!root.join(gone).exists(), "{gone} should be gone");
        }
        for kept in [
            "versions/26.4/26.4.json", "versions/fabric-new/fabric-new.json", "libraries/a/new.jar",
            "libraries/net/fabricmc/loader/2/loader-2.jar", "libraries/valthorne/ab/abcd.jar",
            "assets/indexes/36.json", "assets/objects/aa/aa11", "saves/world/level.dat", "options.txt",
            "mods/mine.jar", "screenshots/1.png", "resourcepacks/p.zip",
        ] {
            assert!(root.join(kept).exists(), "{kept} should still be there");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn nothing_is_removed_when_a_profile_cannot_be_read() {
        let root = scratch();
        assert_eq!(cleanup_old_versions(&root, "26.4", Some("fabric-missing")), 0);
        assert_eq!(cleanup_old_versions(&root, "27.0", None), 0);
        assert!(root.join("versions/26.1").exists() && root.join("libraries/a/old.jar").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    // Against a copy of a real installation: VALTHORNE_INSTANCE_COPY=<dir> cargo test -- --ignored
    #[test]
    #[ignore]
    fn cleanup_keeps_a_real_installation_launchable() {
        let root = PathBuf::from(std::env::var("VALTHORNE_INSTANCE_COPY").expect("set VALTHORNE_INSTANCE_COPY"));
        let id = std::fs::read_to_string(root.join("versions/.valthorne-fabric")).unwrap();
        let profile = crate::launcher::fabric_version_json_path(&root, id.trim());
        let classpath = |root: &Path| {
            let mut jars: Vec<String> = crate::launcher::build_minecraft_classpath_from_json(root, &profile)
                .unwrap().split(if cfg!(windows) { ';' } else { ':' }).map(str::to_string).collect();
            jars.sort();
            jars
        };
        let before = classpath(&root);
        let removed = cleanup_old_versions(&root, "26.4", Some(id.trim()));
        println!("removed {removed}, classpath {} jars", before.len());
        assert_eq!(classpath(&root), before);
    }
}
