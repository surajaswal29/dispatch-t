use serde::Serialize;
use serde_json::Value;
use std::process::Command;

#[derive(Serialize, Debug, PartialEq)]
pub struct ChangedFile {
    path: String,
    status: String,
}

#[derive(Serialize)]
pub struct GitInfo {
    root: String,
    branch: String,
    added: u64,
    removed: u64,
    files: Vec<ChangedFile>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct PrInfo {
    number: u64,
    title: String,
    url: String,
    state: String,
    review: String,
    checks: String,
}

fn run(program: &str, cwd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).current_dir(cwd).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `--no-optional-locks` keeps background `git status` from taking `index.lock`, which would
/// make Claude's own git commands in the same repo fail.
fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut all = vec!["--no-optional-locks"];
    all.extend_from_slice(args);
    run("git", cwd, &all)
}

/// Sums `git diff --numstat` lines; binary files show `-` and count as zero.
fn parse_numstat(out: &str) -> (u64, u64) {
    out.lines().fold((0, 0), |(added, removed), line| {
        let mut cols = line.split('\t');
        let a = cols.next().and_then(|n| n.parse().ok()).unwrap_or(0);
        let r = cols.next().and_then(|n| n.parse().ok()).unwrap_or(0);
        (added + a, removed + r)
    })
}

/// Parses `git status --porcelain=v1 -z`. Renames and copies carry the old path as an
/// extra NUL-separated entry, which is skipped.
fn parse_porcelain(out: &str) -> Vec<ChangedFile> {
    let mut files = Vec::new();
    let mut entries = out.split('\0').filter(|e| !e.is_empty());
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let status = entry[..2].trim().to_string();
        if status.contains('R') || status.contains('C') {
            entries.next();
        }
        files.push(ChangedFile { path: entry[3..].to_string(), status });
    }
    files
}

/// Folds GitHub's check list into one word: fail, pending, pass, or empty when there are none.
fn summarize_checks(rollup: &Value) -> String {
    let checks = rollup.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut pending = false;
    for check in checks {
        let result = check["conclusion"].as_str().filter(|c| !c.is_empty()).or(check["state"].as_str());
        match result {
            Some("FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE") => {
                return "fail".into();
            }
            Some("SUCCESS" | "NEUTRAL" | "SKIPPED") => {}
            _ => pending = true,
        }
    }
    match (checks.is_empty(), pending) {
        (true, _) => String::new(),
        (false, true) => "pending".into(),
        (false, false) => "pass".into(),
    }
}

fn parse_pr(json: &str) -> Option<PrInfo> {
    let v: Value = serde_json::from_str(json).ok()?;
    let text = |key: &str| v[key].as_str().unwrap_or_default().to_string();
    Some(PrInfo {
        number: v["number"].as_u64()?,
        title: text("title"),
        url: text("url"),
        state: text("state"),
        review: text("reviewDecision"),
        checks: summarize_checks(&v["statusCheckRollup"]),
    })
}

#[tauri::command]
pub async fn git_info(cwd: String) -> Option<GitInfo> {
    let root = git(&cwd, &["rev-parse", "--show-toplevel"])?.trim().to_string();
    let branch = git(&root, &["branch", "--show-current"])
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty())
        .or_else(|| git(&root, &["rev-parse", "--short", "HEAD"]).map(|h| h.trim().to_string()))
        .unwrap_or_default();
    let (added, removed) = parse_numstat(&git(&root, &["diff", "HEAD", "--numstat"]).unwrap_or_default());
    let files = parse_porcelain(&git(&root, &["status", "--porcelain=v1", "-z", "-uall"]).unwrap_or_default());
    Some(GitInfo { root, branch, added, removed, files })
}

#[tauri::command]
pub async fn pr_info(cwd: String) -> Option<PrInfo> {
    let fields = "number,title,url,state,reviewDecision,statusCheckRollup";
    parse_pr(&run("gh", &cwd, &["pr", "view", "--json", fields])?)
}

/// Every tracked and untracked file in the repo, relative to its root, skipping ignored files.
/// Feeds quick-open; much faster than walking the folder and it already honours `.gitignore`.
#[tauri::command]
pub async fn list_files(root: String) -> Vec<String> {
    let out = git(&root, &["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).unwrap_or_default();
    out.split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect()
}

/// File content at HEAD, or empty for a file that is new since HEAD.
#[tauri::command]
pub async fn git_head_file(root: String, path: String) -> String {
    git(&root, &["show", &format!("HEAD:{path}")]).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numstat_sums_and_skips_binary() {
        assert_eq!(parse_numstat("10\t2\ta.ts\n-\t-\timg.png\n5\t0\tb.ts\n"), (15, 2));
        assert_eq!(parse_numstat(""), (0, 0));
    }

    #[test]
    fn porcelain_handles_renames_and_spaces() {
        let out = " M src/a.ts\0R  new name.ts\0a\0?? notes.md\0";
        let paths: Vec<_> = parse_porcelain(out).into_iter().map(|f| (f.status, f.path)).collect();
        assert_eq!(
            paths,
            vec![
                ("M".into(), "src/a.ts".into()),
                ("R".into(), "new name.ts".into()),
                ("??".into(), "notes.md".into()),
            ]
        );
    }

    #[test]
    fn checks_fail_beats_pending_beats_pass() {
        let pass = json!({"conclusion": "SUCCESS"});
        let running = json!({"status": "IN_PROGRESS", "conclusion": ""});
        let failed = json!({"state": "FAILURE"});
        assert_eq!(summarize_checks(&json!([pass, running, failed])), "fail");
        assert_eq!(summarize_checks(&json!([pass, running])), "pending");
        assert_eq!(summarize_checks(&json!([pass, {"conclusion": "SKIPPED"}])), "pass");
        assert_eq!(summarize_checks(&json!([])), "");
        assert_eq!(summarize_checks(&Value::Null), "");
    }

    #[test]
    fn pr_parses_gh_output() {
        let pr = parse_pr(r#"{"number":7528,"title":"t","url":"u","state":"OPEN","reviewDecision":"","statusCheckRollup":[]}"#);
        assert_eq!(pr.map(|p| (p.number, p.state, p.checks)), Some((7528, "OPEN".into(), String::new())));
        assert_eq!(parse_pr("no pull requests found"), None);
    }
}
