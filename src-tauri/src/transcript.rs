use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{self, Receiver};
use tauri::State;
use tauri::ipc::Channel;

const EVENTS_PER_MESSAGE: usize = 500;

const OUTPUT_MAX_LINES: usize = 60;
const OUTPUT_MAX_BYTES: usize = 8192;
const DIFF_MAX_LINES: usize = 400;
const SUMMARY_MAX_CHARS: usize = 200;
const INTERRUPTED_PREFIX: &str = "[Request interrupted by user";

/// One thing that happened in a Claude session, in Dispatch's own shape. The page never sees
/// Claude's raw transcript format, and thinking text is never included.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    Prompt {
        at: String,
        text: String,
    },
    Text {
        at: String,
        text: String,
    },
    Thinking {
        at: String,
        ms: u64,
    },
    ToolStart {
        at: String,
        id: String,
        name: String,
        summary: String,
    },
    ToolEnd {
        at: String,
        id: String,
        ok: bool,
        output: String,
    },
    FileChange {
        at: String,
        tool_id: String,
        path: String,
        added: u32,
        removed: u32,
        lines: Vec<String>,
    },
    Interrupted {
        at: String,
    },
    TurnEnd {
        at: String,
        reason: String,
    },
}

/// Events for one transcript line. Only `user` and `assistant` lines of the main conversation
/// count; injected context (`isMeta`), subagent lines (`isSidechain`), unknown types and broken
/// JSON give nothing, so a newer Claude Code format degrades instead of failing.
pub fn normalize(line: &str) -> Vec<Event> {
    let Ok(entry) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    if entry["isMeta"].as_bool() == Some(true) || entry["isSidechain"].as_bool() == Some(true) {
        return Vec::new();
    }
    let at = entry["timestamp"].as_str().unwrap_or_default().to_string();
    match entry["type"].as_str() {
        Some("user") => user_events(&entry, at),
        Some("assistant") => assistant_events(&entry, at),
        _ => Vec::new(),
    }
}

fn user_events(entry: &Value, at: String) -> Vec<Event> {
    let content = &entry["message"]["content"];
    if let Some(text) = content.as_str() {
        return prompt_event(text, at).into_iter().collect();
    }
    let mut events = Vec::new();
    for block in content.as_array().map(Vec::as_slice).unwrap_or_default() {
        match block["type"].as_str() {
            Some("text") => events.extend(prompt_event(
                block["text"].as_str().unwrap_or_default(),
                at.clone(),
            )),
            Some("tool_result") => {
                let id = block["tool_use_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                let ok = block["is_error"].as_bool() != Some(true);
                events.push(Event::ToolEnd {
                    at: at.clone(),
                    id: id.clone(),
                    ok,
                    output: cap_output(&result_text(&block["content"])),
                });
                events.extend(file_change(&entry["toolUseResult"], id, at.clone()));
            }
            _ => {}
        }
    }
    events
}

/// A typed prompt, a slash command shown by name, or the interrupt marker. Local command output
/// (`<local-command-stdout>`) is terminal chrome and is skipped.
fn prompt_event(text: &str, at: String) -> Option<Event> {
    if text.starts_with(INTERRUPTED_PREFIX) {
        return Some(Event::Interrupted { at });
    }
    if let Some(name) = between(text, "<command-name>", "</command-name>") {
        return Some(Event::Prompt {
            at,
            text: name.to_string(),
        });
    }
    if text.starts_with("<local-command") || text.trim().is_empty() {
        return None;
    }
    Some(Event::Prompt {
        at,
        text: text.to_string(),
    })
}

fn assistant_events(entry: &Value, at: String) -> Vec<Event> {
    let message = &entry["message"];
    let mut events = Vec::new();
    for block in message["content"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        match block["type"].as_str() {
            Some("text") => {
                let text = block["text"].as_str().unwrap_or_default();
                if !text.trim().is_empty() {
                    events.push(Event::Text {
                        at: at.clone(),
                        text: text.to_string(),
                    });
                }
            }
            Some("thinking" | "redacted_thinking") => {
                events.push(Event::Thinking {
                    at: at.clone(),
                    ms: entry["thinkingDurationMs"].as_u64().unwrap_or(0),
                });
            }
            Some("tool_use") => events.push(Event::ToolStart {
                at: at.clone(),
                id: block["id"].as_str().unwrap_or_default().to_string(),
                name: block["name"].as_str().unwrap_or_default().to_string(),
                summary: tool_summary(block["name"].as_str().unwrap_or_default(), &block["input"]),
            }),
            _ => {}
        }
    }
    if message["stop_reason"].as_str() == Some("end_turn") {
        events.push(Event::TurnEnd {
            at,
            reason: "end_turn".into(),
        });
    }
    events
}

/// The one input field that says what a tool call does: the command for Bash, the path for file tools.
pub fn tool_detail<'a>(name: &str, input: &'a Value) -> &'a str {
    let key = match name {
        "Bash" => "command",
        "Read" | "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => "file_path",
        "Grep" | "Glob" => "pattern",
        "Agent" | "Task" => "description",
        "WebFetch" => "url",
        "WebSearch" => "query",
        _ => "",
    };
    let value = input[key].as_str().or_else(|| {
        input
            .as_object()
            .and_then(|fields| fields.values().find_map(Value::as_str))
    });
    value.unwrap_or_default()
}

/// `tool_detail` cut to its first line, for the conversation's tool rows.
fn tool_summary(name: &str, input: &Value) -> String {
    let first_line = tool_detail(name, input).lines().next().unwrap_or_default();
    first_line.chars().take(SUMMARY_MAX_CHARS).collect()
}

/// Edit and Write results carry a ready-made patch; a new file has none, so its content counts as added.
fn file_change(result: &Value, tool_id: String, at: String) -> Option<Event> {
    let path = result["filePath"].as_str()?.to_string();
    let mut lines: Vec<String> = result["structuredPatch"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .flat_map(|hunk| {
            hunk["lines"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
        })
        .filter_map(|line| line.as_str().map(str::to_string))
        .collect();
    if lines.is_empty() && result["type"].as_str() == Some("create") {
        lines = result["content"]
            .as_str()
            .unwrap_or_default()
            .lines()
            .map(|l| format!("+{l}"))
            .collect();
    }
    let added = lines.iter().filter(|l| l.starts_with('+')).count() as u32;
    let removed = lines.iter().filter(|l| l.starts_with('-')).count() as u32;
    lines.truncate(DIFF_MAX_LINES);
    Some(Event::FileChange {
        at,
        tool_id,
        path,
        added,
        removed,
        lines,
    })
}

/// tool_result content is either a string or a list of `{type: "text", text}` blocks.
fn result_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn cap_output(text: &str) -> String {
    let mut out: String = text
        .lines()
        .take(OUTPUT_MAX_LINES)
        .collect::<Vec<_>>()
        .join("\n");
    if out.len() > OUTPUT_MAX_BYTES {
        let mut end = OUTPUT_MAX_BYTES;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
    }
    out
}

fn between<'a>(text: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let rest = &text[text.find(start)? + start.len()..];
    Some(&rest[..rest.find(end)?])
}

/// Splits appended bytes into whole lines. Claude may be mid-write when the file is read, so the
/// unfinished tail waits for the next read instead of failing to parse.
#[derive(Default)]
pub struct LineBuffer {
    pending: Vec<u8>,
}

impl LineBuffer {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let Some(last_newline) = self.pending.iter().rposition(|b| *b == b'\n') else {
            return Vec::new();
        };
        let tail = self.pending.split_off(last_newline + 1);
        let complete = std::mem::replace(&mut self.pending, tail);
        complete
            .split(|b| *b == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| String::from_utf8_lossy(line).into_owned())
            .collect()
    }
}

/// One file watcher per conversation view; dropping a watcher ends its reader thread.
#[derive(Default)]
pub struct Watchers(Mutex<HashMap<String, RecommendedWatcher>>);

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Streams a transcript to the page: `{"reset": true}`, then `{"events": [...]}` batches for the
/// whole file (so reopening a view restores it) and for each append after that. Calling it again
/// with the same `key` replaces the previous watch.
#[tauri::command]
pub fn transcript_watch(
    watchers: State<Watchers>,
    key: String,
    path: String,
    on_events: Channel<Value>,
) -> Result<(), String> {
    let (changed_tx, changed_rx) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(move |_| {
        let _ = changed_tx.send(());
    })
    .map_err(err)?;
    watcher
        .watch(Path::new(&path), RecursiveMode::NonRecursive)
        .map_err(err)?;
    watchers.0.lock().unwrap().insert(key, watcher);
    std::thread::spawn(move || follow(PathBuf::from(path), changed_rx, on_events));
    Ok(())
}

/// Calls `on_change` whenever `path` changes, for live previews. Watches the parent folder,
/// since editors often save by replacing the file, which ends a watch on the file itself.
/// Shares `Watchers` with transcripts, so `transcript_unwatch` ends it.
#[tauri::command]
pub fn file_watch(
    watchers: State<Watchers>,
    key: String,
    path: String,
    on_change: Channel<()>,
) -> Result<(), String> {
    let target = PathBuf::from(&path);
    let dir = target.parent().ok_or("no parent folder")?.to_path_buf();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.is_ok_and(|e| e.paths.contains(&target)) {
            let _ = on_change.send(());
        }
    })
    .map_err(err)?;
    watcher
        .watch(&dir, RecursiveMode::NonRecursive)
        .map_err(err)?;
    watchers.0.lock().unwrap().insert(key, watcher);
    Ok(())
}

#[tauri::command]
pub fn transcript_unwatch(watchers: State<Watchers>, key: String) {
    watchers.0.lock().unwrap().remove(&key);
}

/// How far a transcript has been read, so each change notice only reads what was appended.
#[derive(Default)]
struct Cursor {
    offset: u64,
    lines: LineBuffer,
}

impl Cursor {
    /// New events since the last read, and whether the page must clear first: a file shorter than
    /// what was already read was replaced, so reading restarts from the top.
    fn read_appended(&mut self, path: &Path) -> std::io::Result<(bool, Vec<Event>)> {
        let mut file = File::open(path)?;
        let reset = file.metadata()?.len() < self.offset;
        if reset {
            *self = Cursor::default();
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        self.offset += bytes.len() as u64;
        Ok((
            reset,
            self.lines
                .push(&bytes)
                .iter()
                .flat_map(|line| normalize(line))
                .collect(),
        ))
    }
}

/// Reads after every change notice until the watcher is dropped or the page goes away.
fn follow(path: PathBuf, changes: Receiver<()>, on_events: Channel<Value>) {
    let mut cursor = Cursor::default();
    if on_events.send(json!({ "reset": true })).is_err() {
        return;
    }
    loop {
        let Ok((reset, events)) = cursor.read_appended(&path) else {
            return;
        };
        if reset && on_events.send(json!({ "reset": true })).is_err() {
            return;
        }
        for batch in events.chunks(EVENTS_PER_MESSAGE) {
            if on_events.send(json!({ "events": batch })).is_err() {
                return;
            }
        }
        if changes.recv().is_err() {
            return;
        }
        while changes.try_recv().is_ok() {}
    }
}

fn is_session_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Transcript of a past session, for panes restored after a restart before Claude runs again.
#[tauri::command]
pub fn transcript_find(session_id: String) -> Option<String> {
    if !is_session_id(&session_id) {
        return None;
    }
    let projects = PathBuf::from(std::env::var("HOME").ok()?).join(".claude/projects");
    std::fs::read_dir(projects)
        .ok()?
        .filter_map(Result::ok)
        .map(|dir| dir.path().join(format!("{session_id}.jsonl")))
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(value: serde_json::Value) -> String {
        value.to_string()
    }

    #[test]
    fn prompt_from_user_string() {
        let prompt = line(
            json!({"type":"user","timestamp":"t1","message":{"role":"user","content":"fix it"}}),
        );
        assert_eq!(
            normalize(&prompt),
            vec![Event::Prompt {
                at: "t1".into(),
                text: "fix it".into()
            }]
        );
        let meta =
            line(json!({"type":"user","isMeta":true,"timestamp":"t1","message":{"content":"ctx"}}));
        assert_eq!(normalize(&meta), vec![]);
        let sidechain = line(
            json!({"type":"user","isSidechain":true,"timestamp":"t1","message":{"content":"sub"}}),
        );
        assert_eq!(normalize(&sidechain), vec![]);
    }

    #[test]
    fn assistant_blocks_map_to_events_without_thinking_text() {
        let entry = line(json!({
            "type":"assistant","timestamp":"t2","thinkingDurationMs":4000,
            "message":{"content":[
                {"type":"thinking","thinking":"secret plan"},
                {"type":"text","text":"Looking."},
                {"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls -a\nmore"}}
            ]}
        }));
        let events = normalize(&entry);
        assert_eq!(
            events,
            vec![
                Event::Thinking {
                    at: "t2".into(),
                    ms: 4000
                },
                Event::Text {
                    at: "t2".into(),
                    text: "Looking.".into()
                },
                Event::ToolStart {
                    at: "t2".into(),
                    id: "tu1".into(),
                    name: "Bash".into(),
                    summary: "ls -a".into()
                },
            ]
        );
        assert!(!serde_json::to_string(&events).unwrap().contains("secret"));
    }

    #[test]
    fn tool_summaries_follow_the_tool() {
        let summary = |name: &str, input: serde_json::Value| {
            let entry = line(
                json!({"type":"assistant","timestamp":"t","message":{"content":[
                {"type":"tool_use","id":"x","name":name,"input":input}]}}),
            );
            match normalize(&entry).pop() {
                Some(Event::ToolStart { summary, .. }) => summary,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(summary("Read", json!({"file_path":"/a/b.ts"})), "/a/b.ts");
        assert_eq!(
            summary("Grep", json!({"pattern":"todo","path":"src"})),
            "todo"
        );
        assert_eq!(
            summary(
                "Agent",
                json!({"description":"find callers","prompt":"long"})
            ),
            "find callers"
        );
        assert_eq!(summary("Custom", json!({"n":1,"what":"thing"})), "thing");
    }

    #[test]
    fn tool_result_error_and_output_cap() {
        let failed = line(json!({"type":"user","timestamp":"t3","message":{"content":[
            {"type":"tool_result","tool_use_id":"tu1","is_error":true,"content":"denied"}]}}));
        assert_eq!(
            normalize(&failed),
            vec![Event::ToolEnd {
                at: "t3".into(),
                id: "tu1".into(),
                ok: false,
                output: "denied".into()
            }]
        );
        let long: String = (0..100)
            .map(|i| format!("line {i} {}\n", "x".repeat(200)))
            .collect();
        let big = line(json!({"type":"user","timestamp":"t3","message":{"content":[
            {"type":"tool_result","tool_use_id":"tu2","content":[{"type":"text","text":long}]}]}}));
        match normalize(&big).pop() {
            Some(Event::ToolEnd { ok, output, .. }) => {
                assert!(ok);
                assert!(output.lines().count() <= 60);
                assert!(output.len() <= 8192);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn edit_result_gives_file_change() {
        let entry = line(json!({"type":"user","timestamp":"t4",
            "toolUseResult":{"filePath":"/r/a.ts","structuredPatch":[{"oldStart":1,"newStart":1,"lines":["+a","+b","-c"," d"]}]},
            "message":{"content":[{"type":"tool_result","tool_use_id":"tu3","content":"ok"}]}}));
        assert_eq!(
            normalize(&entry),
            vec![
                Event::ToolEnd {
                    at: "t4".into(),
                    id: "tu3".into(),
                    ok: true,
                    output: "ok".into()
                },
                Event::FileChange {
                    at: "t4".into(),
                    tool_id: "tu3".into(),
                    path: "/r/a.ts".into(),
                    added: 2,
                    removed: 1,
                    lines: vec!["+a".into(), "+b".into(), "-c".into(), " d".into()],
                },
            ]
        );
    }

    #[test]
    fn write_create_counts_lines() {
        let entry = line(json!({"type":"user","timestamp":"t5",
            "toolUseResult":{"type":"create","filePath":"/r/n.ts","content":"a\nb\n","structuredPatch":[]},
            "message":{"content":[{"type":"tool_result","tool_use_id":"tu4","content":"created"}]}}));
        match normalize(&entry).pop() {
            Some(Event::FileChange {
                added,
                removed,
                lines,
                ..
            }) => {
                assert_eq!((added, removed), (2, 0));
                assert_eq!(lines, vec!["+a".to_string(), "+b".to_string()]);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn interrupt_and_turn_end() {
        let interrupted = line(json!({"type":"user","timestamp":"t6","message":{"content":[
            {"type":"text","text":"[Request interrupted by user]"}]}}));
        assert_eq!(
            normalize(&interrupted),
            vec![Event::Interrupted { at: "t6".into() }]
        );
        let done = line(
            json!({"type":"assistant","timestamp":"t7","message":{"stop_reason":"end_turn","content":[
            {"type":"text","text":"Done."}]}}),
        );
        assert_eq!(
            normalize(&done),
            vec![
                Event::Text {
                    at: "t7".into(),
                    text: "Done.".into()
                },
                Event::TurnEnd {
                    at: "t7".into(),
                    reason: "end_turn".into()
                },
            ]
        );
    }

    /// Format-drift check against a real session: `DISPATCH_TRANSCRIPT=<file.jsonl> cargo test real_transcript -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_transcript_normalizes_without_orphans() {
        let path = std::env::var("DISPATCH_TRANSCRIPT").expect("set DISPATCH_TRANSCRIPT");
        let events: Vec<Event> = std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .flat_map(normalize)
            .collect();
        let mut counts = std::collections::BTreeMap::new();
        for event in &events {
            let kind = serde_json::to_value(event).unwrap()["kind"]
                .as_str()
                .unwrap()
                .to_string();
            *counts.entry(kind).or_insert(0) += 1;
        }
        println!("{counts:?}");
        let started: std::collections::HashSet<_> = events
            .iter()
            .filter_map(|e| {
                if let Event::ToolStart { id, .. } = e {
                    Some(id)
                } else {
                    None
                }
            })
            .collect();
        let orphans = events
            .iter()
            .filter(|e| matches!(e, Event::ToolEnd { id, .. } if !started.contains(id)))
            .count();
        assert_eq!(orphans, 0, "tool results without a matching tool call");
    }

    #[test]
    fn line_buffer_keeps_partial_tail() {
        let mut buffer = LineBuffer::default();
        assert_eq!(buffer.push(b"a\nb"), vec!["a".to_string()]);
        assert_eq!(buffer.push(b"c\n"), vec!["bc".to_string()]);
        assert!(buffer.push(b"").is_empty());
    }

    #[test]
    fn cursor_reads_appends_and_restarts_after_truncation() {
        use std::io::Write;
        let path =
            std::env::temp_dir().join(format!("dispatch-cursor-{}.jsonl", std::process::id()));
        let prompt =
            |text: &str| line(json!({"type":"user","timestamp":"t","message":{"content":text}}));
        let first = prompt("one");
        let second = prompt("two");
        std::fs::write(&path, format!("{first}\n{}", &second[..10])).unwrap();
        let mut cursor = Cursor::default();
        let (reset, events) = cursor.read_appended(&path).unwrap();
        assert!(!reset);
        assert_eq!(events.len(), 1);
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(format!("{}\n", &second[10..]).as_bytes())
            .unwrap();
        assert_eq!(
            cursor.read_appended(&path).unwrap().1,
            vec![Event::Prompt {
                at: "t".into(),
                text: "two".into()
            }]
        );
        std::fs::write(&path, format!("{}\n", prompt("new"))).unwrap();
        let (reset, events) = cursor.read_appended(&path).unwrap();
        assert!(reset);
        assert_eq!(
            events,
            vec![Event::Prompt {
                at: "t".into(),
                text: "new".into()
            }]
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn find_rejects_unsafe_ids() {
        assert_eq!(transcript_find("../x".into()), None);
        assert_eq!(transcript_find(String::new()), None);
    }

    #[test]
    fn unknown_and_bad_lines_are_ignored() {
        assert_eq!(
            normalize(r#"{"type":"api-request-blob","content":[]}"#),
            vec![]
        );
        assert_eq!(normalize("not json"), vec![]);
        assert_eq!(normalize(r#"{"type":"assistant"}"#), vec![]);
    }
}
