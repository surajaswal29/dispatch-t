mod files;
mod git;
mod pty;
mod sessions;
mod transcript;

use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};

/// App and Edit menus only. The default menu's Close Window (Cmd+W) would close the whole app
/// instead of the focused pane; the Edit menu keeps copy and paste working in the web view.
fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let app_menu = Submenu::with_items(
        app,
        "Dispatch",
        true,
        &[
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &edit_menu])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    files::clear_state_dir();
    tauri::Builder::default()
        .setup(|app| {
            pty::set_resource_dir(app.path().resource_dir()?);
            app.set_menu(build_menu(app.handle())?)?;
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::Panes::default())
        .manage(transcript::Watchers::default())
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_reset,
            git::git_info,
            git::pr_info,
            git::git_head_file,
            git::list_files,
            git::git_worktree_add,
            git::git_blame_line,
            git::github_url,
            git::pr_list,
            git::git_branches,
            git::git_diff,
            git::git_file_diff,
            git::git_show,
            git::git_branch_base,
            git::git_changes_since,
            git::git_worktrees,
            git::git_worktree_status,
            git::git_merge_conflicts,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            files::read_dir,
            files::read_text,
            files::write_text,
            files::file_size,
            files::quick_look,
            files::open_default,
            files::read_config,
            files::write_config,
            files::claude_panes,
            files::copy_text,
            files::paste_text,
            files::stable_paths,
            files::save_attachment,
            transcript::transcript_watch,
            transcript::transcript_unwatch,
            transcript::file_watch,
            transcript::transcript_find,
            sessions::sessions_list,
            sessions::sessions_search,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
