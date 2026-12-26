use tokio::fs;
use std::io::Write;
use reqwest;
use tauri::{AppHandle, State};
use tauri::Emitter;
use tauri::Manager;
use crate::UpdateState;
use crate::models::{LauncherConfig, RamConfig, AdvancedConfig, Preferences, UpdateInstallOutcome};
use crate::models::{DistributionInfo, DistributionManifest, InstanceSummary};
use std::sync::{Arc, Mutex};
use std::collections::HashMap;

const DISTRIBUTION_INSTANCE_ID: &str = "valthorne";

#[tauri::command]
pub async fn create_instance_directory(instance_id: String, java_version: String) -> Result<String, String> {
    let kindly_dir = crate::utils::valthorne_dir();

    let instance_dir = kindly_dir.join(&instance_id);
    let java_dir = crate::utils::java_runtime_dir(&java_version);

    fs::create_dir_all(&instance_dir).await
        .map_err(|e| format!("Failed to create instance directory: {}", e))?;
    fs::create_dir_all(&java_dir).await
        .map_err(|e| format!("Failed to create Java directory: {}", e))?;

    Ok(format!("Instance directory created: {}", instance_dir.display()))
}

#[tauri::command]
pub async fn get_required_java_version_command(minecraft_version: String) -> Result<String, String> {
    let instance_dir = crate::launcher::get_instance_directory(DISTRIBUTION_INSTANCE_ID);
    Ok(crate::java_install::required_java_version(&instance_dir, &minecraft_version).await.to_string())
}

#[tauri::command]
pub async fn check_java_version(version: String) -> Result<String, String> {
    let java_path = crate::utils::java_executable_for_version(&version);
    if java_path.exists() { Ok("installed".to_string()) } else { Ok("not_installed".to_string()) }
}

#[tauri::command]
pub async fn set_downloading_state(state: State<'_, Arc<Mutex<bool>>>, is_downloading: bool) -> Result<(), String> {
    if let Ok(mut downloading) = state.lock() {
        *downloading = is_downloading;
    }
    Ok(())
}

#[tauri::command]
pub async fn download_java(
    version: String,
    launch_id: Option<u64>,
    app_handle: AppHandle,
    state: State<'_, Arc<Mutex<bool>>>,
    cancel: State<'_, crate::launch_cancel::LaunchCancel>,
) -> Result<String, String> {
    if let Ok(mut downloading) = state.lock() {
        *downloading = true;
    }

    // Clear the flag on failure too: a download that errored out used to leave the
    // launcher convinced one was still running, which blocked closing the app
    let result = cancel.run(launch_id, download_java_inner(version, app_handle)).await;

    if let Ok(mut downloading) = state.lock() {
        *downloading = false;
    }

    result
}

async fn download_java_inner(version: String, app_handle: AppHandle) -> Result<String, String> {
    let _ = app_handle.emit("java-download-started", serde_json::json!({ "version": version }));
    let events = app_handle.clone();
    crate::java_install::install(&version, Arc::new(move |percentage, status| {
        let _ = events.emit("java-download-progress", serde_json::json!({ "percentage": percentage, "status": status }));
    })).await?;
    let _ = app_handle.emit("java-download-completed", serde_json::json!({ "version": version }));
    Ok(format!("Java {} downloaded and installed successfully", version))
}

#[tauri::command]
pub async fn get_java_path(version: String) -> Result<String, String> {
    let java_path = crate::utils::java_executable_for_version(&version);
    if java_path.exists() { Ok(java_path.to_string_lossy().to_string()) } else { Err(format!("Java executable not found at: {}", java_path.display())) }
}

#[tauri::command]
pub async fn upload_skin_to_mojang(file_path: String, variant: String, access_token: String) -> Result<String, String> {
    use std::fs;
    let path = std::path::Path::new(&file_path);
    if !path.exists() { return Err(format!("File does not exist: {}", file_path)); }
    if path.extension().unwrap_or_default() != "png" { return Err("File must be a PNG image".to_string()); }
    let file_data = fs::read(path).map_err(|e| format!("Failed to read file: {}", e))?;

    // Normalize the texture to the modern 64x64 RGBA format before sending it to Mojang.
    // This is what actually prevents most of the confusing 400 Bad Request errors: Mojang's
    // skin endpoint rejects anything that isn't exactly a well-formed 64x64/64x32 skin, and
    // this also transparently upgrades legacy 64x32 skins the same way the vanilla client does.
    let normalized_data = crate::skin_texture::normalize_skin_texture(&file_data)?;
    if normalized_data.len() > 24 * 1024 { return Err("Skin file must be smaller than 24KB".to_string()); }

    let client = &crate::http_client::HTTP_CLIENT;
    let form = reqwest::multipart::Form::new()
        .text("variant", variant)
        .part("file", reqwest::multipart::Part::bytes(normalized_data).file_name("skin.png").mime_str("image/png").unwrap());
    let response = client.post("https://api.minecraftservices.com/minecraft/profile/skins")
        .header("Accept", "application/json")
        .header("User-Agent", crate::MINECRAFT_SERVICES_USER_AGENT)
        .bearer_auth(&access_token)
        .multipart(form).send().await.map_err(|e| format!("Failed to upload skin: {}", e))?;
    let status = response.status();
    let response_text = response.text().await.unwrap_or_default();

    if !status.is_success() {
        // Improve error messages based on the status code
        if status.as_u16() == 429 {
            return Err(format!("Rate limit exceeded (429). Mojang API allows 600 requests per 10 minutes. Please wait before trying again."));
        }
        if status.as_u16() == 401 {
            return Err(format!("Unauthorized (401). Session expired or invalid token. Please restart your session."));
        }
        if status.as_u16() == 400 {
            return Err(format!("Bad request (400). Invalid skin file or variant. {}", response_text));
        }
        return Err(format!("Mojang API error ({}): {}", status, response_text));
    }
    Ok("Skin uploaded successfully".to_string())
}

// ============================================================================
// Cape management
// ============================================================================

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct CapeInfo {
    pub id: String,
    pub state: String,
    pub url: String,
    pub alias: String,
}

#[derive(serde::Deserialize)]
struct MojangProfileCapesResponse {
    #[serde(default)]
    capes: Vec<CapeInfo>,
}

#[tauri::command]
pub async fn get_player_capes(access_token: String) -> Result<Vec<CapeInfo>, String> {
    let client = &crate::http_client::HTTP_CLIENT;
    let response = client
        .get("https://api.minecraftservices.com/minecraft/profile")
        .header("Accept", "application/json")
        .header("User-Agent", crate::MINECRAFT_SERVICES_USER_AGENT)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch profile: {}", e))?;

    let status = response.status();
    let response_text = response.text().await.unwrap_or_default();

    if !status.is_success() {
        if status.as_u16() == 401 {
            return Err("Unauthorized (401). Session expired or invalid token.".to_string());
        }
        return Err(format!("Mojang API error ({}): {}", status, response_text));
    }

    let profile: MojangProfileCapesResponse = serde_json::from_str(&response_text)
        .map_err(|e| format!("Failed to parse profile response: {}", e))?;

    Ok(profile.capes)
}

#[derive(serde::Serialize)]
struct SetActiveCapeBody {
    #[serde(rename = "capeId")]
    cape_id: String,
}

#[tauri::command]
pub async fn set_active_cape(cape_id: String, access_token: String) -> Result<String, String> {
    let client = &crate::http_client::HTTP_CLIENT;
    let response = client
        .put("https://api.minecraftservices.com/minecraft/profile/capes/active")
        .header("Accept", "application/json")
        .header("User-Agent", crate::MINECRAFT_SERVICES_USER_AGENT)
        .bearer_auth(&access_token)
        .json(&SetActiveCapeBody { cape_id })
        .send()
        .await
        .map_err(|e| format!("Failed to set active cape: {}", e))?;

    let status = response.status();
    let response_text = response.text().await.unwrap_or_default();

    if !status.is_success() {
        if status.as_u16() == 401 {
            return Err("Unauthorized (401). Session expired or invalid token.".to_string());
        }
        return Err(format!("Mojang API error ({}): {}", status, response_text));
    }

    Ok("Cape activated".to_string())
}

#[tauri::command]
pub async fn remove_active_cape(access_token: String) -> Result<String, String> {
    let client = &crate::http_client::HTTP_CLIENT;
    let response = client
        .delete("https://api.minecraftservices.com/minecraft/profile/capes/active")
        .header("Accept", "application/json")
        .header("User-Agent", crate::MINECRAFT_SERVICES_USER_AGENT)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to remove active cape: {}", e))?;

    let status = response.status();
    let response_text = response.text().await.unwrap_or_default();

    if !status.is_success() {
        if status.as_u16() == 401 {
            return Err("Unauthorized (401). Session expired or invalid token.".to_string());
        }
        return Err(format!("Mojang API error ({}): {}", status, response_text));
    }

    Ok("Cape removed".to_string())
}

#[tauri::command]
pub async fn create_temp_file(file_name: String, file_data: Vec<u8>) -> Result<String, String> {
use std::fs::File;
    use std::io::Write;
    crate::utils::sanitize_filename_component(&file_name)?;
    let temp_dir = std::env::temp_dir();
    let file_path = temp_dir.join(&file_name);
    let mut file = File::create(&file_path).map_err(|e| format!("Failed to create temp file: {}", e))?;
    file.write_all(&file_data).map_err(|e| format!("Failed to write temp file: {}", e))?;
    Ok(file_path.to_string_lossy().to_string())
}

// ============================================================================
// Skin File Management Cmds
// ============================================================================

fn get_skins_directory() -> std::path::PathBuf {
    crate::utils::valthorne_dir().join("skins")
}

#[tauri::command]
pub fn get_skins_directory_path() -> String {
    get_skins_directory().to_string_lossy().to_string()
}

#[tauri::command]
pub async fn save_skin_file(skin_id: String, file_data: Vec<u8>) -> Result<String, String> {
    crate::utils::sanitize_filename_component(&skin_id)?;
    let skins_dir = get_skins_directory();
    fs::create_dir_all(&skins_dir).await
        .map_err(|e| format!("Failed to create skins directory: {}", e))?;
    
    let file_path = skins_dir.join(format!("{}.png", skin_id));
    fs::write(&file_path, &file_data).await
        .map_err(|e| format!("Failed to save skin file: {}", e))?;
    
    Ok(file_path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn load_skin_file(skin_id: String) -> Result<Vec<u8>, String> {
    crate::utils::sanitize_filename_component(&skin_id)?;
    let skins_dir = get_skins_directory();
    let file_path = skins_dir.join(format!("{}.png", skin_id));
    
    if !file_path.exists() {
        return Err(format!("Skin file not found: {}", skin_id));
    }
    
    let file_data = fs::read(&file_path).await
        .map_err(|e| format!("Failed to read skin file: {}", e))?;
    
    Ok(file_data)
}

#[tauri::command]
pub async fn delete_skin_file(skin_id: String) -> Result<String, String> {
    crate::utils::sanitize_filename_component(&skin_id)?;
    let skins_dir = get_skins_directory();
    let file_path = skins_dir.join(format!("{}.png", skin_id));
    
    if file_path.exists() {
        fs::remove_file(&file_path).await
            .map_err(|e| format!("Failed to delete skin file: {}", e))?;
    }
    
    Ok("Skin file deleted".to_string())
}

#[tauri::command]
pub async fn list_skin_files() -> Result<Vec<String>, String> {
    let skins_dir = get_skins_directory();
    
    if !skins_dir.exists() {
        return Ok(Vec::new());
    }
    
    let mut skin_ids = Vec::new();
    let mut entries = fs::read_dir(&skins_dir).await
        .map_err(|e| format!("Failed to read skins directory: {}", e))?;
    
    while let Some(entry) = entries.next_entry().await
        .map_err(|e| format!("Failed to read directory entry: {}", e))? {
        let path = entry.path();
        if path.is_file() {
            if let Some(file_name) = path.file_stem() {
                if let Some(id) = file_name.to_str() {
                    skin_ids.push(id.to_string());
                }
            }
        }
    }
    
    Ok(skin_ids)
}

/// Update already downloaded and cached, ready to install without a re-check.
pub struct PendingUpdate {
    pub update: tauri_plugin_updater::Update,
    pub bytes: Vec<u8>,
}

pub type PendingUpdateState = Arc<Mutex<Option<PendingUpdate>>>;

/// Code `install_update` reports when the app cannot replace itself where it is running.
pub const MOVE_TO_APPLICATIONS: &str = "move-to-applications";

/// Whole-percent progress from the updater's per-chunk callback, which only reports the
/// size of each chunk. Yields a value only when the percentage changes, so the frontend
/// gets about a hundred events instead of one per network chunk.
#[derive(Default)]
struct DownloadProgress {
    received: u64,
    last: Option<u32>,
}

impl DownloadProgress {
    fn advance(&mut self, chunk: usize, total: Option<u64>) -> Option<u32> {
        self.received += chunk as u64;
        let total = total.filter(|t| *t > 0)?;
        let percentage = (self.received.min(total) * 100 / total) as u32;
        if self.last == Some(percentage) {
            return None;
        }
        self.last = Some(percentage);
        Some(percentage)
    }
}

/// True when the app runs straight from a mounted disk image (`/Volumes/<name>/App.app`)
/// or from Gatekeeper's translocation sandbox. Both are read-only, so the updater can
/// never swap the bundle and the update would fail after being downloaded.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_unreplaceable_mac_location(exe: &std::path::Path) -> bool {
    use std::path::Component;

    let parts: Vec<_> = exe.components().filter_map(|c| match c {
        Component::Normal(name) => Some(name.to_string_lossy().to_string()),
        _ => None,
    }).collect();

    let translocated = parts.iter().any(|p| p == "AppTranslocation");
    let on_disk_image = parts.first().is_some_and(|p| p == "Volumes")
        && parts.get(2).is_some_and(|p| p.ends_with(".app"));

    translocated || on_disk_image
}

fn install_location_blocks_update() -> bool {
    #[cfg(target_os = "macos")]
    {
        return std::env::current_exe().map(|exe| is_unreplaceable_mac_location(&exe)).unwrap_or(false);
    }
    #[cfg(not(target_os = "macos"))]
    false
}

/// Records what a check found. A download already held in memory for the same version
/// stays marked as ready, so the periodic check does not throw it away and fetch it again.
fn record_check_result(state: &mut UpdateState, available: Option<&str>, download_cached: bool) {
    state.available_version = available.map(str::to_string);
    let keep_download = available.is_some() && download_cached;
    state.downloaded = keep_download;
    state.download_ready = keep_download;
    state.manual_download = keep_download && state.manual_download;
}

#[tauri::command]
pub async fn check_for_updates(app_handle: AppHandle, pending: State<'_, PendingUpdateState>) -> Result<String, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app_handle.updater().map_err(|e| format!("Failed to get updater: {}", e))?;
    let mut state = load_update_state().await;
    // Ensure that always use the real version
    state.current_version = env!("CARGO_PKG_VERSION").to_string();
    state.last_check = chrono::Utc::now().to_rfc3339();
    match updater.check().await {
        Ok(update) => {
            if let Some(update) = update {
                // Drop a cached download if it's for a different version.
                let download_cached = match pending.lock() {
                    Ok(mut slot) => {
                        if slot.as_ref().is_some_and(|p| p.update.version != update.version) {
                            *slot = None;
                        }
                        slot.is_some()
                    }
                    Err(_) => false,
                };
                record_check_result(&mut state, Some(&update.version), download_cached);
                save_update_state(&state).await?;
                Ok(format!("Update available: {}", update.version))
            } else {
                if let Ok(mut slot) = pending.lock() {
                    *slot = None;
                }
                record_check_result(&mut state, None, false);
                save_update_state(&state).await?;
                Ok("No updates available".to_string())
            }
        }
        Err(e) => {
            save_update_state(&state).await?;
            Err(format!("Failed to check for updates: {}", e))
        }
    }
}

#[cfg(target_os = "macos")]
fn schedule_macos_update_relaunch(app_handle: &AppHandle) -> std::io::Result<Option<std::process::Child>> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let env = app_handle.env();
    let executable = tauri::process::current_binary(&env)?;
    let Some(bundle) = executable
        .ancestors()
        .nth(3)
        .filter(|bundle| bundle.extension().is_some_and(|ext| ext == "app"))
    else {
        return Ok(None);
    };

    // The helper waits for EOF when this process exits. Opening the bundle
    // earlier can activate the old process or create a second Dock icon.
    let helper = Command::new("/bin/sh")
        .args(["-c", "read -r unused; exec /usr/bin/open \"$@\"", "valthorne-relaunch"])
        .arg(bundle)
        .arg("--args")
        .args(env.args_os.iter().skip(1))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    Ok(Some(helper))
}

#[tauri::command]
pub async fn install_update(app_handle: AppHandle, pending: State<'_, PendingUpdateState>) -> Result<UpdateInstallOutcome, String> {
    use tauri_plugin_updater::UpdaterExt;

    if install_location_blocks_update() {
        return Ok(UpdateInstallOutcome {
            installed: false,
            message: MOVE_TO_APPLICATIONS.to_string(),
        });
    }

    // Reuse the `Update` that downloaded `bytes` instead of re-checking.
    let cached = pending.lock().ok().and_then(|mut slot| slot.take());

    let (update, cached_bytes) = match cached {
        Some(p) => (p.update, Some(p.bytes)),
        None => {
            let updater = app_handle.updater().map_err(|e| format!("Failed to get updater: {}", e))?;
            match updater.check().await {
                Ok(Some(update)) => (update, None),
                Ok(None) => {
                    // Nothing to install: the stored state was pointing at a version
                    // that is already installed, so drop it instead of asking again.
                    clear_update_state().await?;
                    return Ok(UpdateInstallOutcome {
                        installed: false,
                        message: "No update available to install".to_string(),
                    });
                }
                Err(e) => return Err(format!("Failed to check for updates: {}", e)),
            }
        }
    };

    app_handle.emit("update-install-start", ()).unwrap_or_default();

    // Clear the pending update *before* installing: on Windows the installer
    // terminates this process, so anything after `install` may never run. If the
    // install fails, the next startup check finds the update again.
    clear_update_state().await.ok();

    let result = match cached_bytes {
        Some(bytes) => {
            log::info!("Installing already downloaded update {}", update.version);
            let _ = app_handle.emit("update-install-complete", ());
            update.install(bytes).map_err(|e| format!("Failed to install update: {}", e))
        }
        None => {
            log::info!("No cached package for {}, downloading before install", update.version);
            let mut progress = DownloadProgress::default();
            update
                .download_and_install(
                    |chunk_length, content_length| {
                        if let Some(percentage) = progress.advance(chunk_length, content_length) {
                            let _ = app_handle.emit("update-download-progress", percentage);
                        }
                    },
                    || {
                        let _ = app_handle.emit("update-install-complete", ());
                    },
                )
                .await
                .map_err(|e| format!("Failed to install update: {}", e))
        }
    };

    if let Err(e) = result {
        log::error!("Update install failed: {}", e);
        return Err(e);
    }

    // On Windows the installer exits the app on its own; on macOS and Linux the new
    // bundle is only swapped in place, so the running process has to be restarted.
    //
    // `app_handle.restart()` is called here from an async command, i.e. off Tauri's
    // main thread, which routes through `request_exit` + a `restart_on_exit` flag
    // instead of restarting immediately. That path has a known race on macOS where
    // the process exits before the relaunch is spawned, so the app just quits
    // (https://github.com/tauri-apps/tauri/issues/11392, #13923). Calling
    // `cleanup_before_exit` + `process::restart` directly, the same way `restart()`
    // itself does when invoked from the main thread, avoids that race.
    #[cfg(not(target_os = "windows"))]
    {
        log::info!("Update installed, restarting app");
        #[cfg(target_os = "macos")]
        match schedule_macos_update_relaunch(&app_handle) {
            Ok(Some(_helper)) => {
                // Keep the helper’s stdin open until process exit.
                app_handle.cleanup_before_exit();
                std::process::exit(0);
            }
            Ok(None) => {}
            Err(error) => log::warn!("Could not schedule macOS bundle relaunch: {error}"),
        }

        app_handle.cleanup_before_exit();
        tauri::process::restart(&app_handle.env());
    }

    #[cfg(target_os = "windows")]
    Ok(UpdateInstallOutcome {
        installed: true,
        message: "Update installed successfully".to_string(),
    })
}

fn launcher_config_path() -> std::path::PathBuf {
    crate::utils::valthorne_dir().join("launcher.json")
}

fn update_state_path() -> std::path::PathBuf {
    crate::utils::valthorne_dir().join("update_state.json")
}

async fn load_launcher_config() -> LauncherConfig {
    let path = launcher_config_path();
    
    // Try to load from launcher.json
    if let Ok(text) = tokio::fs::read_to_string(&path).await {
        if let Ok(mut config) = serde_json::from_str::<LauncherConfig>(&text) {
            // Ensure the current version is correct
            let real_version = env!("CARGO_PKG_VERSION").to_string();
            config.update_state.current_version = real_version;
            // Parallel GC is no longer offered: it only hurt frame times
            if config.advanced_config.garbage_collector == "Parallel" {
                config.advanced_config.garbage_collector = crate::models::default_gc();
            }
            return config;
        }
    }

    // If it doesn't exist, try to migrate from old files
    let mut config = LauncherConfig::default();

    // Migrate update_state from update_state.json
    if let Some(old_state) = read_update_state_file().await {
        config.update_state = old_state;
        let real_version = env!("CARGO_PKG_VERSION").to_string();
        config.update_state.current_version = real_version;
    }

    // Migrate ram_config from ram_config.json
    if let Ok((min_ram, max_ram)) = load_ram_config_legacy().await {
        config.ram_config = RamConfig { min_ram, max_ram, custom: false };
    }

    // Migrate advanced_config from advanced_config.json
    if let Ok((jvm_args, gc, width, height)) = load_advanced_config_legacy().await {
        config.advanced_config = AdvancedConfig {
            jvm_args,
            garbage_collector: gc,
            window_width: width,
            window_height: height,
        };
    }

    // Save the unified config
    let _ = save_launcher_config_internal(&config).await;
    
    config
}

async fn save_launcher_config_internal(config: &LauncherConfig) -> Result<(), String> {
    let path = launcher_config_path();
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    }
    
    let mut config_to_save = config.clone();
    config_to_save.last_updated = chrono::Utc::now().to_rfc3339();
    
    let data = serde_json::to_string_pretty(&config_to_save).map_err(|e| e.to_string())?;
    tokio::fs::write(&path, data).await.map_err(|e| e.to_string())
}

async fn load_ram_config_legacy() -> Result<(f64, f64), String> {
    use std::fs;
    let config_dir = dirs::config_dir().ok_or("Could not find config directory")?.join("ValthorneClient");
    let config_file = config_dir.join("ram_config.json");
    if !config_file.exists() {
        return Err("File not found".to_string());
    }
    let config_content = fs::read_to_string(&config_file).map_err(|e| format!("Failed to read config file: {}", e))?;
    let config: serde_json::Value = serde_json::from_str(&config_content).map_err(|e| format!("Failed to parse config file: {}", e))?;
    let min_ram = config["min_ram"].as_f64().unwrap_or(2.0);
    let max_ram = config["max_ram"].as_f64().unwrap_or(4.0);
    Ok((min_ram, max_ram))
}

async fn load_advanced_config_legacy() -> Result<(String, String, u32, u32), String> {
    use std::fs;
    let config_dir = dirs::config_dir().ok_or("Could not find config directory")?.join("ValthorneClient");
    let config_file = config_dir.join("advanced_config.json");
    if !config_file.exists() {
        return Err("File not found".to_string());
    }
    let config_content = fs::read_to_string(&config_file).map_err(|e| format!("Failed to read config file: {}", e))?;
    let config: serde_json::Value = serde_json::from_str(&config_content).map_err(|e| format!("Failed to parse config file: {}", e))?;
    let jvm_args = config["jvm_args"].as_str().unwrap_or("").to_string();
    let garbage_collector = config["garbage_collector"].as_str().unwrap_or("G1").to_string();
    let window_width = config["window_width"].as_u64().unwrap_or(1280) as u32;
    let window_height = config["window_height"].as_u64().unwrap_or(720) as u32;
    Ok((jvm_args, garbage_collector, window_width, window_height))
}

async fn save_update_state(state: &UpdateState) -> Result<(), String> {
    let mut config = load_launcher_config().await;
    config.update_state = state.clone();
    save_launcher_config_internal(&config).await
}

async fn read_update_state_file() -> Option<UpdateState> {
    let path = update_state_path();
    let Ok(text) = tokio::fs::read_to_string(&path).await else { return None; };
    serde_json::from_str(&text).ok()
}

/// Drops update state that advertises a version we are already running.
///
/// On Windows the installer terminates the app, so the cleanup at the end of
/// `install_update` never runs and the stored state keeps claiming an update is
/// ready to install forever. Returns whether anything was discarded.
fn discard_stale_update_state(state: &mut UpdateState) -> bool {
    let Some(available) = state.available_version.as_deref() else {
        return false;
    };

    let is_stale = match (
        semver::Version::parse(available),
        semver::Version::parse(&state.current_version),
    ) {
        (Ok(available), Ok(current)) => available <= current,
        // Unparseable versions: only discard on an exact match, never guess.
        _ => available == state.current_version,
    };

    if is_stale {
        state.available_version = None;
        state.downloaded = false;
        state.download_ready = false;
        state.manual_download = false;
    }

    is_stale
}

async fn load_update_state() -> UpdateState {
    let config = load_launcher_config().await;
    let mut state = config.update_state;
    state.current_version = env!("CARGO_PKG_VERSION").to_string();

    if discard_stale_update_state(&mut state) {
        log::info!("Discarded update state for already-installed {}", state.current_version);
        let _ = save_update_state(&state).await;
    }

    state
}

#[tauri::command]
pub async fn get_update_state() -> Result<UpdateState, String> {
    let mut state = load_update_state().await;
    state.current_version = env!("CARGO_PKG_VERSION").to_string();
    Ok(state)
}

/// Clears any pending update from the persisted state (`launcher.json`).
///
/// Note this is not the legacy `update_state.json`, which is only read once to
/// migrate into `launcher.json` and is never written again.
#[tauri::command]
pub async fn clear_update_state() -> Result<String, String> {
    let mut state = load_update_state().await;
    state.available_version = None;
    state.downloaded = false;
    state.download_ready = false;
    state.manual_download = false;
    save_update_state(&state).await?;
    Ok("ok".to_string())
}

#[tauri::command]
pub async fn download_update_silent(
    app_handle: AppHandle,
    manual: Option<bool>,
    pending: State<'_, PendingUpdateState>,
) -> Result<String, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app_handle.updater().map_err(|e| format!("Failed to get updater: {}", e))?;
    let is_manual = manual.unwrap_or(false);
    match updater.check().await {
        Ok(Some(update)) => {
            // Emit the download start event
            let _ = app_handle.emit("update-download-start", ());

            // Download the update with callbacks to report progress
            let mut progress = DownloadProgress::default();
            let bytes = update.download(
                |chunk_length, content_length| {
                    if let Some(percentage) = progress.advance(chunk_length, content_length) {
                        let _ = app_handle.emit("update-download-progress", percentage);
                    }
                },
                || {
                    let _ = app_handle.emit("update-download-complete", ());
                }
            ).await.map_err(|e| format!("Failed to download update: {}", e))?;

            if let Ok(mut slot) = pending.lock() {
                *slot = Some(PendingUpdate { update: update.clone(), bytes });
            }

            // Update the state to indicate that the download is ready
            let mut state = load_update_state().await;
            state.available_version = Some(update.version.clone());
            state.downloaded = true;
            state.download_ready = true;
            state.manual_download = is_manual;
            save_update_state(&state).await?;
            Ok("downloaded successfully".to_string())
        }
        Ok(None) => Ok("no-update".to_string()),
        Err(e) => Err(format!("Failed to check for updates: {}", e))
    }
}
#[tauri::command]
pub async fn download_instance_assets(
    instance_id: String,
    minecraft_version: String,
    app_handle: AppHandle,
    state: State<'_, Arc<Mutex<bool>>>
) -> Result<String, String> {
    if let Ok(mut downloading) = state.lock() {
        *downloading = true;
    }

    let result = prepare_instance_assets(instance_id, minecraft_version, app_handle).await.map(|_| "ok".to_string());

    if let Ok(mut downloading) = state.lock() {
        *downloading = false;
    }

    result
}

fn emit_stage(app_handle: &AppHandle, percentage: u32, status: &str) {
    let _ = app_handle.emit("asset-download-progress", serde_json::json!({
        "current": percentage,
        "total": 100,
        "percentage": percentage,
        "current_file": "",
        "status": status
    }));
}

pub(crate) async fn prepare_instance_assets(
    instance_id: String,
    minecraft_version: String,
    app_handle: AppHandle,
) -> Result<crate::launch_preparation::PreparedAssets, String> {
    let instance_dir = crate::utils::valthorne_dir().join(&instance_id);
    let _ = tokio::fs::create_dir_all(instance_dir.join("libraries")).await;
    let _ = tokio::fs::create_dir_all(instance_dir.join("mods")).await;
    emit_stage(&app_handle, 0, "Starting");
    let manifest = crate::dist::fetch_manifest().await?;
    if manifest.minecraft_version != minecraft_version {
        return Err("Distribution version changed; reload the launcher before launching".to_string());
    }
    emit_stage(&app_handle, 1, "Instance");
    crate::dist::sync_instance(&app_handle, &instance_dir, &manifest, (1.0, 10.0)).await?;
    emit_stage(&app_handle, 10, "Version");
    crate::instances::ensure_minecraft_client_present(&instance_dir, &minecraft_version).await?;

    let mut installed_mod_loader_version_id: Option<String> = None;
    if let Some(mod_loader) = manifest.mod_loader.as_ref() {
        emit_stage(&app_handle, 12, "ModLoader");
        installed_mod_loader_version_id = crate::instances::install_mod_loader(&minecraft_version, mod_loader, &instance_dir).await?;
    }

    emit_stage(&app_handle, 20, "Mojang");
    let asset_index_id = crate::instances::ensure_assets_present(&app_handle, &instance_dir, &minecraft_version, (20.0, 85.0)).await?;

    emit_stage(&app_handle, 85, "Libraries");
    crate::instances::ensure_version_libraries(&instance_dir, &minecraft_version).await?;
    if let Some(version_id) = &installed_mod_loader_version_id {
        crate::instances::ensure_mod_loader_libraries(&instance_dir, version_id).await?;
    }

    let cleanup_dir = instance_dir.clone();
    let cleanup_version = minecraft_version.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let outdated = std::fs::read_dir(cleanup_dir.join("versions")).into_iter().flatten().flatten()
            .filter(|entry| entry.path().is_dir())
            .any(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                name != cleanup_version && Some(&name) != installed_mod_loader_version_id.as_ref()
            });
        if outdated {
            let removed = crate::maintenance::cleanup_old_versions(&cleanup_dir, &cleanup_version, installed_mod_loader_version_id.as_deref());
            log::info!("Removed {removed} files left by earlier game versions");
        }
    })
    .await;

    emit_stage(&app_handle, 100, "Completed");
    let _ = app_handle.emit("asset-download-completed", serde_json::json!({ "phase": "complete" }));

    Ok(crate::launch_preparation::PreparedAssets { asset_index_id })
}

#[tauri::command]
pub async fn load_distribution_manifest() -> Result<DistributionManifest, String> {
    let manifest = crate::dist::fetch_manifest().await?;

    let asset = |predicate: &dyn Fn(&str) -> bool| {
        manifest.files.iter()
            .find(|f| f.kind == "asset" && predicate(&f.path.to_lowercase()))
            .map(|f| f.path.clone())
    };
    let summary = InstanceSummary {
        id: DISTRIBUTION_INSTANCE_ID.to_string(),
        name: manifest.name.clone(),
        description: manifest.description.clone(),
        version: manifest.version.clone(),
        minecraft_version: manifest.minecraft_version.clone(),
        icon: asset(&|p| p.contains("icon")),
        background: asset(&|p| p.contains("background") && !p.ends_with(".mp4")),
        background_video: asset(&|p| p.ends_with(".mp4")),
        last_updated: Some(manifest.published_at.clone()),
        instance_url: String::new(),
        mod_loader: manifest.mod_loader.clone(),
    };

    Ok(DistributionManifest {
        distribution: DistributionInfo {
            name: manifest.name,
            version: manifest.version,
            description: manifest.description,
            base_url: String::new(),
            last_updated: manifest.published_at,
        },
        instances: vec![summary],
    })
}

/// Ensures the instance's background video is downloaded locally and returns its path.
///
/// Returns a path (not the video bytes) so the frontend can build an `asset://` URL with
/// `convertFileSrc` and let the webview stream it straight from disk, instead of the whole
/// file (tens/hundreds of MB) being read into memory and serialized across the IPC bridge.
#[tauri::command]
pub async fn get_instance_background_video(
    app_handle: AppHandle,
    instance_id: String,
    video_path: String,
) -> Result<String, String> {
    let instance_dir = crate::utils::valthorne_dir().join(&instance_id);
    let manifest = crate::dist::fetch_manifest().await?;
    let path = crate::dist::ensure_asset(&app_handle, &instance_dir, &manifest, &video_path).await?;
    Ok(path.to_string_lossy().to_string())
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct ProfileResponse {
    pub status: String,
    pub profile: Option<serde_json::Value>,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[tauri::command]
pub async fn get_minecraft_profile_safe(access_token: String) -> Result<ProfileResponse, String> {
    let client = &crate::http_client::HTTP_CLIENT;
    let response = client
        .get("https://api.minecraftservices.com/minecraft/profile")
        .header("Accept", "application/json")
        .header("User-Agent", crate::MINECRAFT_SERVICES_USER_AGENT)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to send request: {}", e))?;
    if response.status().as_u16() == 401 {
        return Ok(ProfileResponse { status: "Err".into(), profile: None, code: Some("PROFILE_401".into()), message: Some("Unauthorized".into()) });
    }
    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        return Ok(ProfileResponse { status: "Err".into(), profile: None, code: Some("PROFILE_OTHER".into()), message: Some(error_text) });
    }
    let json = response.json::<serde_json::Value>().await.map_err(|e| format!("Failed to parse profile json: {}", e))?;
    Ok(ProfileResponse { status: "Ok".into(), profile: Some(json), code: None, message: None })
}

#[tauri::command]
pub async fn save_advanced_config(
    jvm_args: String,
    garbage_collector: String,
    window_width: u32,
    window_height: u32
) -> Result<(), String> {
    let mut config = load_launcher_config().await;
    config.advanced_config = AdvancedConfig {
        jvm_args,
        garbage_collector,
        window_width,
        window_height,
    };
    save_launcher_config_internal(&config).await
}

#[tauri::command]
pub async fn load_advanced_config() -> Result<(String, String, u32, u32), String> {
    let config = load_launcher_config().await;
    Ok((
        config.advanced_config.jvm_args,
        config.advanced_config.garbage_collector,
        config.advanced_config.window_width,
        config.advanced_config.window_height,
    ))
}

#[tauri::command]
pub async fn save_ram_config(min_ram: f64, max_ram: f64) -> Result<(), String> {
    let mut config = load_launcher_config().await;
    config.ram_config = RamConfig { min_ram, max_ram, custom: true };
    save_launcher_config_internal(&config).await
}

#[tauri::command]
pub async fn load_ram_config() -> Result<(f64, f64), String> {
    let ram = load_launcher_config().await.ram_config;
    // Older builds saved their 2/4 GB default as if the player had picked it
    if !ram.custom && ram.min_ram == 2.0 && ram.max_ram == 4.0 {
        if let Some(recommended) = get_recommended_ram().await {
            return Ok((ram.min_ram, recommended));
        }
    }
    Ok((ram.min_ram, ram.max_ram))
}

/// What the pack asks for, scaled down on machines that cannot spare it.
#[tauri::command]
pub async fn get_recommended_ram() -> Option<f64> {
    let settings = crate::dist::cached_manifest().await?.launch_settings;
    Some(recommended_ram_gb(settings.recommended_ram, settings.min_ram, get_system_ram().ok()?))
}

fn recommended_ram_gb(recommended_mb: u32, min_mb: u32, system_gb: u32) -> f64 {
    let gb = |mb: u32| (f64::from(mb) / 1024.0).round();
    let system = f64::from(system_gb);
    let half = (system * 0.5).floor();
    let ceiling = (system * 0.75).floor().max(2.0);
    gb(recommended_mb).min(half.max(gb(min_mb))).min(ceiling).max(2.0)
}

#[tauri::command]
pub async fn load_preferences() -> Result<Preferences, String> {
    let mut preferences = load_launcher_config().await.preferences;
    // The game owns this one: F11 changes it too, so read what it actually has
    let options = crate::launcher::get_instance_directory(DISTRIBUTION_INSTANCE_ID).join("options.txt");
    if let Some(fullscreen) = tokio::fs::read_to_string(options).await.ok().and_then(|text| option_fullscreen(&text)) {
        preferences.fullscreen = fullscreen;
    }
    Ok(preferences)
}

#[tauri::command]
pub async fn save_preferences(preferences: Preferences) -> Result<(), String> {
    let mut config = load_launcher_config().await;
    let options = crate::launcher::get_instance_directory(DISTRIBUTION_INSTANCE_ID).join("options.txt");
    // Only an existing file is edited: creating it would stop the pack from installing its own
    if let Ok(text) = tokio::fs::read_to_string(&options).await {
        if option_fullscreen(&text) != Some(preferences.fullscreen) {
            tokio::fs::write(&options, with_fullscreen(&text, preferences.fullscreen))
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    config.preferences = preferences;
    save_launcher_config_internal(&config).await
}

fn option_fullscreen(options: &str) -> Option<bool> {
    options.lines().find_map(|line| line.strip_prefix("fullscreen:")).map(|value| value.trim() == "true")
}

fn with_fullscreen(options: &str, fullscreen: bool) -> String {
    let line = format!("fullscreen:{fullscreen}");
    let mut lines: Vec<&str> = options.lines().collect();
    match lines.iter().position(|l| l.starts_with("fullscreen:")) {
        Some(index) => lines[index] = &line,
        None => lines.push(&line),
    }
    lines.join("\n") + "\n"
}

#[tauri::command]
pub async fn save_language(language: String) -> Result<(), String> {
    let mut config = load_launcher_config().await;
    config.language = language;
    save_launcher_config_internal(&config).await
}

#[tauri::command]
pub async fn load_language() -> Result<String, String> {
    let config = load_launcher_config().await;
    Ok(config.language)
}

#[tauri::command]
pub fn get_system_ram() -> Result<u32, String> {
    use sysinfo::System;
    // Only memory is needed; `new_all` would also enumerate every process and disk.
    let mut system = System::new();
    system.refresh_memory();
    let total_memory_bytes = system.total_memory();
    let total_memory_gb = (total_memory_bytes / (1024 * 1024 * 1024)) as u32;
    Ok(std::cmp::max(total_memory_gb, 4))
}

#[tauri::command]
pub async fn stop_minecraft_instance(
    instance_id: String,
    state: State<'_, Arc<Mutex<HashMap<String, u32>>>>
) -> Result<String, String> {
    let pid = {
        let processes = state.lock().map_err(|e| format!("Failed to lock processes: {}", e))?;
        processes.get(&instance_id).copied()
    };
    
    if let Some(pid) = pid {
        #[cfg(target_os = "windows")]
        {
            use std::process::Command;
            use std::os::windows::process::CommandExt;
            let output = Command::new("taskkill")
                .args(&["/PID", &pid.to_string(), "/F", "/T"])
                .creation_flags(0x08000000)
                .output()
                .map_err(|e| format!("Failed to kill process: {}", e))?;
            
            if output.status.success() {
                let mut processes = state.lock().map_err(|e| format!("Failed to lock processes: {}", e))?;
                processes.remove(&instance_id);
    Ok(format!("Minecraft instance {} stopped", instance_id))
            } else {
                Err(format!("Failed to stop process: {}", String::from_utf8_lossy(&output.stderr)))
            }
        }
        
        #[cfg(not(target_os = "windows"))]
        {
            use std::process::Command;
            let output = Command::new("kill")
                .args(&["-9", &pid.to_string()])
                .output()
                .map_err(|e| format!("Failed to kill process: {}", e))?;
            
            if output.status.success() {
                let mut processes = state.lock().map_err(|e| format!("Failed to lock processes: {}", e))?;
                processes.remove(&instance_id);
                Ok(format!("Minecraft instance {} stopped", instance_id))
            } else {
                Err(format!("Failed to stop process: {}", String::from_utf8_lossy(&output.stderr)))
            }
        }
    } else {
        Err(format!("No running Minecraft instance found for {}", instance_id))
    }
}

// ==================== FRONTEND LOGGING ====================

/// Gets the frontend log file path
fn get_frontend_log_path() -> Result<std::path::PathBuf, String> {
    let log_dir = crate::utils::valthorne_dir().join("logs");
    std::fs::create_dir_all(&log_dir)
        .map_err(|e| format!("Failed to create log directory: {}", e))?;
    
    Ok(log_dir.join("frontend.log"))
}

#[tauri::command]
pub async fn log_frontend_error(level: String, message: String, context: Option<String>) -> Result<(), String> {
    let log_path = get_frontend_log_path()?;
    
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let context_str = context.map(|c| format!(" [{}]", c)).unwrap_or_default();
    let log_line = format!("[{}] {}{}: {}\n", timestamp, level.to_uppercase(), context_str, message);
    
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("Failed to open log file: {}", e))?;
    
    file.write_all(log_line.as_bytes())
        .map_err(|e| format!("Failed to write to log file: {}", e))?;
    
    match level.to_lowercase().as_str() {
        "error" => log::error!("[Frontend]{} {}", context_str, message),
        "warn" => log::warn!("[Frontend]{} {}", context_str, message),
        "info" => log::info!("[Frontend]{} {}", context_str, message),
        _ => log::debug!("[Frontend]{} {}", context_str, message),
    }
    
    Ok(())
}

#[tauri::command]
pub async fn get_frontend_logs() -> Result<String, String> {
    let log_path = get_frontend_log_path()?;
    
    if !log_path.exists() {
        return Ok(String::from("No logs available yet."));
    }
    
    std::fs::read_to_string(&log_path)
        .map_err(|e| format!("Failed to read log file: {}", e))
}

#[tauri::command]
pub async fn clear_frontend_logs() -> Result<(), String> {
    let log_path = get_frontend_log_path()?;
    
    if log_path.exists() {
        std::fs::remove_file(&log_path)
            .map_err(|e| format!("Failed to clear log file: {}", e))?;
    }
    
    Ok(())
}

// DevTools are only attached in debug builds (the `devtools` Tauri feature that would
// force-attach them in release is intentionally not enabled), so this command is a no-op
// in production regardless of who calls it.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn toggle_devtools(app_handle: tauri::AppHandle) -> Result<(), String> {
    let window = app_handle.get_webview_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;

    // Toggle DevTools: open if closed, close if open
    if window.is_devtools_open() {
        window.close_devtools();
    } else {
        window.open_devtools();
    }

    Ok(())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn toggle_devtools(_app_handle: tauri::AppHandle) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn open_frontend_log_folder() -> Result<(), String> {
    let log_path = get_frontend_log_path()?;
    let log_dir = log_path.parent()
        .ok_or_else(|| "Failed to get log directory".to_string())?;
    
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    Ok(())
}

#[tauri::command]
pub async fn open_backend_log_folder() -> Result<(), String> {
    use crate::logging::Logger;
    
    let log_dir = Logger::get_log_directory()
        .map_err(|e| format!("Failed to get log directory: {}", e))?;
    
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&log_dir)
            .spawn()
            .map_err(|e| format!("Failed to open log folder: {}", e))?;
    }
    
    Ok(())
}

// ========== Discord RPC Commands ==========

#[tauri::command]
pub async fn initialize_discord_rpc() -> Result<String, String> {
    crate::discord_rpc::initialize_discord_rpc()
        .map(|_| "Discord RPC initialized successfully".to_string())
}

#[tauri::command]
pub async fn update_discord_presence(state: String, details: String, button_label: String) -> Result<String, String> {
    crate::discord_rpc::update_discord_presence(&state, &details, &button_label)
        .map(|_| "Discord presence updated successfully".to_string())
}

#[tauri::command]
pub async fn shutdown_discord_rpc() -> Result<String, String> {
    crate::discord_rpc::shutdown_discord_rpc()
        .map(|_| "Discord RPC shut down successfully".to_string())
}

#[tauri::command]
pub async fn is_discord_rpc_enabled() -> Result<bool, String> {
    Ok(crate::discord_rpc::is_discord_rpc_enabled())
}

#[tauri::command]
pub async fn load_discord_rpc_config() -> Result<crate::DiscordRpcConfig, String> {
    let config_path = dirs::config_dir()
        .ok_or("error.config.dir_unavailable")?
        .join("valthorneclient")
        .join("discord_rpc.json");

    if config_path.exists() {
        let content = tokio::fs::read_to_string(&config_path)
            .await
            .map_err(|e| format!("error.config.read_failed|{}", e))?;

        serde_json::from_str(&content)
            .map_err(|e| format!("error.config.parse_failed|{}", e))
    } else {
        Ok(crate::DiscordRpcConfig::default())
    }
}

#[tauri::command]
pub async fn save_discord_rpc_config(enabled: bool) -> Result<String, String> {
    let config = crate::DiscordRpcConfig { enabled };

    let config_dir = dirs::config_dir()
        .ok_or("error.config.dir_unavailable")?
        .join("valthorneclient");

    tokio::fs::create_dir_all(&config_dir)
        .await
        .map_err(|e| format!("error.config.write_failed|{}", e))?;

    let config_path = config_dir.join("discord_rpc.json");
    let content = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("error.config.write_failed|{}", e))?;

    tokio::fs::write(&config_path, content)
        .await
        .map_err(|e| format!("error.config.write_failed|{}", e))?;

    Ok("Configuration saved successfully".to_string())
}


#[cfg(test)]
mod update_state_tests {
    use super::discard_stale_update_state;
    use crate::models::UpdateState;

    fn state(available: Option<&str>, current: &str) -> UpdateState {
        UpdateState {
            available_version: available.map(str::to_string),
            current_version: current.to_string(),
            downloaded: true,
            download_ready: true,
            ..Default::default()
        }
    }

    #[test]
    fn discards_already_installed_version() {
        let mut s = state(Some("1.0.8"), "1.0.8");
        assert!(discard_stale_update_state(&mut s));
        assert!(!s.download_ready);
        assert_eq!(s.available_version, None);
    }

    #[test]
    fn discards_older_than_installed() {
        let mut s = state(Some("1.0.7"), "1.0.8");
        assert!(discard_stale_update_state(&mut s));
    }

    #[test]
    fn keeps_genuinely_newer_version() {
        let mut s = state(Some("1.0.9"), "1.0.8");
        assert!(!discard_stale_update_state(&mut s));
        assert!(s.download_ready);
        assert_eq!(s.available_version.as_deref(), Some("1.0.9"));
    }

    #[test]
    fn keeps_state_without_pending_version() {
        let mut s = state(None, "1.0.8");
        assert!(!discard_stale_update_state(&mut s));
    }
}

#[cfg(test)]
mod updater_flow_tests {
    use super::{is_unreplaceable_mac_location, record_check_result, DownloadProgress};
    use crate::models::UpdateState;
    use std::path::Path;

    #[test]
    fn progress_accumulates_chunks_and_reports_each_percentage_once() {
        let mut progress = DownloadProgress::default();
        assert_eq!(progress.advance(250, Some(1000)), Some(25));
        assert_eq!(progress.advance(1, Some(1000)), None);
        assert_eq!(progress.advance(249, Some(1000)), Some(50));
        assert_eq!(progress.advance(500, Some(1000)), Some(100));
    }

    #[test]
    fn progress_never_exceeds_one_hundred_or_divides_by_zero() {
        let mut progress = DownloadProgress::default();
        assert_eq!(progress.advance(2000, Some(1000)), Some(100));
        assert_eq!(DownloadProgress::default().advance(10, None), None);
        assert_eq!(DownloadProgress::default().advance(10, Some(0)), None);
    }

    #[test]
    fn disk_image_and_translocated_launches_cannot_self_update() {
        let dmg = Path::new("/Volumes/Valthorne Client/Valthorne Client.app/Contents/MacOS/valthorneclient");
        let moved = Path::new("/private/var/folders/xy/T/AppTranslocation/ABC/d/Valthorne Client.app/Contents/MacOS/valthorneclient");
        assert!(is_unreplaceable_mac_location(dmg));
        assert!(is_unreplaceable_mac_location(moved));
    }

    #[test]
    fn installed_apps_can_self_update() {
        let applications = Path::new("/Applications/Valthorne Client.app/Contents/MacOS/valthorneclient");
        let external = Path::new("/Volumes/Games/Applications/Valthorne Client.app/Contents/MacOS/valthorneclient");
        assert!(!is_unreplaceable_mac_location(applications));
        assert!(!is_unreplaceable_mac_location(external));
    }

    fn state() -> UpdateState {
        UpdateState {
            downloaded: true,
            download_ready: true,
            manual_download: true,
            available_version: Some("1.0.0".into()),
            ..Default::default()
        }
    }

    #[test]
    fn a_cached_download_survives_a_recheck_of_the_same_version() {
        let mut s = state();
        record_check_result(&mut s, Some("1.0.0"), true);
        assert!(s.downloaded && s.download_ready && s.manual_download);
        assert_eq!(s.available_version.as_deref(), Some("1.0.0"));
    }

    #[test]
    fn a_missing_download_is_marked_as_not_ready() {
        let mut s = state();
        record_check_result(&mut s, Some("1.0.1"), false);
        assert!(!s.downloaded && !s.download_ready && !s.manual_download);
        assert_eq!(s.available_version.as_deref(), Some("1.0.1"));
    }

    #[test]
    fn no_update_clears_everything() {
        let mut s = state();
        record_check_result(&mut s, None, true);
        assert_eq!(s.available_version, None);
        assert!(!s.downloaded && !s.download_ready);
    }
}

#[cfg(test)]
mod preference_tests {
    use super::{option_fullscreen, recommended_ram_gb, with_fullscreen};

    #[test]
    fn recommended_ram_follows_the_pack_without_starving_the_system() {
        assert_eq!(recommended_ram_gb(8192, 4096, 32), 8.0);
        assert_eq!(recommended_ram_gb(8192, 4096, 16), 8.0);
        assert_eq!(recommended_ram_gb(8192, 4096, 12), 6.0);
        assert_eq!(recommended_ram_gb(8192, 4096, 8), 4.0);
        assert_eq!(recommended_ram_gb(8192, 4096, 4), 3.0);
    }

    #[test]
    fn fullscreen_is_changed_without_touching_other_options() {
        let options = "fov:0.5\nfullscreen:false\nlang:es_es\n";
        assert_eq!(option_fullscreen(options), Some(false));
        assert_eq!(with_fullscreen(options, true), "fov:0.5\nfullscreen:true\nlang:es_es\n");
        assert_eq!(with_fullscreen("fov:0.5\n", true), "fov:0.5\nfullscreen:true\n");
        assert_eq!(option_fullscreen("fov:0.5\n"), None);
    }
}
