use crate::transcript::{Event, normalize};
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// The title and folder sit in the first few dozen lines; the caps keep one odd file from stalling the list.
const HEAD_MAX_LINES: usize = 300;
const HEAD_MAX_BYTES: u64 = 4 * 1024 * 1024;
const TITLE_MAX_CHARS: usize = 120;
const SNIPPET_BEFORE_CHARS: usize = 40;
const SNIPPET_MAX_CHARS: usize = 140;
const SEARCH_MAX_RESULTS: usize = 200;

/// One past Claude Code session, for the sessions list.
#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Session {
    pub id: String,
    pub path: String,
    pub cwd: String,
    pub branch: String,
    pub title: String,
    pub started: String,
    /// Last write, in seconds since 1970.
    pub modified: u64,
    pub size: u64,
    /// Search results only: the text around the match.
    pub snippet: String,
}

/// Claude Code names a project folder after its cwd, with every character but letters and digits turned into `-`.
fn project_folder(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn in_roots(cwd: &str, roots: &[String]) -> bool {
    roots.is_empty()
        || roots
            .iter()
            .any(|root| cwd == root || cwd.starts_with(&format!("{root}/")))
}

/// Transcript files under `~/.claude/projects`, newest first. With `roots`, only folders whose name
/// could belong to one of them; `in_roots` on the real cwd removes look-alikes such as `repo-2`.
fn transcripts(roots: &[String]) -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME") else {
        return Vec::new();
    };
    let Ok(folders) = std::fs::read_dir(PathBuf::from(home).join(".claude/projects")) else {
        return Vec::new();
    };
    let prefixes: Vec<String> = roots.iter().map(|root| project_folder(root)).collect();
    let mut files: Vec<(u64, PathBuf)> = folders
        .filter_map(Result::ok)
        .filter(|folder| {
            let name = folder.file_name().to_string_lossy().into_owned();
            prefixes.is_empty()
                || prefixes
                    .iter()
                    .any(|p| name == *p || name.starts_with(&format!("{p}-")))
        })
        .filter_map(|folder| std::fs::read_dir(folder.path()).ok())
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .map(|path| (modified(&path).unwrap_or(0), path))
        .collect();
    files.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
    files.into_iter().map(|(_, path)| path).collect()
}

fn modified(path: &Path) -> Option<u64> {
    let time = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(time.duration_since(UNIX_EPOCH).ok()?.as_secs())
}

/// Folder, branch, start time and title from the first lines of a transcript. Claude Code's own
/// `ai-title` wins over the first prompt; a session with neither (opened and left) gives None.
fn summarize(lines: impl Iterator<Item = String>) -> Option<Session> {
    let mut session = Session::default();
    let mut prompt: Option<String> = None;
    for line in lines {
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if session.cwd.is_empty()
            && let Some(cwd) = entry["cwd"].as_str()
        {
            session.cwd = cwd.to_string();
            session.branch = entry["gitBranch"].as_str().unwrap_or_default().to_string();
        }
        if session.started.is_empty()
            && let Some(at) = entry["timestamp"].as_str()
        {
            session.started = at.to_string();
        }
        if let Some(title) = entry["aiTitle"].as_str() {
            session.title = title.to_string();
        }
        if prompt.is_none() {
            prompt = normalize(&line).into_iter().find_map(|event| match event {
                Event::Prompt { text, .. } => Some(text),
                _ => None,
            });
        }
        if !session.title.is_empty() && !session.cwd.is_empty() {
            break;
        }
    }
    if session.title.is_empty() {
        let first_line = prompt?.lines().next().unwrap_or_default().to_string();
        session.title = first_line.chars().take(TITLE_MAX_CHARS).collect();
    }
    Some(session)
}

fn read_session(path: &Path) -> Option<Session> {
    let file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let lines = BufReader::new(file.take(HEAD_MAX_BYTES))
        .lines()
        .map_while(Result::ok)
        .take(HEAD_MAX_LINES);
    let mut session = summarize(lines)?;
    session.id = path.file_stem()?.to_string_lossy().into_owned();
    session.path = path.to_string_lossy().into_owned();
    session.size = size;
    session.modified = modified(path).unwrap_or(0);
    Some(session)
}

/// Up to SNIPPET_MAX_CHARS of `text` starting a little before the first match of `needle`
/// (already lowercase), on one line.
fn snippet(text: &str, needle: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower[..lower.find(needle)?].chars().count();
    let cut: String = text
        .chars()
        .skip(at.saturating_sub(SNIPPET_BEFORE_CHARS))
        .take(SNIPPET_MAX_CHARS)
        .collect();
    Some(cut.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// The first prompt or reply containing `needle`, as a snippet. Raw lines are checked first so most
/// skip JSON parsing.
/// shortcut: the raw check misses text JSON escapes (quotes, newlines inside the query); parse every
/// line if that matters.
fn find_text(path: &Path, needle: &str) -> Option<String> {
    let reader = BufReader::new(File::open(path).ok()?);
    for bytes in reader.split(b'\n').map_while(Result::ok) {
        let line = String::from_utf8_lossy(&bytes);
        if !line.to_lowercase().contains(needle) {
            continue;
        }
        for event in normalize(&line) {
            if let Event::Prompt { text, .. } | Event::Text { text, .. } = event
                && let Some(found) = snippet(&text, needle)
            {
                return Some(found);
            }
        }
    }
    None
}

/// Past sessions that ran in one of `roots` (a repo's worktrees), or all of them when empty, newest first.
#[tauri::command]
pub async fn sessions_list(roots: Vec<String>) -> Vec<Session> {
    transcripts(&roots)
        .iter()
        .filter_map(|path| read_session(path))
        .filter(|session| in_roots(&session.cwd, &roots))
        .collect()
}

/// Sessions whose prompts or replies contain `query` (case-insensitive), newest first.
#[tauri::command]
pub async fn sessions_search(query: String, roots: Vec<String>) -> Vec<Session> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    tauri::async_runtime::spawn_blocking(move || {
        transcripts(&roots)
            .iter()
            .filter_map(|path| {
                let snippet = find_text(path, &needle)?;
                Some(Session {
                    snippet,
                    ..read_session(path)?
                })
            })
            .filter(|session| in_roots(&session.cwd, &roots))
            .take(SEARCH_MAX_RESULTS)
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lines(values: &[serde_json::Value]) -> impl Iterator<Item = String> {
        values
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .into_iter()
    }

    /// Timing and format check against real sessions: `cargo test real_sessions -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_sessions_list_and_search() {
        let started = std::time::Instant::now();
        let all = tauri::async_runtime::block_on(sessions_list(Vec::new()));
        println!("list: {} sessions in {:?}", all.len(), started.elapsed());
        for session in all.iter().take(5) {
            println!("  {} | {} | {}", session.title, session.branch, session.cwd);
        }
        let started = std::time::Instant::now();
        let found = tauri::async_runtime::block_on(sessions_search("worktree".into(), Vec::new()));
        println!("search: {} matches in {:?}", found.len(), started.elapsed());
        assert!(!all.is_empty());
    }

    #[test]
    fn folder_name_matches_claude_code() {
        assert_eq!(
            project_folder("/Users/mac/dispatch-t"),
            "-Users-mac-dispatch-t"
        );
        assert_eq!(project_folder("/a/.claude/wt_1"), "-a--claude-wt-1");
    }

    #[test]
    fn roots_match_folder_and_subfolders_only() {
        let roots = vec!["/r/app".to_string()];
        assert!(in_roots("/r/app", &roots));
        assert!(in_roots("/r/app/src", &roots));
        assert!(!in_roots("/r/app-2", &roots));
        assert!(in_roots("/anything", &[]));
    }

    #[test]
    fn ai_title_wins_over_first_prompt() {
        let session = summarize(lines(&[
            json!({"type":"mode","mode":"x"}),
            json!({"type":"user","cwd":"/r","gitBranch":"main","timestamp":"t1","message":{"content":"fix the bug\nmore"}}),
            json!({"type":"ai-title","aiTitle":"Fix login bug"}),
        ]))
        .unwrap();
        assert_eq!(
            (
                session.cwd.as_str(),
                session.branch.as_str(),
                session.started.as_str()
            ),
            ("/r", "main", "t1")
        );
        assert_eq!(session.title, "Fix login bug");
    }

    #[test]
    fn first_prompt_line_is_the_fallback_title() {
        let session = summarize(lines(&[
            json!({"type":"user","isMeta":true,"cwd":"/r","message":{"content":"context"}}),
            json!({"type":"user","cwd":"/r","message":{"content":"fix the bug\nmore"}}),
        ]))
        .unwrap();
        assert_eq!(session.title, "fix the bug");
        assert_eq!(summarize(lines(&[json!({"type":"mode","cwd":"/r"})])), None);
    }

    #[test]
    fn snippet_starts_near_the_match_on_one_line() {
        let text = format!("{}needle\nafter", "x".repeat(100));
        let found = snippet(&text, "needle").unwrap();
        assert!(found.starts_with(&"x".repeat(SNIPPET_BEFORE_CHARS)));
        assert!(found.ends_with("needle after"));
        assert_eq!(snippet("Hello World", "world").unwrap(), "Hello World");
        assert_eq!(snippet("abc", "z"), None);
    }

    #[test]
    fn find_text_skips_tool_output_and_matches_replies() {
        let path =
            std::env::temp_dir().join(format!("dispatch-search-{}.jsonl", std::process::id()));
        let content = [
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"Needle in output"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"Found the needle here"}]}}),
        ]
        .map(|v| v.to_string())
        .join("\n");
        std::fs::write(&path, content).unwrap();
        assert_eq!(
            find_text(&path, "needle").as_deref(),
            Some("Found the needle here")
        );
        assert_eq!(find_text(&path, "missing"), None);
        let _ = std::fs::remove_file(path);
    }
}
