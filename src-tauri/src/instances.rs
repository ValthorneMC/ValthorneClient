use crate::models::ModLoader;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
 
use tauri::Emitter;

/// Normalizes a manifest-declared install path into an instance-relative path.
///
/// Placement is decided by the builder (`target` in the manifest); this only
/// strips legacy prefixes and rejects traversal, since the manifest is remote.
pub fn normalize_install_path(manifest_target: &str) -> String {
    let mut parts: Vec<&str> = manifest_target
        .split('/')
        .filter(|part| !matches!(*part, "" | "." | ".."))
        .collect();

    if parts.first() == Some(&"files") {
        parts.remove(0);
    }
    while parts.len() >= 2 && parts[0] == "config" && parts[1] == "config" {
        parts.remove(1);
    }

    parts.join("/")
}

pub async fn download_file(url: &str, file_path: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent("ValthorneClient/1.0")
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(300))
        .pool_max_idle_per_host(20)
        .pool_idle_timeout(std::time::Duration::from_secs(30))
        .tcp_nodelay(true)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    download_file_with_client(&client, url, file_path).await
}

pub async fn download_file_with_client(client: &reqwest::Client, url: &str, file_path: &Path) -> Result<(), String> {
    download_file_checked(client, url, file_path, None).await
}

pub(crate) fn hex_digest(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// True when the file on disk is the size Mojang's metadata promises (or the size is unknown).
fn size_matches(path: &Path, expected: Option<u64>) -> bool {
    match (std::fs::metadata(path), expected) {
        (Ok(meta), Some(size)) => meta.len() == size,
        (Ok(_), None) => true,
        (Err(_), _) => false,
    }
}

/// Downloads `url` to `file_path`, checking the SHA-1 Mojang publishes when one is given.
/// A mismatch deletes the temp file and fails, so a truncated or tampered file never lands.
pub async fn download_file_checked(
    client: &reqwest::Client,
    url: &str,
    file_path: &Path,
    expected_sha1: Option<&str>,
) -> Result<(), String> {
    use sha1::{Digest, Sha1};
    use tokio::io::AsyncWriteExt;

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Failed to start download from {}: {}", url, e))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response.text().await.unwrap_or_else(|_| "Unknown error".to_string());
        return Err(format!("HTTP error {} for {}: {}", status, url, error_text));
    }

    let parent_dir = file_path.parent().ok_or_else(|| format!("Invalid path: {}", file_path.display()))?;
    tokio::fs::create_dir_all(parent_dir).await
        .map_err(|e| format!("Failed to create parent directory {}: {}", parent_dir.display(), e))?;

    let tmp_path = file_path.with_extension(format!("{}.vc.tmp", uuid::Uuid::new_v4()));
    let result = async {
        let mut tmp_file = tokio::fs::File::create(&tmp_path)
            .await
            .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;

        // Stream chunk-by-chunk instead of buffering the whole body: with 50-100 downloads
        // running in parallel, buffering full files (mods/assets can be 100+ MB) caused
        // multi-GB memory spikes.
        let mut hasher = Sha1::new();
        while let Some(chunk) = response.chunk().await
            .map_err(|e| format!("Failed to read response bytes from {}: {}", url, e))?
        {
            if expected_sha1.is_some() {
                hasher.update(&chunk);
            }
            tmp_file.write_all(&chunk).await
                .map_err(|e| format!("Failed to write bytes to {}: {}", tmp_path.display(), e))?;
        }

        tmp_file
            .flush()
            .await
            .map_err(|e| format!("Failed to flush temp file {}: {}", tmp_path.display(), e))?;
        tmp_file
            .sync_all()
            .await
            .map_err(|e| format!("Failed to sync temp file {}: {}", tmp_path.display(), e))?;
        drop(tmp_file);

        if let Some(expected) = expected_sha1 {
            let actual = hex_digest(hasher.finalize());
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(format!("Checksum mismatch for {}: expected {}, got {}", url, expected, actual));
            }
        }

        tokio::fs::rename(&tmp_path, file_path)
            .await
            .map_err(|e| format!("Failed to move temp file to {}: {}", file_path.display(), e))?;

        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
    }
    result
}

/// Delay before retry `attempt` (1-based): exponential backoff (1s, 2s, 4s, ...) capped at
/// 10s, with up to 250ms of random jitter so dozens of parallel downloads retrying after
/// the same failure don't all hammer the server again in lockstep.
fn retry_backoff(attempt: u32) -> std::time::Duration {
    use rand::RngExt;
    let base_ms = 1000u64.saturating_mul(1u64 << (attempt - 1).min(4)).min(10_000);
    let jitter_ms = rand::rng().random::<u64>() % 250;
    std::time::Duration::from_millis(base_ms + jitter_ms)
}

pub async fn download_file_with_retry(url: &str, file_path: &Path) -> Result<(), String> {
    const MAX_RETRIES: u32 = 3;

    for attempt in 1..=MAX_RETRIES {
        match download_file(url, file_path).await {
            Ok(_) => return Ok(()),
            Err(_e) => {
                if attempt < MAX_RETRIES {
                    tokio::time::sleep(retry_backoff(attempt)).await;
                }
            }
        }
    }

    Err(format!("Failed to download {} after {} attempts", url, MAX_RETRIES))
}

pub async fn download_file_with_retry_and_client(client: &reqwest::Client, url: &str, file_path: &Path) -> Result<(), String> {
    download_file_checked_with_retry(client, url, file_path, None).await
}

pub async fn download_file_checked_with_retry(
    client: &reqwest::Client,
    url: &str,
    file_path: &Path,
    expected_sha1: Option<&str>,
) -> Result<(), String> {
    const MAX_RETRIES: u32 = 3;

    let mut last_error = String::new();
    for attempt in 1..=MAX_RETRIES {
        match download_file_checked(client, url, file_path, expected_sha1).await {
            Ok(_) => return Ok(()),
            Err(e) => {
                last_error = e;
                if attempt < MAX_RETRIES {
                    tokio::time::sleep(retry_backoff(attempt)).await;
                }
            }
        }
    }

    Err(format!("Failed to download {} after {} attempts: {}", url, MAX_RETRIES, last_error))
}

/// SHA-1 and size Mojang lists for the client jar in a version JSON.
fn client_jar_checksum(version_json: &str) -> (Option<String>, Option<u64>) {
    #[derive(serde::Deserialize)]
    struct Client { sha1: Option<String>, size: Option<u64> }
    #[derive(serde::Deserialize)]
    struct Downloads { client: Option<Client> }
    #[derive(serde::Deserialize)]
    struct Version { downloads: Option<Downloads> }

    serde_json::from_str::<Version>(version_json)
        .ok()
        .and_then(|v| v.downloads)
        .and_then(|d| d.client)
        .map(|c| (c.sha1, c.size))
        .unwrap_or_default()
}

fn metadata_matches_hash(metadata: &[u8], expected: &str) -> bool {
    use sha1::{Digest, Sha1};
    hex_digest(Sha1::digest(metadata)).eq_ignore_ascii_case(expected)
}

pub(crate) async fn load_minecraft_version_json(
    instance_dir: &Path,
    mc_version: &str,
) -> Result<String, String> {
    read_minecraft_version_json(instance_dir, mc_version, false).await
}

async fn read_minecraft_version_json(
    instance_dir: &Path,
    mc_version: &str,
    refresh: bool,
) -> Result<String, String> {
    if mc_version.is_empty()
        || matches!(mc_version, "." | "..")
        || !mc_version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-+ ".contains(&byte))
    {
        return Err(format!("Invalid Minecraft version: {mc_version}"));
    }

    let version_dir = instance_dir.join("versions").join(mc_version);
    let json_path = version_dir.join(format!("{mc_version}.json"));
    let matches_version = |text: &str| {
        serde_json::from_str::<serde_json::Value>(text)
            .ok()
            .and_then(|json| {
                json.get("id")
                    .and_then(|id| id.as_str())
                    .map(|id| id == mc_version)
            })
            .unwrap_or(false)
    };

    let cached = tokio::fs::read_to_string(&json_path)
        .await
        .ok()
        .filter(|text| matches_version(text));
    if !refresh {
        if let Some(text) = cached {
            return Ok(text);
        }
    }

    #[derive(serde::Deserialize)]
    struct ManifestEntry {
        id: String,
        url: String,
        sha1: String,
    }

    #[derive(serde::Deserialize)]
    struct Manifest {
        versions: Vec<ManifestEntry>,
    }

    let client = &crate::http_client::HTTP_CLIENT;
    let manifest = async {
        client
            .get("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
            .send()
            .await?
            .error_for_status()?
            .json::<Manifest>()
            .await
    }
    .await
    .map_err(|error| format!("Failed to read Mojang manifest: {error}"))?;
    let entry = manifest
        .versions
        .into_iter()
        .find(|entry| entry.id == mc_version)
        .ok_or_else(|| format!("Minecraft version {mc_version} not found in Mojang manifest"))?;

    // Mojang can replace metadata without changing the Minecraft version ID.
    if let Some(text) = cached {
        if metadata_matches_hash(text.as_bytes(), &entry.sha1) {
            return Ok(text);
        }
    }

    let bytes = async {
        client
            .get(entry.url)
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await
    }
    .await
    .map_err(|error| format!("Failed to fetch Minecraft {mc_version} metadata: {error}"))?;
    if !metadata_matches_hash(&bytes, &entry.sha1) {
        return Err(format!("Checksum mismatch for Minecraft {mc_version} metadata"));
    }
    let text = String::from_utf8(bytes.to_vec()).map_err(|error| error.to_string())?;
    if !matches_version(&text) {
        return Err(format!("Invalid metadata for Minecraft {mc_version}"));
    }

    tokio::fs::create_dir_all(&version_dir)
        .await
        .map_err(|error| error.to_string())?;
    let temp_path = json_path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let saved = async {
        tokio::fs::write(&temp_path, &text).await?;
        tokio::fs::rename(&temp_path, &json_path).await
    }
    .await;
    if let Err(error) = saved {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!(
            "Failed to cache Minecraft {mc_version} metadata: {error}"
        ));
    }

    Ok(text)
}

pub async fn ensure_minecraft_client_present(instance_dir: &Path, mc_version: &str) -> Result<(), String> {
    let version_json = read_minecraft_version_json(instance_dir, mc_version, true).await?;
    let jar_path = instance_dir.join("versions").join(mc_version).join(format!("{mc_version}.jar"));
    let (jar_sha1, jar_size) = client_jar_checksum(&version_json);
    if !jar_path.exists() || !size_matches(&jar_path, jar_size) {
        #[derive(serde::Deserialize)]
        struct Dls { client: Option<Info> }
        #[derive(serde::Deserialize)]
        struct Info { url: String }
        #[derive(serde::Deserialize)]
        struct Vj { downloads: Option<Dls> }
        let vj: Vj = serde_json::from_str(&version_json)
            .map_err(|e| format!("Failed to parse version json: {}", e))?;
        if let Some(url) = vj.downloads.and_then(|d| d.client).map(|c| c.url) {
            download_file_checked_with_retry(&crate::http_client::HTTP_CLIENT_LONG, &url, &jar_path, jar_sha1.as_deref()).await?;
        } else {
            return Err("Client download URL not found in version json".to_string());
        }
    }
    Ok(())
}

/// Concurrent connections for batches of small downloads. Capped because macOS gives GUI
/// apps only 256 file descriptors by default, and a hundred sockets plus open files blows past it.
fn download_parallelism(items: usize) -> usize {
    (num_cpus::get() * 4).clamp(16, 32).min(items.max(1))
}

fn bulk_download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("ValthorneClient/1.0")
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(120))
        .pool_max_idle_per_host(32)
        .pool_idle_timeout(std::time::Duration::from_secs(60))
        .tcp_nodelay(true)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))
}

/// Downloads the required artifacts in parallel and reports failures before launch.
async fn download_all(downloads: Vec<(String, PathBuf, Option<String>)>, label: &str) -> Result<(), String> {
    use futures_util::stream::{self, StreamExt};

    if downloads.is_empty() {
        return Ok(());
    }
    let parallel = download_parallelism(downloads.len());
    let client = bulk_download_client()?;

    let results: Vec<Result<(), String>> = stream::iter(downloads)
        .map(|(url, path, sha1)| {
            let client = client.clone();
            async move { download_file_checked_with_retry(&client, &url, &path, sha1.as_deref()).await }
        })
        .buffer_unordered(parallel)
        .collect()
        .await;

    if let Some(error) = results.into_iter().find_map(Result::err) {
        return Err(format!("Error downloading {label}: {error}"));
    }
    Ok(())
}

fn library_matches(path: &Path, size: Option<u64>, expected_sha1: Option<&str>) -> bool {
    use sha1::{Digest, Sha1};
    use std::io::Read;

    if !size_matches(path, size) {
        return false;
    }
    let Some(expected) = expected_sha1 else { return true };
    let Ok(mut file) = std::fs::File::open(path) else { return false };
    let mut hash = Sha1::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => return hex_digest(hash.finalize()).eq_ignore_ascii_case(expected),
            Ok(count) => hash.update(&buffer[..count]),
            Err(_) => return false,
        }
    }
}

/// Libraries for this platform that are absent or fail integrity checks.
async fn missing_libraries(instance_dir: &Path, json_path: &Path) -> Result<Vec<(String, PathBuf, Option<String>)>, String> {
    #[derive(serde::Deserialize)]
    struct VersionJson { libraries: Vec<crate::versions::Library> }

    let version_data = tokio::fs::read_to_string(json_path).await.map_err(|e| e.to_string())?;
    let vj: VersionJson = serde_json::from_str(&version_data).map_err(|e| e.to_string())?;
    let os_name = crate::utils::minecraft_os_name();
    let os_arch = crate::utils::minecraft_os_arch();

    let libraries_dir = instance_dir.join("libraries");
    tokio::task::spawn_blocking(move || {
        let mut missing = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for lib in vj.libraries {
            if !crate::versions::is_library_allowed(&lib, os_name, os_arch) {
                continue;
            }
            let Some(artifact) = lib.downloads.and_then(|downloads| downloads.artifact) else {
                continue;
            };
            let path = libraries_dir.join(artifact.path);
            if seen.insert(path.clone())
                && !library_matches(&path, artifact.size, artifact.sha1.as_deref())
            {
                missing.push((artifact.url, path, artifact.sha1));
            }
        }
        missing
    })
    .await
    .map_err(|error| format!("Failed to check Minecraft libraries: {error}"))
}

pub async fn ensure_version_libraries(instance_dir: &Path, mc_version: &str) -> Result<(), String> {
    let json_path = instance_dir.join("versions").join(mc_version).join(format!("{}.json", mc_version));
    if !json_path.exists() { return Err(format!("Version json not found: {}", json_path.display())); }
    download_all(missing_libraries(instance_dir, &json_path).await?, "library").await
}

/// Downloads the libraries from the mod loader JSON (Fabric)
/// This is CRITICAL because mod loaders like Fabric adds their own library versions
/// Example: Fabric uses asm-9.9 instead of vanilla MC's asm-9.6
pub async fn ensure_mod_loader_libraries(instance_dir: &Path, version_id: &str) -> Result<(), String> {
    let json_path = instance_dir.join("versions").join(version_id).join(format!("{}.json", version_id));
    if !json_path.exists() {
        // No mod loader JSON, do nothing (vanilla)
        return Ok(());
    }
    download_all(missing_libraries(instance_dir, &json_path).await?, "mod loader library").await
}

pub async fn install_mod_loader(minecraft_version: &str, mod_loader: &ModLoader, instance_dir: &Path) -> Result<Option<String>, String> {
    match mod_loader.r#type.as_str() {
        "fabric" => install_fabric(minecraft_version, &mod_loader.version, instance_dir).await,
        "vanilla" => Ok(None),
        _ => Err(format!("Unsupported mod loader type: {}", mod_loader.r#type))
    }
}

async fn install_fabric(minecraft_version: &str, fabric_version: &str, instance_dir: &Path) -> Result<Option<String>, String> {
    let loader_jar = instance_dir
        .join("libraries")
        .join("net")
        .join("fabricmc")
        .join("fabric-loader")
        .join(fabric_version)
        .join(format!("fabric-loader-{}.jar", fabric_version));
    let version_id = format!("fabric-loader-{}-{}", fabric_version, minecraft_version);
    let profile_path = crate::launcher::fabric_version_json_path(instance_dir, &version_id);

    // The loader jar is shared between Minecraft versions; the profile is not.
    if !loader_jar.exists() || !profile_path.exists() {
        let libraries_dir = instance_dir.join("libraries");
        tokio::fs::create_dir_all(&libraries_dir).await
            .map_err(|e| format!("Failed to create libraries directory: {}", e))?;

        let installer_info = get_fabric_installer_info().await?;
        let installer_path = download_fabric_installer(&installer_info, &libraries_dir).await?;
        let profile_json = get_fabric_profile_json(minecraft_version, fabric_version).await?;
        download_fabric_libraries(&profile_json, &libraries_dir).await?;
        run_fabric_installer(&installer_path, instance_dir, minecraft_version, fabric_version).await?;
        if !profile_path.exists() {
            return Err(format!("Fabric installer did not create {}", profile_path.display()));
        }
    }

    crate::launcher::set_active_fabric_version(instance_dir, &version_id)?;
    Ok(Some(version_id))
}

// Stubs expected to be defined elsewhere in codebase (existing functions)
async fn get_fabric_installer_info() -> Result<crate::models::FabricInstallerMeta, String> {
    use crate::http_client::HTTP_CLIENT;
    let response = HTTP_CLIENT
        .get("https://meta.fabricmc.net/v2/versions/installer")
        .send()
        .await
        .map_err(|e| format!("Failed to fetch Fabric installer info: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("HTTP error: {}", response.status()));
    }

    let installers: Vec<crate::models::FabricInstallerMeta> = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse installer info: {}", e))?;

    let stable_installer = installers
        .into_iter()
        .find(|i| i.stable)
        .ok_or("No stable Fabric installer found")?;

    Ok(stable_installer)
}

async fn get_fabric_profile_json(minecraft_version: &str, fabric_version: &str) -> Result<crate::models::FabricProfileJson, String> {
    use crate::http_client::HTTP_CLIENT;
    let url = format!(
        "https://meta.fabricmc.net/v2/versions/loader/{}/{}/profile/json",
        minecraft_version, fabric_version
    );

    let response = HTTP_CLIENT
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch Fabric profile: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("HTTP error: {}", response.status()));
    }

    let profile: crate::models::FabricProfileJson = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse Fabric profile: {}", e))?;

    Ok(profile)
}
async fn download_fabric_installer(info: &crate::models::FabricInstallerMeta, libs: &Path) -> Result<PathBuf, String> {
    let installer_path = libs.join(format!("fabric-installer-{}.jar", info.version));
    download_file_with_retry(&info.url, &installer_path).await?;
    Ok(installer_path)
}

async fn download_fabric_libraries(profile: &crate::models::FabricProfileJson, libs: &Path) -> Result<(), String> {
    for library in profile.libraries.iter() {
        let library_path = resolve_maven_path(&library.name, libs)?;
        if let Some(parent) = library_path.parent() {
            tokio::fs::create_dir_all(parent).await
                .map_err(|e| format!("Failed to create library directory: {}", e))?;
        }
        let library_url = build_library_url(library)?;
        download_file_with_retry(&library_url, &library_path).await?;
    }
    Ok(())
}

async fn run_fabric_installer(installer: &Path, instance_dir: &Path, mc: &str, fabric: &str) -> Result<(), String> {
    let java_path = crate::launcher::find_or_install_java_for_minecraft(instance_dir, mc).await?;
    let mut cmd = Command::new(&java_path);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd
        .args(&[
            "-jar",
            &installer.to_string_lossy(),
            "client",
            "-noprofile",
            "-dir",
            &instance_dir.to_string_lossy(),
            "-mcversion",
            mc,
            "-loader",
            fabric
        ])
        .output()
        .map_err(|e| format!("Failed to run Fabric installer: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Fabric installer failed: {}", stderr));
    }
    Ok(())
}
fn resolve_maven_path(maven_id: &str, libraries_dir: &Path) -> Result<PathBuf, String> {
    let parts: Vec<&str> = maven_id.split(':').collect();
    if parts.len() < 3 { return Err(format!("Invalid Maven ID: {}", maven_id)); }
    let group_id = parts[0].replace('.', "/");
    let artifact_id = parts[1];
    let version = parts[2];
    let filename = format!("{}-{}.jar", artifact_id, version);
    Ok(libraries_dir.join(&group_id).join(artifact_id).join(version).join(filename))
}

fn build_library_url(library: &crate::models::FabricLibrary) -> Result<String, String> {
    let parts: Vec<&str> = library.name.split(':').collect();
    if parts.len() < 3 { return Err(format!("Invalid Maven ID: {}", library.name)); }
    let group_id_path = parts[0].replace('.', "/");
    let artifact_id = parts[1];
    let version = parts[2];
    let filename = format!("{}-{}.jar", artifact_id, version);
    let base = library.url.as_ref().map(|u| u.trim_end_matches('/').to_string()).unwrap_or_else(|| "https://repo1.maven.org/maven2".to_string());
    Ok(format!("{}/{}/{}/{}/{}", base, group_id_path, artifact_id, version, filename))
}

/// Valid asset hashes with duplicates removed, in index order.
///
/// The index maps several names to the same content, and downloading one hash twice at the
/// same time makes both writers fight over a single temp file. Hashes become path components,
/// so anything that is not plain hex is dropped instead of trusted.
fn unique_asset_hashes<'a>(hashes: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    hashes
        .filter(|hash| hash.len() >= 2 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .filter(|hash| seen.insert(*hash))
        .map(str::to_string)
        .collect()
}

fn asset_object_path(objects_dir: &Path, hash: &str) -> PathBuf {
    objects_dir.join(&hash[..2]).join(hash)
}

/// Downloads the Mojang asset objects the version needs and returns the asset index id.
///
/// `progress_range` maps the download onto a slice of the overall progress bar, because the
/// install flow spends the rest of the bar on other stages.
pub async fn ensure_assets_present(
    app_handle: &tauri::AppHandle,
    instance_dir: &Path,
    mc_version: &str,
    progress_range: (f64, f64),
) -> Result<String, String> {
    use futures_util::stream::{self, StreamExt};
    use std::sync::atomic::{AtomicU64, Ordering};

    let json_path = instance_dir.join("versions").join(mc_version).join(format!("{}.json", mc_version));
    if !json_path.exists() { return Err(format!("Version json not found: {}", json_path.display())); }

    #[derive(serde::Deserialize)]
    struct AssetIndexRef { id: String, url: String }
    #[derive(serde::Deserialize)]
    struct VJson { #[serde(rename="assetIndex")] asset_index: Option<AssetIndexRef> }
    let vtext = tokio::fs::read_to_string(&json_path).await.map_err(|e| e.to_string())?;
    let vj: VJson = serde_json::from_str(&vtext).map_err(|e| e.to_string())?;
    let Some(ai) = vj.asset_index else { return Err("assetIndex missing in version json".to_string()); };

    let assets_dir = instance_dir.join("assets");
    let indexes_dir = assets_dir.join("indexes");
    tokio::fs::create_dir_all(&indexes_dir).await.map_err(|e| e.to_string())?;
    let index_path = indexes_dir.join(format!("{}.json", ai.id));
    if !index_path.exists() { download_file_with_retry(&ai.url, &index_path).await?; }

    #[derive(serde::Deserialize)]
    struct AssetObject { hash: String, size: Option<u64> }
    #[derive(serde::Deserialize)]
    struct AssetIndex { objects: std::collections::HashMap<String, AssetObject> }
    let index_text = tokio::fs::read_to_string(&index_path).await.map_err(|e| e.to_string())?;
    let aidx: AssetIndex = serde_json::from_str(&index_text).map_err(|e| e.to_string())?;

    // Checking thousands of files one async call at a time is slow; do it in one blocking pass.
    let objects_dir = assets_dir.join("objects");
    let pending: Vec<String> = {
        let objects_dir = objects_dir.clone();
        tokio::task::spawn_blocking(move || {
            let sizes: std::collections::HashMap<&str, u64> = aidx.objects.values()
                .filter_map(|o| o.size.map(|size| (o.hash.as_str(), size)))
                .collect();
            unique_asset_hashes(aidx.objects.values().map(|o| o.hash.as_str()))
                .into_iter()
                .filter(|hash| !size_matches(&asset_object_path(&objects_dir, hash), sizes.get(hash.as_str()).copied()))
                .collect()
        })
        .await
        .map_err(|e| e.to_string())?
    };
    if pending.is_empty() { return Ok(ai.id); }

    let total = pending.len() as u64;
    let done = std::sync::Arc::new(AtomicU64::new(0));
    let last_percent = std::sync::Arc::new(AtomicU64::new(u64::MAX));
    let client = bulk_download_client()?;

    let results: Vec<Result<(), String>> = stream::iter(pending.into_iter().map(|hash| {
        let (client, objects_dir, app_handle) = (client.clone(), objects_dir.clone(), app_handle.clone());
        let (done, last_percent) = (done.clone(), last_percent.clone());
        async move {
            let url = format!("https://resources.download.minecraft.net/{}/{}", &hash[..2], hash);
            // An asset's hash is the SHA-1 of its content.
            download_file_checked_with_retry(&client, &url, &asset_object_path(&objects_dir, &hash), Some(&hash)).await?;

            let current = done.fetch_add(1, Ordering::Relaxed) + 1;
            let fraction = current as f64 / total as f64;
            let percentage = progress_range.0 + (progress_range.1 - progress_range.0) * fraction;
            // One event per whole percent instead of one per file.
            if last_percent.swap(percentage as u64, Ordering::Relaxed) != percentage as u64 {
                let _ = app_handle.emit("asset-download-progress", serde_json::json!({
                    "current": current,
                    "total": total,
                    "percentage": percentage,
                    "current_file": "",
                    "status": "Mojang"
                }));
            }
            Ok(())
        }
    })).buffer_unordered(download_parallelism(total as usize)).collect().await;

    for error in results.into_iter().filter_map(Result::err) {
        log::warn!("Mojang asset download error: {}", error);
    }
    let _ = app_handle.emit("asset-download-completed", serde_json::json!({ "phase": "mojang" }));
    Ok(ai.id)
}

#[cfg(test)]
mod tests {
    use super::{asset_object_path, client_jar_checksum, download_parallelism, hex_digest, normalize_install_path, size_matches, unique_asset_hashes};

    #[test]
    fn library_check_rejects_a_same_size_corruption() {
        let path = std::env::temp_dir().join(format!("valthorne-library-{}", uuid::Uuid::new_v4()));
        let checksum = "a9993e364706816aba3e25717850c26c9cd0d89d";
        std::fs::write(&path, b"abc").unwrap();
        assert!(super::library_matches(&path, Some(3), Some(checksum)));
        std::fs::write(&path, b"xyz").unwrap();
        assert!(!super::library_matches(&path, Some(3), Some(checksum)));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn keeps_manifest_declared_placement() {
        assert_eq!(normalize_install_path("options.txt"), "options.txt");
        assert_eq!(normalize_install_path("config/xaero/settings.txt"), "config/xaero/settings.txt");
    }

    #[test]
    fn strips_legacy_prefixes() {
        assert_eq!(normalize_install_path("/files/config/a.json"), "config/a.json");
        assert_eq!(normalize_install_path("config/config/a.json"), "config/a.json");
    }

    #[test]
    fn rejects_traversal() {
        assert_eq!(normalize_install_path("../../evil.txt"), "evil.txt");
        assert_eq!(normalize_install_path("config/../../evil.txt"), "config/evil.txt");
    }

    #[test]
    fn duplicate_asset_hashes_are_downloaded_once() {
        let hashes = ["aabb", "ccdd", "aabb", "ccdd", "eeff"];
        assert_eq!(unique_asset_hashes(hashes.into_iter()), vec!["aabb", "ccdd", "eeff"]);
    }

    #[test]
    fn hashes_that_could_escape_the_objects_dir_are_dropped() {
        let hashes = ["../../etc/passwd", "a", "", "zz12", "ab/cd", "abcd"];
        assert_eq!(unique_asset_hashes(hashes.into_iter()), vec!["abcd"]);
    }

    #[test]
    fn asset_objects_live_under_their_two_letter_prefix() {
        let path = asset_object_path(std::path::Path::new("objects"), "abcdef");
        assert_eq!(path, std::path::Path::new("objects").join("ab").join("abcdef"));
    }

    #[test]
    fn parallelism_stays_within_the_descriptor_budget() {
        assert!(download_parallelism(10_000) <= 32);
        assert!(download_parallelism(10_000) >= 16);
        assert_eq!(download_parallelism(3), 3);
        assert_eq!(download_parallelism(0), 1);
    }

    #[test]
    fn sha1_digests_are_lowercase_hex() {
        use sha1::{Digest, Sha1};
        assert_eq!(hex_digest(Sha1::digest(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn size_check_rejects_truncated_and_missing_files() {
        let path = std::env::temp_dir().join(format!("valthorne-test-size-{}", std::process::id()));
        std::fs::write(&path, b"12345").unwrap();
        assert!(size_matches(&path, Some(5)));
        assert!(!size_matches(&path, Some(9)));
        assert!(size_matches(&path, None));
        let _ = std::fs::remove_file(&path);
        assert!(!size_matches(&path, None));
    }

    #[test]
    fn client_checksum_is_read_from_the_version_json() {
        let json = r#"{ "downloads": { "client": { "sha1": "abc", "size": 42, "url": "x" } } }"#;
        assert_eq!(client_jar_checksum(json), (Some("abc".to_string()), Some(42)));
        assert_eq!(client_jar_checksum("{}"), (None, None));
        assert_eq!(client_jar_checksum("not json"), (None, None));
    }
}
