use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::files::{remove_pane_state, state_dir};

/// Set by a Claude Code session that launched Dispatch (for example `tauri dev` run from Claude).
/// Pane shells must not inherit them, or a `claude` started in a pane acts as that session's child.
const CLAUDE_SESSION_VARS: [&str; 10] = [
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_VERSION",
    "CLAUDE_PID",
];

const BATCH_WINDOW: Duration = Duration::from_millis(4);
const MAX_BATCH_BYTES: usize = 256 * 1024;

struct Pane {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct Panes {
    next_id: AtomicU32,
    panes: Mutex<HashMap<u32, Pane>>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Set once at startup to the app bundle's Resources folder, where release builds ship `shell/` and `scripts/`.
pub fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

/// The folder that holds `shell/` and `scripts/`: the bundle's Resources in a release build, the source
/// tree under `tauri dev` so edits to the zsh setup and hooks apply without a rebuild.
fn dispatch_home() -> PathBuf {
    if let (false, Some(dir)) = (cfg!(debug_assertions), RESOURCE_DIR.get()) {
        return dir.clone();
    }
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    dir.canonicalize().unwrap_or(dir)
}

/// Sends PTY output to the page as raw bytes, merging bursts that arrive within `BATCH_WINDOW`.
/// A flood of output (builds, `cat` on a log) then costs a few large messages instead of thousands
/// of tiny ones. An empty message means the shell exited.
fn forward_batched(chunks: Receiver<Vec<u8>>, on_data: Channel<InvokeResponseBody>) {
    while let Ok(mut batch) = chunks.recv() {
        let deadline = Instant::now() + BATCH_WINDOW;
        while batch.len() < MAX_BATCH_BYTES {
            match chunks.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(more) => batch.extend(more),
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
            }
        }
        if on_data.send(InvokeResponseBody::Raw(batch)).is_err() {
            return;
        }
    }
    let _ = on_data.send(InvokeResponseBody::Raw(Vec::new()));
}

/// The login shell for pane `id`: in `cwd` (home if missing), with Dispatch's variables and
/// without the launching Claude session's. `port` (worktree tabs) becomes `PORT`; `short_prompt`
/// asks `shell/zsh/.zshrc` to drop user@host from the prompt.
fn shell_command(
    id: u32,
    cwd: Option<String>,
    port: Option<u16>,
    short_prompt: bool,
) -> CommandBuilder {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(&shell);
    cmd.arg("-l");
    let cwd = cwd.filter(|dir| std::path::Path::new(dir).is_dir());
    cmd.cwd(cwd.unwrap_or_else(|| std::env::var("HOME").unwrap_or_default()));
    for var in CLAUDE_SESSION_VARS {
        cmd.env_remove(var);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "dispatch");
    cmd.env("DISPATCH_PANE", id.to_string());
    cmd.env("DISPATCH_STATE_DIR", state_dir());
    cmd.env("DISPATCH_HOME", dispatch_home());
    if let Some(port) = port {
        cmd.env("PORT", port.to_string());
    }
    if short_prompt {
        cmd.env("DISPATCH_SHORT_PROMPT", "1");
    }
    if shell.ends_with("zsh") {
        if let Ok(user_zdotdir) = std::env::var("ZDOTDIR") {
            cmd.env("DISPATCH_USER_ZDOTDIR", user_zdotdir);
        }
        cmd.env("ZDOTDIR", dispatch_home().join("shell/zsh"));
    }
    cmd
}

/// Starts a login shell in a new PTY and streams its output to `on_data`.
#[tauri::command]
pub fn pty_spawn(
    panes: State<Panes>,
    cwd: Option<String>,
    port: Option<u16>,
    short_prompt: bool,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let id = panes.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(err)?;
    let child = pair
        .slave
        .spawn_command(shell_command(id, cwd, port, short_prompt))
        .map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;

    let (chunks_tx, chunks_rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || chunks_tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    std::thread::spawn(move || forward_batched(chunks_rx, on_data));

    panes.panes.lock().unwrap().insert(
        id,
        Pane {
            writer,
            master: pair.master,
            child,
        },
    );
    Ok(id)
}

#[tauri::command]
pub fn pty_write(panes: State<Panes>, id: u32, data: String) -> Result<(), String> {
    let mut map = panes.panes.lock().unwrap();
    let pane = map.get_mut(&id).ok_or("pane not found")?;
    pane.writer.write_all(data.as_bytes()).map_err(err)
}

#[tauri::command]
pub fn pty_resize(panes: State<Panes>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = panes.panes.lock().unwrap();
    let pane = map.get(&id).ok_or("pane not found")?;
    pane.master.resize(size(cols, rows)).map_err(err)
}

/// Kills every shell. The page calls this on load, so a reload does not leave the old shells running.
#[tauri::command]
pub fn pty_reset(panes: State<Panes>) {
    for (id, mut pane) in panes.panes.lock().unwrap().drain() {
        let _ = pane.child.kill();
        remove_pane_state(id);
    }
}

#[tauri::command]
pub fn pty_kill(panes: State<Panes>, id: u32) {
    if let Some(mut pane) = panes.panes.lock().unwrap().remove(&id) {
        let _ = pane.child.kill();
    }
    remove_pane_state(id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pane_shell_drops_claude_session_vars_and_sets_dispatch_ones() {
        // SAFETY: test-only; no other test in this binary reads these variables.
        unsafe {
            std::env::set_var("CLAUDECODE", "1");
            std::env::set_var("CLAUDE_CODE_SESSION_ID", "parent-session");
        }
        let cmd = shell_command(7, None, None, false);
        assert_eq!(cmd.get_env("CLAUDECODE"), None);
        assert_eq!(cmd.get_env("CLAUDE_CODE_SESSION_ID"), None);
        assert_eq!(
            cmd.get_env("DISPATCH_PANE").and_then(|v| v.to_str()),
            Some("7")
        );
    }

    #[test]
    fn worktree_pane_gets_its_port() {
        assert_eq!(
            shell_command(1, None, Some(3002), false)
                .get_env("PORT")
                .and_then(|v| v.to_str()),
            Some("3002")
        );
    }

    #[test]
    fn short_prompt_is_passed_to_the_shell_only_when_on() {
        assert_eq!(
            shell_command(1, None, None, true)
                .get_env("DISPATCH_SHORT_PROMPT")
                .and_then(|v| v.to_str()),
            Some("1")
        );
        assert_eq!(
            shell_command(1, None, None, false).get_env("DISPATCH_SHORT_PROMPT"),
            None
        );
    }
}
