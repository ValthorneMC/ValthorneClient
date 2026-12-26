// Valthorne Client
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::env;
 
use std::process::Command;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
 
use tauri::{Emitter, Manager};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

mod logging;
mod platform;
mod sessions;
mod models;
mod versions;
mod launcher;
mod java_install;
mod launch_cancel;
mod launch_preparation;
mod utils;
mod sessions_api;
mod instances;
mod dist;
mod auth_ms;
mod commands;
mod http_client;
mod discord_rpc;
mod server_status;
mod skin_texture;
mod msa_sisu;
pub use models::*;
pub use versions::*;
pub use utils::*;
pub use sessions_api::*;
pub use instances::*;
pub use auth_ms::*;
pub use commands::*;
pub use server_status::*;


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthSession {
    pub access_token: String,
    pub username: String,
    pub uuid: String,
    pub user_type: String,
    pub expires_at: Option<i64>,
    pub refresh_token: Option<String>,
}
 

/// Descriptive User-Agent sent on every request to Mojang's `api.minecraftservices.com`.
/// Mojang's API is known to reject or misbehave on requests carrying a generic/default
/// HTTP client User-Agent (e.g. plain "reqwest/x.y.z") - it expects a real, identifiable
/// app string. Modrinth App's Minecraft client uses the same pattern.
pub const MINECRAFT_SERVICES_USER_AGENT: &str =
    "Valthorne Client (contact: valthornemc@gmail.com)";

#[derive(Serialize, Deserialize)]
#[serde(tag = "status", content = "data")]
pub enum EnsureSessionResponse {
    Ok { session: sessions::Session, refreshed: bool },
    Err { code: String, message: String },
}

#[tauri::command]
async fn launch_minecraft_with_java(
    app_handle: tauri::AppHandle,
    instance_id: String,
    java_path: String,
    minecraft_version: String,
    _java_version: String,
    access_token: String,
    min_ram_gb: Option<f64>,
    max_ram_gb: Option<f64>
) -> Result<String, String> {
    let instance_dir = crate::launcher::get_instance_directory(&instance_id);
    if !instance_dir.exists() {
        return Err(format!("Instance directory does not exist: {}", instance_dir.display()));
    }

    launch_minecraft_with_auth(&app_handle, &instance_id, &minecraft_version, &java_path, &access_token, min_ram_gb, max_ram_gb, None).await
}

#[tauri::command]
async fn prepare_and_launch_minecraft(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, Arc<Mutex<bool>>>,
    instance_id: String,
    java_path: String,
    minecraft_version: String,
    access_token: String,
    min_ram_gb: Option<f64>,
    max_ram_gb: Option<f64>,
    launch_id: Option<u64>,
    cancel: tauri::State<'_, launch_cancel::LaunchCancel>,
) -> Result<String, String> {
    if let Ok(mut downloading) = state.lock() { *downloading = true; }
    let result = cancel.run(launch_id, async {
        let prepared = crate::commands::prepare_instance_assets(instance_id.clone(), minecraft_version.clone(), app_handle.clone()).await?;
        launch_minecraft_with_auth(&app_handle, &instance_id, &minecraft_version, &java_path, &access_token, min_ram_gb, max_ram_gb, Some(prepared)).await
    }).await;
    if let Ok(mut downloading) = state.lock() { *downloading = false; }
    result
}

#[tauri::command]
fn cancel_launch(launch_id: u64, cancel: tauri::State<'_, launch_cancel::LaunchCancel>) {
    cancel.cancel(launch_id);
}

/// Finds the Fabric profile JSON, or falls back to the vanilla version's JSON
fn find_version_json_path(instance_dir: &std::path::Path, minecraft_version: &str) -> Result<std::path::PathBuf, String> {
    if let Some(path) = crate::launcher::find_fabric_version_json(instance_dir) {
        return Ok(path);
    }
    let vanilla_json = instance_dir.join("versions").join(minecraft_version).join(format!("{}.json", minecraft_version));
    if vanilla_json.exists() {
        return Ok(vanilla_json);
    }
    Err(format!("No version JSON found for {}", minecraft_version))
}

async fn launch_minecraft_with_auth(
    app_handle: &tauri::AppHandle,
    instance_id: &str,
    minecraft_version: &str,
    java_path: &str,
    access_token: &str,
    min_ram_gb: Option<f64>,
    max_ram_gb: Option<f64>,
    prepared: Option<crate::launch_preparation::PreparedAssets>,
) -> Result<String, String> {
    let instance_dir = crate::launcher::get_instance_directory(instance_id);

    let asset_index_id = crate::launch_preparation::resolve(prepared, || async {
        ensure_minecraft_client_present(&instance_dir, minecraft_version).await?;
        crate::instances::ensure_version_libraries(&instance_dir, minecraft_version).await?;
        ensure_assets_present(app_handle, &instance_dir, minecraft_version, (0.0, 100.0)).await
    }).await?;

    let _ = std::fs::create_dir_all(instance_dir.join("libraries"));
    let _ = std::fs::create_dir_all(instance_dir.join("mods"));
    
    let version_json_path = find_version_json_path(&instance_dir, minecraft_version)?;
    
    
    let classpath = crate::launcher::build_minecraft_classpath_from_json(&instance_dir, &version_json_path)?;

    let min_ram = min_ram_gb.unwrap_or(2.0);
    let max_ram = max_ram_gb.unwrap_or(4.0);
    
    let (jvm_args_config, gc_config, window_width, window_height) = load_advanced_config().await.unwrap_or((
        String::new(), crate::models::default_gc(), 1280, 720
    ));
    
    let java_version = crate::java_install::required_java_version(&instance_dir, minecraft_version).await;
    let mut jvm_args = crate::launcher::build_minecraft_jvm_args(min_ram, max_ram, java_version, &gc_config, &jvm_args_config)?;
    
    let vanilla_metadata_path = instance_dir.join("versions").join(minecraft_version)
        .join(format!("{minecraft_version}.json"));
    let vanilla_metadata = tokio::fs::read(&vanilla_metadata_path).await
        .map_err(|error| format!("Failed to read Minecraft version metadata: {error}"))?;
    jvm_args.extend(crate::launcher::get_runtime_dir_jvm_args(&instance_dir, &vanilla_metadata));
    jvm_args.extend(crate::launcher::get_mod_loader_jvm_args(&instance_dir));
    

    let profile = crate::auth_ms::get_minecraft_profile_from_token(access_token).await
        .map_err(|e| e.to_string())?;
    let username = profile["name"].as_str().unwrap_or("Player");
    let uuid = profile["id"].as_str().unwrap_or("00000000000000000000000000000000");

    let assets_dir = instance_dir.join("assets");
    let mut mc_args = vec![
        "--username".to_string(), username.to_string(),
        "--uuid".to_string(), uuid.to_string(),
        "--accessToken".to_string(), access_token.to_string(),
        "--version".to_string(), minecraft_version.to_string(),
        "--gameDir".to_string(), instance_dir.to_string_lossy().to_string(),
        "--assetsDir".to_string(), assets_dir.to_string_lossy().to_string(),
        "--assetIndex".to_string(), asset_index_id,
        "--userType".to_string(), "msa".to_string(),
        "--versionType".to_string(), "release".to_string(),
    ];

    mc_args.push("--width".to_string());
    mc_args.push(window_width.to_string());
    mc_args.push("--height".to_string());
    mc_args.push(window_height.to_string());

    let main_class = crate::launcher::select_main_class(&instance_dir);
    
    log::info!("Launching instance {} with main class: {}", instance_id, main_class);
    
    let mut command = Command::new(java_path);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    
    command
        .args(&jvm_args)
        .arg("-cp")
        .arg(&classpath)
        .arg(&main_class)
        .args(&mc_args)
        .current_dir(&instance_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    
    let mut child = command.spawn()
        .map_err(|e| format!("Failed to start Minecraft: {}", e))?;
    
    let pid = child.id();
    
    if let Some(state) = app_handle.try_state::<Arc<Mutex<HashMap<String, u32>>>>() {
        if let Ok(mut processes) = state.lock() {
            processes.insert(instance_id.to_string(), pid);
        }
    } else {
        log::warn!("Failed to get processes state");
    }
    
    if let Some(stdout) = child.stdout.take() {
        use std::io::{BufRead, BufReader};
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().flatten() {
                log::info!("[MC] {}", line);
            }
        });
    }
    
    // Capturar stderr
    if let Some(stderr) = child.stderr.take() {
        use std::io::{BufRead, BufReader};
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().flatten() {
                log::error!("[MC] {}", line);
            }
        });
    }

    let app = app_handle.clone();
    let instance_id_owned = instance_id.to_string();
    let processes_state = if let Some(state) = app_handle.try_state::<Arc<Mutex<HashMap<String, u32>>>>() {
        state.inner().clone()
    } else {
        return Err("Failed to get processes state".to_string());
    };
    std::thread::spawn(move || {
        match child.wait() {
            Ok(status) => {
                log::info!("Minecraft exited for instance {} with status: {:?}", instance_id_owned, status.code());
                if let Ok(mut processes) = processes_state.lock() {
                    processes.remove(&instance_id_owned);
                }
                let _ = app.emit("minecraft_exited", serde_json::json!({ 
                    "instance_id": instance_id_owned,
                    "status": "exited",
                    "code": status.code()
                }));
            }
            Err(e) => {
                log::error!("Error waiting for Minecraft process {}: {}", instance_id_owned, e);
                if let Ok(mut processes) = processes_state.lock() {
                    processes.remove(&instance_id_owned);
                }
                let _ = app.emit("minecraft_exited", serde_json::json!({ 
                    "instance_id": instance_id_owned,
                    "status": "error",
                    "error": e.to_string()
                }));
            }
        }
    });

    Ok("Minecraft launched".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    platform::apply_linux_webkit_workarounds();

    #[cfg(debug_assertions)]
    dotenv::dotenv().ok();

    // Initialize logging system
    if let Err(e) = logging::init_logging() {
        eprintln!("Error initializing logging: {}", e);
    }
    
    log::info!("Starting ValthorneClient...");
    
    // Global state for tracking active downloads
    use std::sync::{Arc, Mutex};
    let is_downloading = Arc::new(Mutex::new(false));
    let minecraft_processes: Arc<Mutex<HashMap<String, u32>>> = Arc::new(Mutex::new(HashMap::new()));
    
    tauri::Builder::default()
        .plugin({
            // Block reload (F5/Ctrl+R) and the DevTools shortcut (Ctrl+Shift+I) in
            // release builds only, so the dev workflow (hot reload, inspecting) is
            // untouched while `pnpm tauri dev` is running.
            let flags = if cfg!(debug_assertions) {
                tauri_plugin_prevent_default::Flags::empty()
            } else {
                tauri_plugin_prevent_default::Flags::RELOAD | tauri_plugin_prevent_default::Flags::DEV_TOOLS
            };
            tauri_plugin_prevent_default::Builder::new()
                .with_flags(flags)
                .build()
        })
        .plugin(tauri_plugin_updater::Builder::default().build())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_os::init())
        .setup(|app| {
            // Set the window title with the version from Cargo.toml
            if let Some(window) = app.get_webview_window("main") {
                let version = app.package_info().version.to_string();
                let title = format!("Valthorne Client v{}", version);
                let _ = window.set_title(&title);
            }
            Ok(())
        })
        .manage(is_downloading)
        .manage(launch_cancel::LaunchCancel::default())
        .manage(minecraft_processes.clone())
        .manage(crate::commands::PendingUpdateState::default())
        .on_window_event(move |window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Batched Info/Debug log lines only flush every few dozen lines now (see
                // logging.rs); make sure whatever's still buffered lands on disk before exit.
                log::logger().flush();
                let app_handle = window.app_handle();
                if let Some(state) = app_handle.try_state::<Arc<Mutex<bool>>>() {
                    if let Ok(downloading) = state.lock() {
                        if *downloading {
                            // Emit event to frontend to show dialog
                            let _ = window.emit("close-requested-during-download", ());
                            api.prevent_close();
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            start_microsoft_auth,
            load_distribution_manifest,
            get_instance_background_video,
            create_instance_directory,
            launch_minecraft_with_java,
            prepare_and_launch_minecraft,
            cancel_launch,
            get_required_java_version_command,
            check_java_version,
            download_java,
            set_downloading_state,
            get_java_path,
            stop_minecraft_instance,
            get_system_ram,
            save_ram_config,
            load_ram_config,
            save_advanced_config,
            load_advanced_config,
            save_language,
            load_language,
            check_for_updates,
            install_update,
            get_update_state,
            download_update_silent,
            save_session,
            get_session,
            get_active_session,
            update_session,
            delete_session,
            clear_all_sessions,
            cleanup_expired_sessions,
            debug_sessions,
            refresh_session,
            get_db_path,
            validate_and_refresh_token,
            ensure_valid_session,
            get_minecraft_profile_safe,
            clear_update_state,
            download_instance_assets,
            // Server status (home screen)
            get_valthorne_server_status,
            // Skin management
            upload_skin_to_mojang,
            create_temp_file,
            save_skin_file,
            get_skins_directory_path,
            load_skin_file,
            delete_skin_file,
            list_skin_files,
            get_player_capes,
            set_active_cape,
            remove_active_cape,
            // Frontend logging
            log_frontend_error,
            get_frontend_logs,
            clear_frontend_logs,
            open_frontend_log_folder,
            open_backend_log_folder,
            toggle_devtools,
            // Discord RPC
            initialize_discord_rpc,
            update_discord_presence,
            shutdown_discord_rpc,
            is_discord_rpc_enabled,
            load_discord_rpc_config,
            save_discord_rpc_config
        ])
        .run(tauri::generate_context!())
        .expect("error while running valthorne client");
}