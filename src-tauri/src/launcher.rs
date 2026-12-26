use anyhow::Result;
use std::path::{Path, PathBuf};

/// Automatically finds or installs the Java executable for a specific Minecraft version
pub async fn find_or_install_java_for_minecraft(instance_dir: &Path, mc_version: &str) -> Result<String, String> {
    let required_java_version = crate::java_install::required_java_version(instance_dir, mc_version).await;

    // Check whether the required version already exists in runtime
    let java_path = crate::utils::java_executable_for_version(&required_java_version.to_string());

    if java_path.exists() {
        return Ok(java_path.to_string_lossy().to_string());
    }
    
    log::warn!("⚠️  Java {} not found, required for Minecraft {}", required_java_version, mc_version);
    log::info!("🔽 Downloading Java {} automatically...", required_java_version);
    
    download_java_silent(required_java_version).await?;

    // Resolve again: the layout is only known once extracted (macOS JDKs live
    // under Contents/Home instead of bin/)
    let java_path = crate::utils::java_executable_for_version(&required_java_version.to_string());
    if java_path.exists() {
        return Ok(java_path.to_string_lossy().to_string());
    }

    Err(format!(
        "Error al instalar Java {}. Por favor, intente instalarlo manualmente.",
        required_java_version
    ))
}

/// Downloads and installs Java without a user interface
async fn download_java_silent(java_version: u8) -> Result<(), String> {
    crate::java_install::install(&java_version.to_string(), std::sync::Arc::new(|_, _| {})).await
}

pub fn build_minecraft_classpath_from_json(instance_dir: &Path, version_json_path: &Path) -> Result<String, String> {
    let json_content = std::fs::read_to_string(version_json_path)
        .map_err(|e| format!("Failed to read version JSON: {}", e))?;
    let version_info: serde_json::Value = serde_json::from_str(&json_content)
        .map_err(|e| format!("Failed to parse version JSON: {}", e))?;
    
    // Use HashMap to deduplicate by artifact (not by full path)
    // Key = "groupId:artifactId:classifier" to allow different versions but keep classifiers separate
    // This ensures Fabric's asm-9.9 overrides vanilla's asm-9.6, but lwjgl:natives-windows != lwjgl
    let mut jar_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let libs_dir = instance_dir.join("libraries");
    let classpath_separator = if cfg!(target_os = "windows") { ";" } else { ":" };
    
    // Check if this JSON inherits from another (Fabric inherits from vanilla MC)
    if let Some(inherits_from) = version_info.get("inheritsFrom").and_then(|v| v.as_str()) {
        // Parse the base JSON first (e.g., 1.21.8.json) to get LWJGL and other base libraries
        let base_json_path = instance_dir
            .join("versions")
            .join(inherits_from)
            .join(format!("{}.json", inherits_from));
        
        if base_json_path.exists() {
            let base_json_content = std::fs::read_to_string(&base_json_path)
                .map_err(|e| format!("Failed to read base version JSON: {}", e))?;
            let base_version_info: serde_json::Value = serde_json::from_str(&base_json_content)
                .map_err(|e| format!("Failed to parse base version JSON: {}", e))?;
            
            // Parse libraries from base JSON
            if let Some(libraries) = base_version_info.get("libraries").and_then(|v| v.as_array()) {
                for lib in libraries {
                    add_library_to_classpath(lib, &libs_dir, &mut jar_map)?;
                }
            }
        }
    }
    
    // Parse libraries from the mod loader JSON (Fabric specific libraries)
    // These OVERRIDE base libraries with same artifact ID (e.g., asm-9.9 overrides asm-9.6)
    if let Some(libraries) = version_info.get("libraries").and_then(|v| v.as_array()) {
        for lib in libraries {
            add_library_to_classpath(lib, &libs_dir, &mut jar_map)?;
        }
    }
    
    // The client jar comes from the vanilla version the Fabric profile inherits from.
    let client_version = version_info.get("inheritsFrom")
        .and_then(|v| v.as_str())
        .or_else(|| version_info.get("id").and_then(|v| v.as_str()))
        .ok_or("Version ID not found in JSON")?;

    let client_jar = instance_dir.join("versions").join(client_version).join(format!("{}.jar", client_version));
    if client_jar.exists() {
        let normalized = dunce::canonicalize(&client_jar).unwrap_or(client_jar.clone());
        let normalized_str = if cfg!(target_os = "windows") {
            normalized.to_string_lossy()
                .strip_prefix("\\\\?\\").unwrap_or(&normalized.to_string_lossy())
                .replace("/", "\\")
        } else {
            normalized.to_string_lossy().to_string()
        };
        jar_map.insert("minecraft:client".to_string(), normalized_str);
    }

    if jar_map.is_empty() {
        return Err("No jars found for classpath".to_string());
    }
    
    // Convert HashMap values to Vec
    // Mods are not on the classpath: Fabric loads them from mods/ and from -Dfabric.addMods.
    let jars: Vec<String> = jar_map.into_values().collect();

    Ok(jars.join(classpath_separator))
}

/// Helper function to add a library to the classpath, respecting `include_in_classpath`
/// Uses HashMap with key = "groupId:artifactId:classifier" for proper deduplication
/// This allows Fabric's asm-9.9 to override vanilla's asm-9.6, while keeping lwjgl:natives-windows separate
fn add_library_to_classpath(lib: &serde_json::Value, libs_dir: &Path, jars: &mut std::collections::HashMap<String, String>) -> Result<(), String> {
    // Check `include_in_classpath` field (default true if not present)
    let include_in_classpath = lib.get("include_in_classpath")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    
    if !include_in_classpath {
        return Ok(());
    }

    // Skip libraries whose rules exclude this platform, so natives left over from
    // another OS/arch never leak into the classpath
    if !crate::versions::is_library_value_allowed(
        lib,
        crate::utils::minecraft_os_name(),
        crate::utils::minecraft_os_arch(),
    ) {
        return Ok(());
    }

    // Get library name (Maven coordinates: groupId:artifactId:version[:classifier][:extension])
    if let Some(name) = lib.get("name").and_then(|v| v.as_str()) {
        // Extract key = "groupId:artifactId:classifier" (without version)
        // Examples:
        //   "org.ow2.asm:asm:9.6" -> key = "org.ow2.asm:asm"
        //   "org.lwjgl:lwjgl-tinyfd:3.3.1:natives-windows" -> key = "org.lwjgl:lwjgl-tinyfd:natives-windows"
        let parts: Vec<&str> = name.split(':').collect();
        let key = if parts.len() >= 4 {
            // Has classifier: groupId:artifactId:classifier
            format!("{}:{}:{}", parts[0], parts[1], parts[3])
        } else if parts.len() >= 2 {
            // No classifier: groupId:artifactId
            format!("{}:{}", parts[0], parts[1])
        } else {
            // Invalid format, use full name as key
            name.to_string()
        };
        
        // Check if library has downloads.artifact (main JAR)
        if let Some(artifact) = lib.get("downloads")
            .and_then(|d| d.get("artifact"))
            .and_then(|a| a.get("path"))
            .and_then(|p| p.as_str())
        {
            // Use the path from JSON (already in correct format)
            let full_path = libs_dir.join(artifact);
            if full_path.exists() {
                let normalized = dunce::canonicalize(&full_path)
                    .unwrap_or(full_path.clone());
                let normalized_str = if cfg!(target_os = "windows") {
                    normalized.to_string_lossy()
                        .strip_prefix("\\\\?\\").unwrap_or(&normalized.to_string_lossy())
                        .replace("/", "\\")
                } else {
                    normalized.to_string_lossy().to_string()
                };
                jars.insert(key, normalized_str);
            }
        } else {
            // Fallback: Convert Maven coordinates to path
            let lib_path = maven_to_path(name)?;
            let full_path = libs_dir.join(&lib_path);
            
            if full_path.exists() {
                let normalized = dunce::canonicalize(&full_path)
                    .unwrap_or(full_path.clone());
                let normalized_str = if cfg!(target_os = "windows") {
                    normalized.to_string_lossy()
                        .strip_prefix("\\\\?\\").unwrap_or(&normalized.to_string_lossy())
                        .replace("/", "\\")
                } else {
                    normalized.to_string_lossy().to_string()
                };
                jars.insert(key, normalized_str);
            }
        }
    }
    
    Ok(())
}

/// Converts Maven coordinates to file path
/// Example: org.example:artifact:1.0 -> org/example/artifact/1.0/artifact-1.0.jar
pub(crate) fn maven_to_path(maven_coords: &str) -> Result<String, String> {
    let parts: Vec<&str> = maven_coords.split(':').collect();
    if parts.len() < 3 {
        return Err(format!("Invalid Maven coordinates: {}", maven_coords));
    }
    
    let group = parts[0].replace('.', "/");
    let artifact = parts[1];
    let version = parts[2];
    let classifier = if parts.len() > 3 { format!("-{}", parts[3]) } else { String::new() };
    
    Ok(format!("{}/{}/{}/{}-{}{}.jar", group, artifact, version, artifact, version, classifier))
}

const ACTIVE_FABRIC_PROFILE: &str = ".valthorne-fabric";

pub fn fabric_version_json_path(instance_dir: &Path, version_id: &str) -> PathBuf {
    instance_dir.join("versions").join(version_id).join(format!("{version_id}.json"))
}

/// Records which profile the manifest asked for. Profiles of earlier Minecraft or loader
/// versions stay in `versions/`, so scanning that folder cannot tell which one to launch.
pub fn set_active_fabric_version(instance_dir: &Path, version_id: &str) -> Result<(), String> {
    std::fs::write(instance_dir.join("versions").join(ACTIVE_FABRIC_PROFILE), version_id)
        .map_err(|e| format!("Failed to save the active Fabric profile: {}", e))
}

/// Path of the active Fabric profile JSON (`versions/fabric-loader-*/...json`). Instances
/// prepared before the active profile was recorded fall back to the first one found.
pub fn find_fabric_version_json(instance_dir: &Path) -> Option<PathBuf> {
    if let Ok(id) = std::fs::read_to_string(instance_dir.join("versions").join(ACTIVE_FABRIC_PROFILE)) {
        let json = fabric_version_json_path(instance_dir, id.trim());
        if json.exists() {
            return Some(json);
        }
    }

    let entries = std::fs::read_dir(instance_dir.join("versions")).ok()?;
    entries.flatten().find_map(|entry| {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("fabric-loader-") {
            return None;
        }
        let json = entry.path().join(format!("{name}.json"));
        json.exists().then_some(json)
    })
}

pub fn select_main_class(instance_dir: &Path) -> String {
    find_fabric_version_json(instance_dir)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("mainClass").and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_else(|| "net.fabricmc.loader.impl.launch.knot.KnotClient".to_string())
}

/// JVM arguments declared by the Fabric profile, plus `-Dfabric.addMods` so the pack's
/// jars load from `libraries/valthorne` while `mods/` stays free for the player.
pub fn get_mod_loader_jvm_args(instance_dir: &Path) -> Vec<String> {
    let mut args = Vec::new();

    let profile = find_fabric_version_json(instance_dir)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());

    if let Some(jvm) = profile.as_ref().and_then(|p| p.get("arguments")).and_then(|a| a.get("jvm")).and_then(|j| j.as_array()) {
        let library_directory = instance_dir.join("libraries").to_string_lossy().to_string();
        let separator = if cfg!(target_os = "windows") { ";" } else { ":" };
        for arg in jvm.iter().filter_map(|a| a.as_str()) {
            let arg = arg
                .replace("${library_directory}", &library_directory)
                .replace("${classpath_separator}", separator)
                .replace("${launcher_name}", "ValthorneClient")
                .replace("${launcher_version}", env!("CARGO_PKG_VERSION"));
            if !arg.trim().is_empty() && !arg.contains("${") {
                args.push(arg);
            }
        }
    }

    args.push(format!("-Dfabric.addMods={}", crate::dist::mods_store_dir(instance_dir).to_string_lossy()));
    args
}

/// Heap sizes in MB. Whole gigabytes used to be truncated (1.5 GB became 1), and a minimum
/// above the maximum makes the JVM refuse to start, so the minimum is capped at the maximum.
fn heap_sizes_mb(min_ram_gb: f64, max_ram_gb: f64) -> (u32, u32) {
	let to_mb = |gb: f64| (gb.max(0.0) * 1024.0).round() as u32;
	let max_mb = to_mb(max_ram_gb).max(512);
	let min_mb = to_mb(min_ram_gb).clamp(256, max_mb);
	(min_mb, max_mb)
}

/// Where LWJGL, JNA and Netty unpack their native libraries, plus the launcher identity.
///
/// Left alone they extract into the system temp dir, which many Linux setups mount
/// `noexec`; loading the library from there fails with an `UnsatisfiedLinkError`.
pub fn get_runtime_dir_jvm_args(instance_dir: &Path, metadata: &[u8]) -> Vec<String> {
	use sha1::{Digest, Sha1};

	// Keep extracted libraries tied to the metadata that selected their JARs.
	let revision = crate::instances::hex_digest(Sha1::digest(metadata));
	let natives = instance_dir.join("natives").join(revision);
	let _ = std::fs::create_dir_all(&natives);
	let natives = natives.to_string_lossy();

	vec![
		format!("-Dorg.lwjgl.system.SharedLibraryExtractPath={}", natives),
		format!("-Djna.tmpdir={}", natives),
		format!("-Dio.netty.native.workdir={}", natives),
		"-Dminecraft.launcher.brand=ValthorneClient".to_string(),
		format!("-Dminecraft.launcher.version={}", env!("CARGO_PKG_VERSION")),
	]
}

pub fn build_minecraft_jvm_args(
	min_ram_gb: f64,
	max_ram_gb: f64,
	java_version: u8,
	garbage_collector: &str,
	additional_jvm_args: &str
) -> Result<Vec<String>, String> {
	let (min_mb, max_mb) = heap_sizes_mb(min_ram_gb, max_ram_gb);
	let mut args = vec![
		format!("-Xmx{}M", max_mb),
		format!("-Xms{}M", min_mb),
		"-XX:+UnlockExperimentalVMOptions".to_string(),
	];

	// macOS requires GLFW to run on the main thread, otherwise LWJGL aborts on
	// startup. The dock name keeps the app from showing up as "java".
	#[cfg(target_os = "macos")]
	{
		args.push("-XstartOnFirstThread".to_string());
		args.push("-Dapple.awt.application.name=Valthorne".to_string());
	}

	// A collector flag in the extra arguments replaces ours: the JVM refuses to
	// start when two different collectors are selected.
	let has_own_collector = additional_jvm_args
		.split_whitespace()
		.any(|arg| arg.starts_with("-XX:+Use") && arg.ends_with("GC"));

	// Older Minecraft runs on older Java: 8 has no ZGC on macOS, and before 25 it
	// is not generational by default. Elsewhere 17 is the first Java we accept it on.
	let min_zgc_java = if cfg!(target_os = "macos") { 25 } else { 17 };
	let collector = match garbage_collector {
		"ZGC" if java_version < min_zgc_java => "G1",
		other => other,
	};

	if !has_own_collector {
		match collector {
			"ZGC" => args.push("-XX:+UseZGC".into()),
			"Parallel" => args.extend(vec!["-XX:+UseParallelGC".into(), "-XX:ParallelGCThreads=4".into()]),
			_ => args.extend(vec!["-XX:+UseG1GC".into(), "-XX:G1NewSizePercent=20".into(), "-XX:G1ReservePercent=20".into(), "-XX:MaxGCPauseMillis=50".into(), "-XX:G1HeapRegionSize=32M".into()]),
		}
	}
	if !additional_jvm_args.trim().is_empty() {
		let additional_args: Vec<&str> = additional_jvm_args.split_whitespace().collect();
		for arg in additional_args { if !arg.is_empty() { args.push(arg.to_string()); } }
	}
	args.push("-Dminecraft.api.auth.host=https://authserver.mojang.com".to_string());
	args.push("-Dminecraft.api.account.host=https://api.mojang.com".to_string());
	args.push("-Dminecraft.api.session.host=https://sessionserver.mojang.com".to_string());
	args.push("-Dminecraft.api.services.host=https://api.minecraftservices.com".to_string());
	Ok(args)
}

pub fn get_instance_directory(instance_id: &str) -> PathBuf {
	crate::utils::valthorne_dir().join(instance_id)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_active_fabric_profile_wins_over_older_ones() {
		let dir = std::env::temp_dir().join(format!("valthorne-test-fabric-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		for id in ["fabric-loader-0.19.3-26.1.2", "fabric-loader-0.20.1-26.4"] {
			let json = fabric_version_json_path(&dir, id);
			std::fs::create_dir_all(json.parent().unwrap()).unwrap();
			std::fs::write(&json, "{}").unwrap();
		}

		set_active_fabric_version(&dir, "fabric-loader-0.20.1-26.4").unwrap();
		assert_eq!(
			find_fabric_version_json(&dir),
			Some(fabric_version_json_path(&dir, "fabric-loader-0.20.1-26.4"))
		);
		let _ = std::fs::remove_dir_all(&dir);
	}

	#[test]
	fn fractional_gigabytes_are_not_truncated() {
		assert_eq!(heap_sizes_mb(1.5, 4.5), (1536, 4608));
	}

	#[test]
	fn minimum_never_exceeds_maximum() {
		assert_eq!(heap_sizes_mb(8.0, 4.0), (4096, 4096));
	}

	#[test]
	fn absurd_values_are_clamped_to_something_bootable() {
		assert_eq!(heap_sizes_mb(0.0, 0.0), (256, 512));
		assert_eq!(heap_sizes_mb(-3.0, f64::NAN), (256, 512));
	}

	#[test]
	fn jvm_args_use_megabytes_and_a_single_unlock_flag() {
		let args = build_minecraft_jvm_args(2.0, 6.0, 25, "ZGC", "").unwrap();
		assert!(args.contains(&"-Xmx6144M".to_string()));
		assert!(args.contains(&"-Xms2048M".to_string()));
		assert!(args.contains(&"-XX:+UseZGC".to_string()));
		assert_eq!(args.iter().filter(|a| *a == "-XX:+UnlockExperimentalVMOptions").count(), 1);
	}

	#[test]
	fn the_access_token_is_not_exposed_as_a_jvm_property() {
		let args = build_minecraft_jvm_args(2.0, 4.0, 25, "G1", "").unwrap();
		assert!(args.iter().all(|a| !a.contains("accessToken")));
	}

	#[test]
	fn unknown_collector_falls_back_to_g1() {
		let args = build_minecraft_jvm_args(2.0, 4.0, 25, "nonsense", "").unwrap();
		assert!(args.contains(&"-XX:+UseG1GC".to_string()));
	}

	#[test]
	fn zgc_falls_back_to_g1_on_java_8() {
		let args = build_minecraft_jvm_args(2.0, 4.0, 8, "ZGC", "").unwrap();
		assert!(args.contains(&"-XX:+UseG1GC".to_string()));
		assert!(!args.contains(&"-XX:+UseZGC".to_string()));
	}

	#[test]
	fn a_collector_in_the_extra_args_replaces_ours() {
		let args = build_minecraft_jvm_args(2.0, 4.0, 25, "ZGC", "-XX:+UseG1GC").unwrap();
		assert!(!args.contains(&"-XX:+UseZGC".to_string()));
		assert!(args.contains(&"-XX:+UseG1GC".to_string()));
	}

	#[test]
	fn user_args_are_split_on_whitespace() {
		let args = build_minecraft_jvm_args(2.0, 4.0, 25, "G1", "  -Dfoo=1   -Dbar=2 ").unwrap();
		assert!(args.contains(&"-Dfoo=1".to_string()) && args.contains(&"-Dbar=2".to_string()));
	}

	#[test]
	fn natives_are_extracted_inside_the_instance() {
		let dir = std::env::temp_dir().join(format!("valthorne-test-natives-{}", std::process::id()));
		let args = get_runtime_dir_jvm_args(&dir, b"");
		let natives = dir.join("natives").join("da39a3ee5e6b4b0d3255bfef95601890afd80709");
		assert!(natives.is_dir());
		assert!(args.contains(&format!("-Dorg.lwjgl.system.SharedLibraryExtractPath={}", natives.to_string_lossy())));
		assert!(args.iter().all(|a| a.starts_with("-D")));
		let updated_args = get_runtime_dir_jvm_args(&dir, b"updated metadata");
		assert_ne!(args[0], updated_args[0]);
		let _ = std::fs::remove_dir_all(&dir);
	}

	#[test]
	fn java_version_follows_the_minecraft_release() {
		assert_eq!(crate::java_install::fallback_java_version("1.21.1"), 21);
		assert_eq!(crate::java_install::fallback_java_version("1.20.4"), 17);
		assert_eq!(crate::java_install::fallback_java_version("1.20.5"), 21);
		assert_eq!(crate::java_install::fallback_java_version("1.16.5"), 8);
		assert_eq!(crate::java_install::fallback_java_version("1.17.1"), 16);
		assert_eq!(crate::java_install::fallback_java_version("1.18"), 17);
		assert_eq!(crate::java_install::fallback_java_version("1.21.11"), 21);
		assert_eq!(crate::java_install::fallback_java_version("26.1"), 25);
		assert_eq!(crate::java_install::fallback_java_version("26.2.1"), 25);
		assert_eq!(crate::java_install::fallback_java_version("26.4-snapshot-10"), 25);
	}
}
