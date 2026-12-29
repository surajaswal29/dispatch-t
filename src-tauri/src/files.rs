use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::transcript::tool_detail;

const MAX_TEXT_BYTES: u64 = 5 * 1024 * 1024;
const HIDDEN_ENTRIES: [&str; 2] = [".git", ".DS_Store"];
const PERMISSION_MAX_CHARS: usize = 2000;

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default())
}

/// Where the Claude status line script and hooks write per-pane files.
pub fn state_dir() -> PathBuf {
    home().join(".cache/dispatch/panes")
}

pub fn remove_pane_state(id: u32) {
    for ext in ["status.json", "state", "permission.json"] {
        let _ = fs::remove_file(state_dir().join(format!("{id}.{ext}")));
    }
}

/// Pane ids restart at 1 on every launch, so files from the last run would show on the wrong panes.
pub fn clear_state_dir() {
    let _ = fs::remove_dir_all(state_dir());
    let _ = fs::create_dir_all(state_dir());
}

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    is_dir: bool,
}

#[tauri::command]
pub fn read_dir(path: String) -> Result<Vec<Entry>, String> {
    let mut entries: Vec<Entry> = fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| Entry {
            name: e.file_name().to_string_lossy().into_owned(),
            path: e.path().to_string_lossy().into_owned(),
            is_dir: e.file_type().map(|t| t.is_dir()).unwrap_or(false),
        })
        .filter(|e| !HIDDEN_ENTRIES.contains(&e.name.as_str()))
        .collect();
    entries.sort_by_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(entries)
}

/// Reads a text file for the editor; refuses binary files, and large ones unless `partial` asks
/// for their first 5 MB, instead of freezing the view.
#[tauri::command]
pub fn read_text(path: String, partial: Option<bool>) -> Result<String, String> {
    let file = fs::File::open(&path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_TEXT_BYTES && partial != Some(true) {
        return Err("File is larger than 5 MB".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_TEXT_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return Err("Binary file".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
pub fn file_size(path: String) -> Result<u64, String> {
    Ok(fs::metadata(path).map_err(|e| e.to_string())?.len())
}

/// Starts a helper app without waiting for it; a thread reaps it when it quits.
fn spawn_detached(program: &str, args: &[&str]) -> Result<(), String> {
    let mut child = Command::new(program)
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// macOS Quick Look, for files the panel cannot show (spreadsheets, Keynote, archives).
#[tauri::command]
pub fn quick_look(path: String) -> Result<(), String> {
    spawn_detached("qlmanage", &["-p", &path])
}

/// Opens a file in its default app; the opener plugin's default permissions only allow URLs.
#[tauri::command]
pub fn open_default(path: String) -> Result<(), String> {
    spawn_detached("open", &["--", &path])
}

#[tauri::command]
pub fn write_text(path: String, content: String) -> Result<(), String> {
    fs::write(path, content).map_err(|e| e.to_string())
}

fn config_path() -> PathBuf {
    home().join(".config/dispatch/config.json")
}

#[tauri::command]
pub fn read_config() -> String {
    fs::read_to_string(config_path()).unwrap_or_else(|_| "{}".into())
}

/// Saves the Settings dialog; refuses anything that is not JSON so a bad write cannot break startup.
#[tauri::command]
pub fn write_config(content: String) -> Result<(), String> {
    serde_json::from_str::<Value>(&content).map_err(|e| e.to_string())?;
    let path = config_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(path, content).map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
pub struct ClaudePane {
    status: Option<Value>,
    state: Option<String>,
    state_at: Option<u64>,
    /// Why Claude needs the user; `permission` for a tool approval prompt.
    reason: Option<String>,
    /// The tool the last `PermissionRequest` hook asked about; the hook removes it once Claude moves on.
    permission: Option<PendingTool>,
}

#[derive(Serialize, Debug)]
pub struct PendingTool {
    name: String,
    summary: String,
}

/// The whole field is kept, not only its first line, so nothing a multi-line command does is
/// hidden from the person approving it.
fn parse_permission(text: &str) -> Option<PendingTool> {
    let input: Value = serde_json::from_str(text).ok()?;
    let name = input["tool_name"].as_str()?.to_string();
    let detail = tool_detail(&name, &input["tool_input"]);
    let mut summary: String = detail.chars().take(PERMISSION_MAX_CHARS).collect();
    if detail.chars().count() > PERMISSION_MAX_CHARS {
        summary.push('…');
    }
    Some(PendingTool { name, summary })
}

/// Claude info per pane id, from the files the status line script and hooks write.
#[tauri::command]
pub fn claude_panes() -> HashMap<u32, ClaudePane> {
    let mut panes: HashMap<u32, ClaudePane> = HashMap::new();
    let Ok(dir) = fs::read_dir(state_dir()) else {
        return panes;
    };
    for entry in dir.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((id, ext)) = name.split_once('.') else {
            continue;
        };
        let Ok(id) = id.parse::<u32>() else { continue };
        let Ok(text) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let pane = panes.entry(id).or_default();
        match ext {
            "status.json" => pane.status = serde_json::from_str(&text).ok(),
            "permission.json" => pane.permission = parse_permission(&text),
            "state" => {
                let mut parts = text.split_whitespace();
                pane.state = parts.next().map(str::to_string);
                pane.state_at = parts.next().and_then(|t| t.parse().ok());
                pane.reason = parts.next().map(str::to_string);
            }
            _ => {}
        }
    }
    panes
}

/// Copies text with `pbcopy`; the web clipboard API refuses writes that come from a native menu click.
#[tauri::command]
pub fn copy_text(text: String) -> Result<(), String> {
    let mut child = Command::new("pbcopy")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    child
        .stdin
        .take()
        .ok_or("no stdin")?
        .write_all(text.as_bytes())
        .map_err(|e| e.to_string())?;
    child.wait().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn paste_text() -> Result<String, String> {
    let out = Command::new("pbpaste")
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Where dropped or pasted files from temp folders are copied so they outlive macOS's cleanup.
fn attachments_dir() -> PathBuf {
    home().join(".cache/dispatch/attachments")
}

/// macOS deletes files here soon after use, such as a screenshot dragged from its floating thumbnail.
fn is_temp_path(path: &str) -> bool {
    [
        "/var/folders/",
        "/private/var/folders/",
        "/tmp/",
        "/private/tmp/",
    ]
    .iter()
    .any(|dir| path.starts_with(dir))
}

/// A new file path in the attachments folder; the time prefix keeps same-named files apart.
fn attachment_path(name: &str) -> std::io::Result<PathBuf> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    fs::create_dir_all(attachments_dir())?;
    Ok(attachments_dir().join(format!("{stamp}-{name}")))
}

/// Returns `paths` with each temp-folder file swapped for a copy in the attachments folder, so
/// Claude can still read it later. A path that cannot be copied is returned unchanged.
#[tauri::command]
pub fn stable_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .map(|path| {
            let source = PathBuf::from(&path);
            let Some(name) = source
                .file_name()
                .filter(|_| is_temp_path(&path) && source.is_file())
            else {
                return path;
            };
            let target = attachment_path(&name.to_string_lossy());
            let copied = target.and_then(|t| fs::copy(&source, &t).map(|_| t));
            if let Ok(target) = copied {
                target.to_string_lossy().into_owned()
            } else {
                path
            }
        })
        .collect()
}

/// Saves the raw request body (a pasted image, a diff, command output) as an attachment and
/// returns its path. The `x-name` header gives the file name; only its last part is used.
#[tauri::command]
pub fn save_attachment(request: tauri::ipc::Request) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|n| Path::new(n).file_name()?.to_str())
        .unwrap_or("attachment");
    let target = attachment_path(name).map_err(|e| e.to_string())?;
    fs::write(&target, bytes).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_temp_folders_count_as_temp() {
        assert!(is_temp_path(
            "/var/folders/x/T/TemporaryItems/NSIRD_screencaptureui_1/a.png"
        ));
        assert!(is_temp_path("/private/tmp/a.png"));
        assert!(!is_temp_path("/Users/me/Desktop/a.png"));
        assert!(!is_temp_path("/tmpfoo/a.png"));
    }

    #[test]
    fn permission_request_keeps_the_whole_command_and_caps_it() {
        let input = json!({"tool_name":"Bash","tool_input":{"command":"echo ok\nrm -rf ~","description":"d"}});
        let pending = parse_permission(&input.to_string()).unwrap();
        assert_eq!(
            (pending.name.as_str(), pending.summary.as_str()),
            ("Bash", "echo ok\nrm -rf ~")
        );

        let long = json!({"tool_name":"Bash","tool_input":{"command":"x".repeat(PERMISSION_MAX_CHARS + 5)}});
        let summary = parse_permission(&long.to_string()).unwrap().summary;
        assert_eq!(summary.chars().count(), PERMISSION_MAX_CHARS + 1);
        assert!(summary.ends_with('…'));

        assert!(parse_permission("not json").is_none());
    }
}
