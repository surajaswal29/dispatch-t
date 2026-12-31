use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const BASE_PORT: u16 = 3000;

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct ChangedFile {
    path: String,
    status: String,
    added: u64,
    removed: u64,
    /// From `git status` only: some of the change is in the index, and some is not.
    staged: bool,
    unstaged: bool,
}

#[derive(Serialize)]
pub struct GitInfo {
    root: String,
    branch: String,
    added: u64,
    removed: u64,
    files: Vec<ChangedFile>,
    /// Commits ahead of / behind the upstream branch; zero without one.
    ahead: u32,
    behind: u32,
    stash: u32,
    /// Commit HEAD points at; empty before the first commit.
    head: String,
}

#[derive(Serialize)]
pub struct NewWorktree {
    path: String,
    port: u16,
}

/// Who last changed one line. `hash` is empty for a line that is not committed yet.
#[derive(Serialize, Debug)]
pub struct BlameLine {
    hash: String,
    author: String,
    time: u64,
    summary: String,
}

/// One open PR for the "check out PR" picker.
#[derive(Serialize, Debug, PartialEq)]
pub struct PrSummary {
    number: u64,
    title: String,
    branch: String,
    author: String,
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
    let out = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `--no-optional-locks` keeps background `git status` from taking `index.lock`, which would
/// make Claude's own git commands in the same repo fail.
fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut all = vec!["--no-optional-locks"];
    all.extend_from_slice(args);
    run("git", cwd, &all)
}

/// Like `git`, but returns git's own message on failure so the page can show why.
fn git_checked(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Worktree paths from `git worktree list --porcelain`; git always lists the main one first.
fn parse_worktrees(out: &str) -> Vec<&str> {
    out.lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .collect()
}

/// `<main repo>-<branch>` beside the main repo, matching the `speechcake-4` style of folders.
fn worktree_dir(main: &str, branch: &str) -> PathBuf {
    let main = Path::new(main);
    let name = main.file_name().unwrap_or_default().to_string_lossy();
    main.with_file_name(format!("{name}-{}", branch.replace('/', "-")))
}

/// `.env*` files among `git ls-files --others --ignored --directory -z`, which lists whole
/// ignored folders (`node_modules/`) as one entry, so the scan stays fast.
fn env_files(out: &str) -> Vec<&str> {
    out.split('\0')
        .filter(|path| !path.is_empty() && !path.ends_with('/'))
        .filter(|path| {
            path.rsplit('/')
                .next()
                .is_some_and(|name| name.starts_with(".env"))
        })
        .collect()
}

/// Parses `git blame --porcelain` for a single line.
fn parse_blame(out: &str) -> Option<BlameLine> {
    let mut lines = out.lines();
    let hash = lines.next()?.split(' ').next()?;
    let mut line = BlameLine {
        hash: if hash.bytes().all(|b| b == b'0') {
            String::new()
        } else {
            hash.chars().take(7).collect()
        },
        author: String::new(),
        time: 0,
        summary: String::new(),
    };
    for field in lines.take_while(|l| !l.starts_with('\t')) {
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        match key {
            "author" => line.author = value.to_string(),
            "author-time" => line.time = value.parse().unwrap_or(0),
            "summary" => line.summary = value.to_string(),
            _ => {}
        }
    }
    Some(line)
}

/// The repo root containing `path` and `path` relative to it.
fn repo_relative(path: &str) -> Option<(String, String)> {
    let dir = Path::new(path).parent()?.to_str()?;
    let root = git(dir, &["rev-parse", "--show-toplevel"])?
        .trim()
        .to_string();
    let relative = Path::new(path)
        .strip_prefix(&root)
        .ok()?
        .to_str()?
        .to_string();
    Some((root, relative))
}

/// Lines added and removed per path from `git diff --numstat`; binary files show `-` and count as zero.
/// shortcut: renames print as `old => new` and untracked files are absent, so those show no counts;
/// switch to `--numstat -z` if rename counts matter.
fn parse_numstat(out: &str) -> HashMap<String, (u64, u64)> {
    out.lines()
        .filter_map(|line| {
            let mut cols = line.splitn(3, '\t');
            let a = cols.next()?.parse().unwrap_or(0);
            let r = cols.next()?.parse().unwrap_or(0);
            Some((cols.next()?.to_string(), (a, r)))
        })
        .collect()
}

#[derive(Debug, Default, PartialEq)]
struct Status {
    files: Vec<ChangedFile>,
    ahead: u32,
    behind: u32,
    stash: u32,
    head: String,
}

/// Parses `git status --porcelain=v2 -z --branch --show-stash`. Fields before the path are
/// space-separated and their count depends on the entry type; a rename or copy carries its old
/// path as an extra NUL-separated entry, which is skipped. Statuses use the v1 short form
/// (`M`, `MM`, `R`, `??`) that the page already shows.
fn parse_status(out: &str) -> Status {
    let mut status = Status::default();
    let mut entries = out.split('\0').filter(|e| !e.is_empty());
    while let Some(entry) = entries.next() {
        if let Some(ab) = entry.strip_prefix("# branch.ab ") {
            let mut counts = ab
                .split(' ')
                .map(|n| n.trim_start_matches(['+', '-']).parse().unwrap_or(0));
            status.ahead = counts.next().unwrap_or(0);
            status.behind = counts.next().unwrap_or(0);
            continue;
        }
        if let Some(oid) = entry.strip_prefix("# branch.oid ") {
            status.head = if oid == "(initial)" {
                String::new()
            } else {
                oid.to_string()
            };
            continue;
        }
        if let Some(n) = entry.strip_prefix("# stash ") {
            status.stash = n.parse().unwrap_or(0);
            continue;
        }
        let xy = || {
            entry
                .get(2..4)
                .unwrap_or_default()
                .replace('.', " ")
                .trim()
                .to_string()
        };
        let (code, fields) = match entry.as_bytes()[0] {
            b'?' => ("??".to_string(), 1),
            b'1' => (xy(), 8),
            b'2' => {
                entries.next();
                (xy(), 9)
            }
            b'u' => (xy(), 10),
            _ => continue,
        };
        let marks = entry.as_bytes();
        let unmerged_or_untracked = matches!(marks[0], b'u' | b'?');
        if let Some(path) = entry.splitn(fields + 1, ' ').nth(fields) {
            status.files.push(ChangedFile {
                path: path.to_string(),
                status: code,
                staged: !unmerged_or_untracked && marks.get(2) != Some(&b'.'),
                unstaged: unmerged_or_untracked || marks.get(3) != Some(&b'.'),
                ..Default::default()
            });
        }
    }
    status
}

/// Parses `git diff --name-status -z`: a status (`M`, `A`, `D`, `R100`) then its path, or for a
/// rename or copy the old path and then the new one, which is the one kept.
fn parse_name_status(out: &str) -> Vec<ChangedFile> {
    let mut files = Vec::new();
    let mut entries = out.split('\0').filter(|e| !e.is_empty());
    while let Some(code) = entries.next() {
        let status = code.chars().next().unwrap_or('M').to_string();
        if status == "R" || status == "C" {
            entries.next();
        }
        if let Some(path) = entries.next() {
            files.push(ChangedFile {
                path: path.to_string(),
                status,
                ..Default::default()
            });
        }
    }
    files
}

/// A commit id from the page; anything else could be read by git as an option or a range.
fn is_commit_id(rev: &str) -> bool {
    (4..=64).contains(&rev.len()) && rev.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Folds GitHub's check list into one word: fail, pending, pass, or empty when there are none.
fn summarize_checks(rollup: &Value) -> String {
    let checks = rollup.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut pending = false;
    for check in checks {
        let result = check["conclusion"]
            .as_str()
            .filter(|c| !c.is_empty())
            .or(check["state"].as_str());
        match result {
            Some(
                "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED"
                | "STARTUP_FAILURE",
            ) => {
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

fn parse_pr_list(json: &str) -> Vec<PrSummary> {
    let Ok(Value::Array(prs)) = serde_json::from_str::<Value>(json) else {
        return Vec::new();
    };
    prs.iter()
        .filter_map(|pr| {
            Some(PrSummary {
                number: pr["number"].as_u64()?,
                title: pr["title"].as_str().unwrap_or_default().to_string(),
                branch: pr["headRefName"].as_str().unwrap_or_default().to_string(),
                author: pr["author"]["login"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            })
        })
        .collect()
}

/// The branch name, or the short commit id when HEAD is detached.
fn current_branch(root: &str) -> String {
    git(root, &["branch", "--show-current"])
        .map(|b| b.trim().to_string())
        .filter(|b| !b.is_empty())
        .or_else(|| git(root, &["rev-parse", "--short", "HEAD"]).map(|h| h.trim().to_string()))
        .unwrap_or_default()
}

#[tauri::command]
pub async fn git_info(cwd: String) -> Option<GitInfo> {
    let root = git(&cwd, &["rev-parse", "--show-toplevel"])?
        .trim()
        .to_string();
    let branch = current_branch(&root);
    let counts = parse_numstat(&git(&root, &["diff", "HEAD", "--numstat"]).unwrap_or_default());
    let (added, removed) = counts
        .values()
        .fold((0, 0), |(a, r), (fa, fr)| (a + fa, r + fr));
    let mut status = parse_status(
        &git(
            &root,
            &[
                "status",
                "--porcelain=v2",
                "-z",
                "-uall",
                "--branch",
                "--show-stash",
            ],
        )
        .unwrap_or_default(),
    );
    for file in &mut status.files {
        (file.added, file.removed) = counts.get(&file.path).copied().unwrap_or_default();
    }
    Some(GitInfo {
        root,
        branch,
        added,
        removed,
        files: status.files,
        ahead: status.ahead,
        behind: status.behind,
        stash: status.stash,
        head: status.head,
    })
}

#[tauri::command]
pub async fn pr_info(cwd: String) -> Option<PrInfo> {
    let fields = "number,title,url,state,reviewDecision,statusCheckRollup";
    parse_pr(&run("gh", &cwd, &["pr", "view", "--json", fields])?)
}

/// Open PRs of the repo, newest first, for the "check out PR" picker.
#[tauri::command]
pub async fn pr_list(cwd: String) -> Result<Vec<PrSummary>, String> {
    let out = Command::new("gh")
        .args([
            "pr",
            "list",
            "--limit",
            "100",
            "--json",
            "number,title,headRefName,author",
        ])
        .current_dir(&cwd)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(parse_pr_list(&String::from_utf8_lossy(&out.stdout)))
}

/// Every worktree of the repo at `root`, the main one first.
#[tauri::command]
pub async fn git_worktrees(root: String) -> Vec<String> {
    git(&root, &["worktree", "list", "--porcelain"])
        .map(|out| {
            parse_worktrees(&out)
                .into_iter()
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_else(|| vec![root])
}

/// Uncommitted changes to tracked files as a patch, for attaching to Claude.
#[tauri::command]
pub async fn git_diff(root: String) -> Result<String, String> {
    git_checked(&root, &["diff", "HEAD"])
}

/// Local branches, most recently committed first, for the branch picker.
#[tauri::command]
pub async fn git_branches(root: String) -> Vec<String> {
    let out = git(
        &root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    );
    out.unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

/// Every tracked and untracked file in the repo, relative to its root, skipping ignored files.
/// Feeds quick-open; much faster than walking the folder and it already honours `.gitignore`.
#[tauri::command]
pub async fn list_files(root: String) -> Vec<String> {
    let out = git(
        &root,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    )
    .unwrap_or_default();
    out.split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect()
}

/// File content at HEAD, or empty for a file that is new since HEAD.
#[tauri::command]
pub async fn git_head_file(root: String, path: String, rev: Option<String>) -> String {
    let rev = rev
        .filter(|r| is_commit_id(r))
        .unwrap_or_else(|| "HEAD".into());
    git(&root, &["show", &format!("{rev}:{path}")]).unwrap_or_default()
}

/// `git diff -U0` of one file against HEAD, for the change bars in the editor margin.
#[tauri::command]
pub async fn git_file_diff(path: String) -> String {
    let Some((root, relative)) = repo_relative(&path) else {
        return String::new();
    };
    git(&root, &["diff", "-U0", "HEAD", "--", &relative]).unwrap_or_default()
}

/// One commit's message, stats and patch, for "open this commit" from the blame hover.
#[tauri::command]
pub async fn git_show(path: String, hash: String) -> Result<String, String> {
    if !is_commit_id(&hash) {
        return Err("not a commit id".into());
    }
    let (root, _) = repo_relative(&path).ok_or("not in a git repo")?;
    git_checked(&root, &["show", "--stat", "--patch", &hash])
}

#[derive(Serialize)]
pub struct BranchBase {
    /// Commit where this branch split from the default branch.
    base: String,
    /// The default branch it was compared with, such as `origin/main`.
    branch: String,
}

/// Where HEAD split from the default branch: `origin/HEAD` when the remote has one, else a local
/// `main` or `master`. None on the default branch itself is fine: the base is then HEAD.
#[tauri::command]
pub async fn git_branch_base(root: String) -> Option<BranchBase> {
    let branch = default_branch(&root)?;
    let base = git(&root, &["merge-base", "HEAD", &branch])?
        .trim()
        .to_string();
    Some(BranchBase { base, branch })
}

/// `origin/HEAD` when the remote has one, else a local `main` or `master`.
fn default_branch(root: &str) -> Option<String> {
    let remote_head = git(
        root,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .map(|r| r.trim().to_string());
    remote_head
        .into_iter()
        .chain(["main".into(), "master".into()])
        .find(|b| {
            git(
                root,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{b}^{{commit}}"),
                ],
            )
            .is_some()
        })
}

/// Every file that differs between commit `base` and the working tree, committed or not, plus
/// untracked files, with line counts. This is what a PR from here would show, uncommitted work included.
#[tauri::command]
pub async fn git_changes_since(root: String, base: String) -> Result<Vec<ChangedFile>, String> {
    if !is_commit_id(&base) {
        return Err("not a commit id".into());
    }
    let counts = parse_numstat(&git(&root, &["diff", &base, "--numstat"]).unwrap_or_default());
    let mut files = parse_name_status(&git_checked(
        &root,
        &["diff", &base, "--name-status", "-z"],
    )?);
    let untracked =
        git(&root, &["ls-files", "--others", "--exclude-standard", "-z"]).unwrap_or_default();
    files.extend(
        untracked
            .split('\0')
            .filter(|p| !p.is_empty())
            .map(|path| ChangedFile {
                path: path.to_string(),
                status: "??".into(),
                ..Default::default()
            }),
    );
    for file in &mut files {
        (file.added, file.removed) = counts.get(&file.path).copied().unwrap_or_default();
    }
    Ok(files)
}

/// Paths from the page go after `--`, so none can be read as an option.
fn git_paths(root: &str, args: &[&str], paths: &[String]) -> Result<(), String> {
    let mut all = args.to_vec();
    all.push("--");
    all.extend(paths.iter().map(String::as_str));
    git_checked(root, &all).map(drop)
}

#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>) -> Result<(), String> {
    git_paths(&root, &["add"], &paths)
}

#[tauri::command]
pub async fn git_unstage(root: String, paths: Vec<String>) -> Result<(), String> {
    git_paths(&root, &["restore", "--staged"], &paths)
}

/// Throws away staged and unstaged edits to tracked files, back to HEAD. git refuses files HEAD
/// does not have (new or untracked), so nothing it cannot restore is deleted.
#[tauri::command]
pub async fn git_discard(root: String, paths: Vec<String>) -> Result<(), String> {
    git_paths(
        &root,
        &["restore", "--source=HEAD", "--staged", "--worktree"],
        &paths,
    )
}

/// Commits what is staged; hooks run as usual and their message comes back on failure.
#[tauri::command]
pub async fn git_commit(root: String, message: String) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("Write a commit message first.".into());
    }
    git_checked(&root, &["commit", "-m", &message])
        .map(|out| out.lines().next().unwrap_or_default().to_string())
}

/// One row of the worktree overview.
#[derive(Serialize)]
pub struct WorktreeStatus {
    path: String,
    branch: String,
    head: String,
    /// Files with uncommitted changes.
    changed: usize,
    /// Commits ahead of and behind the default branch.
    ahead: u32,
    behind: u32,
    last_subject: String,
    last_time: u64,
    /// Files that differ from where the branch split from the default branch, committed or not;
    /// two worktrees sharing one may clash.
    files: Vec<String>,
}

fn worktree_status(path: &str, default: Option<&str>) -> WorktreeStatus {
    let status = parse_status(
        &git(
            path,
            &["status", "--porcelain=v2", "-z", "-uall", "--branch"],
        )
        .unwrap_or_default(),
    );
    let last = git(path, &["log", "-1", "--format=%ct%x09%s"]).unwrap_or_default();
    let (time, subject) = last.trim_end().split_once('\t').unwrap_or(("0", ""));
    let mut row = WorktreeStatus {
        path: path.to_string(),
        branch: current_branch(path),
        head: status.head,
        changed: status.files.len(),
        ahead: 0,
        behind: 0,
        last_subject: subject.to_string(),
        last_time: time.parse().unwrap_or(0),
        files: Vec::new(),
    };
    if let Some(default) = default {
        let range = format!("{default}...HEAD");
        let counts =
            git(path, &["rev-list", "--left-right", "--count", &range]).unwrap_or_default();
        let mut counts = counts.split_whitespace().map(|n| n.parse().unwrap_or(0));
        row.behind = counts.next().unwrap_or(0);
        row.ahead = counts.next().unwrap_or(0);
        if let Some(base) = git(path, &["merge-base", "HEAD", default]) {
            let names = git(path, &["diff", "--name-only", "-z", base.trim()]).unwrap_or_default();
            row.files = names
                .split('\0')
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect();
        }
    }
    row.files.extend(
        status
            .files
            .into_iter()
            .filter(|f| f.status == "??")
            .map(|f| f.path),
    );
    row
}

/// Every worktree of the repo at `root`, the main one first, read in parallel. Worktrees whose
/// folder is gone (prunable) are left out.
#[tauri::command]
pub async fn git_worktree_status(root: String) -> Vec<WorktreeStatus> {
    let default = default_branch(&root);
    let list = git(&root, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    let paths: Vec<&str> = parse_worktrees(&list)
        .into_iter()
        .filter(|path| Path::new(path).is_dir())
        .collect();
    std::thread::scope(|scope| {
        let rows: Vec<_> = paths
            .iter()
            .map(|path| scope.spawn(|| worktree_status(path, default.as_deref())))
            .collect();
        rows.into_iter().filter_map(|row| row.join().ok()).collect()
    })
}

/// Conflicted paths from `git merge-tree --write-tree --name-only --no-messages -z`: the tree id,
/// then one NUL-terminated name per file.
fn parse_merge_tree(out: &str) -> Vec<String> {
    let rest = out.split_once(['\n', '\0']).map_or("", |(_, rest)| rest);
    rest.split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect()
}

/// Files that would conflict if commits `a` and `b` were merged. `git merge-tree` works on
/// commits alone and touches no working copy; empty when they merge cleanly.
#[tauri::command]
pub async fn git_merge_conflicts(
    root: String,
    a: String,
    b: String,
) -> Result<Vec<String>, String> {
    if !is_commit_id(&a) || !is_commit_id(&b) {
        return Err("not a commit id".into());
    }
    let out = Command::new("git")
        .args([
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            "-z",
            &a,
            &b,
        ])
        .current_dir(&root)
        .output()
        .map_err(|e| e.to_string())?;
    match out.status.code() {
        Some(0) => Ok(Vec::new()),
        Some(1) => Ok(parse_merge_tree(&String::from_utf8_lossy(&out.stdout))),
        _ => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
    }
}

/// Last change to line `line` of the file on disk, for the editor header.
#[tauri::command]
pub async fn git_blame_line(path: String, line: u32) -> Option<BlameLine> {
    let (root, relative) = repo_relative(&path)?;
    let range = format!("{line},{line}");
    parse_blame(&git(
        &root,
        &["blame", "--porcelain", "-L", &range, "--", &relative],
    )?)
}

/// GitHub URL for `path` at `line` on the current branch, from `gh browse`.
#[tauri::command]
pub async fn github_url(path: String, line: u32) -> Result<String, String> {
    let (root, relative) = repo_relative(&path).ok_or("not in a git repo")?;
    let target = format!("{relative}:{line}");
    let mut args = vec!["browse", target.as_str(), "--no-browser"];
    let branch = git(&root, &["branch", "--show-current"])
        .map(|b| b.trim().to_string())
        .unwrap_or_default();
    if !branch.is_empty() {
        args.extend(["--branch", branch.as_str()]);
    }
    let out = Command::new("gh")
        .args(&args)
        .current_dir(&root)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Creates branch `branch` from HEAD in a new worktree beside the main repo and copies this
/// worktree's git-ignored `.env*` files into it. The port is 3000 + the new worktree's position
/// in `git worktree list`, so parallel dev servers do not collide.
#[tauri::command]
pub async fn git_worktree_add(root: String, branch: String) -> Result<NewWorktree, String> {
    let list = git_checked(&root, &["worktree", "list", "--porcelain"])?;
    let main = parse_worktrees(&list)
        .first()
        .copied()
        .ok_or("no worktrees found")?
        .to_string();
    let dir = worktree_dir(&main, &branch);
    let path = dir.to_string_lossy().into_owned();
    git_checked(&root, &["worktree", "add", "-b", &branch, &path])?;

    let ignored = git(
        &root,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    );
    for file in env_files(&ignored.unwrap_or_default()) {
        let target = dir.join(file);
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::copy(Path::new(&root).join(file), target);
    }

    let count = parse_worktrees(&git_checked(&root, &["worktree", "list", "--porcelain"])?).len();
    Ok(NewWorktree {
        path,
        port: BASE_PORT + count.saturating_sub(1) as u16,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numstat_counts_lines_per_file_and_skips_binary() {
        let counts = parse_numstat("10\t2\ta.ts\n-\t-\timg.png\n5\t0\tsrc/b c.ts\n");
        assert_eq!(counts.get("a.ts"), Some(&(10, 2)));
        assert_eq!(counts.get("img.png"), Some(&(0, 0)));
        assert_eq!(counts.get("src/b c.ts"), Some(&(5, 0)));
        assert!(parse_numstat("").is_empty());
    }

    #[test]
    fn status_reads_entries_branch_counts_and_stash() {
        let out = concat!(
            "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0",
            "# branch.ab +2 -1\0# stash 3\0",
            "1 .M N... 100644 100644 100644 a1 a2 src/a.ts\0",
            "2 R. N... 100644 100644 100644 b1 b2 R100 new name.ts\0old name.ts\0",
            "u UU N... 100644 100644 100644 100644 c1 c2 c3 both.ts\0",
            "? notes dir/x.md\0",
        );
        let status = parse_status(out);
        let staging: Vec<_> = status
            .files
            .iter()
            .map(|f| (f.staged, f.unstaged))
            .collect();
        assert_eq!(
            staging,
            vec![(false, true), (true, false), (false, true), (false, true)]
        );
        let paths: Vec<_> = status
            .files
            .into_iter()
            .map(|f| (f.status, f.path))
            .collect();
        assert_eq!(
            paths,
            vec![
                ("M".into(), "src/a.ts".into()),
                ("R".into(), "new name.ts".into()),
                ("UU".into(), "both.ts".into()),
                ("??".into(), "notes dir/x.md".into()),
            ]
        );
        assert_eq!((status.ahead, status.behind, status.stash), (2, 1, 3));
        assert_eq!(status.head, "abc");
        assert_eq!(parse_status(""), Status::default());
    }

    /// Check against a real repo: `DISPATCH_REPO=<path> cargo test real_worktree -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_worktree_status() {
        let root = std::env::var("DISPATCH_REPO").expect("set DISPATCH_REPO");
        let started = std::time::Instant::now();
        let rows = tauri::async_runtime::block_on(git_worktree_status(root));
        println!("{} worktrees in {:?}", rows.len(), started.elapsed());
        for row in &rows {
            println!(
                "{} | {} | changed {} | +{} -{} | {} files | {}",
                row.path,
                row.branch,
                row.changed,
                row.ahead,
                row.behind,
                row.files.len(),
                row.last_subject
            );
        }
        assert!(!rows.is_empty());
    }

    #[test]
    fn merge_tree_lists_conflicted_names() {
        assert_eq!(
            parse_merge_tree("abc123\0f.txt\0dir/g h.txt\0"),
            vec!["f.txt".to_string(), "dir/g h.txt".to_string()]
        );
        assert_eq!(
            parse_merge_tree("abc123\nf.txt\0"),
            vec!["f.txt".to_string()]
        );
        assert!(parse_merge_tree("abc123\n").is_empty());
    }

    #[test]
    fn name_status_keeps_the_new_path_of_renames() {
        let files: Vec<_> =
            parse_name_status("M\0src/a.ts\0R087\0old.ts\0new name.ts\0D\0gone.ts\0")
                .into_iter()
                .map(|f| (f.status, f.path))
                .collect();
        assert_eq!(
            files,
            vec![
                ("M".into(), "src/a.ts".into()),
                ("R".into(), "new name.ts".into()),
                ("D".into(), "gone.ts".into()),
            ]
        );
    }

    #[test]
    fn only_hex_ids_pass_as_commits() {
        assert!(is_commit_id("7bf146df"));
        assert!(!is_commit_id("--output=/tmp/x"));
        assert!(!is_commit_id("main..HEAD"));
        assert!(!is_commit_id("abc"));
    }

    #[test]
    fn checks_fail_beats_pending_beats_pass() {
        let pass = json!({"conclusion": "SUCCESS"});
        let running = json!({"status": "IN_PROGRESS", "conclusion": ""});
        let failed = json!({"state": "FAILURE"});
        assert_eq!(summarize_checks(&json!([pass, running, failed])), "fail");
        assert_eq!(summarize_checks(&json!([pass, running])), "pending");
        assert_eq!(
            summarize_checks(&json!([pass, {"conclusion": "SKIPPED"}])),
            "pass"
        );
        assert_eq!(summarize_checks(&json!([])), "");
        assert_eq!(summarize_checks(&Value::Null), "");
    }

    #[test]
    fn worktree_list_gives_paths_main_first() {
        let out = "worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app-4\nHEAD def\ndetached\n\n";
        assert_eq!(parse_worktrees(out), vec!["/w/app", "/w/app-4"]);
    }

    #[test]
    fn new_worktree_sits_next_to_the_main_repo() {
        assert_eq!(
            worktree_dir("/w/app", "feat/login"),
            PathBuf::from("/w/app-feat-login")
        );
    }

    #[test]
    fn env_files_skip_ignored_folders_and_other_files() {
        let out =
            ".env\0client/.env.local\0node_modules/\0.envrc-dir/\0dist/app.js\0server/env.ts\0";
        assert_eq!(env_files(out), vec![".env", "client/.env.local"]);
    }

    #[test]
    fn blame_reads_porcelain_and_marks_uncommitted_lines() {
        let out =
            "a1b2c3d4e5f6 12 12 1\nauthor Ada\nauthor-time 1700000000\nsummary Fix tabs\n\tcode\n";
        let line = parse_blame(out).unwrap();
        assert_eq!(
            (
                line.hash.as_str(),
                line.author.as_str(),
                line.time,
                line.summary.as_str()
            ),
            ("a1b2c3d", "Ada", 1700000000, "Fix tabs")
        );
        let uncommitted = "0000000000000000 3 3 1\nauthor Not Committed Yet\nauthor-time 1700000001\nsummary Version of a.ts from a.ts\n";
        assert_eq!(
            parse_blame(uncommitted).map(|l| l.hash),
            Some(String::new())
        );
        assert!(parse_blame("").is_none());
    }

    #[test]
    fn pr_list_parses_gh_output() {
        let out = r#"[{"number":12,"title":"Fix","headRefName":"fix/a","author":{"login":"ada"}}]"#;
        assert_eq!(
            parse_pr_list(out),
            vec![PrSummary {
                number: 12,
                title: "Fix".into(),
                branch: "fix/a".into(),
                author: "ada".into()
            }]
        );
        assert_eq!(parse_pr_list("not json"), vec![]);
    }

    #[test]
    fn pr_parses_gh_output() {
        let pr = parse_pr(
            r#"{"number":7528,"title":"t","url":"u","state":"OPEN","reviewDecision":"","statusCheckRollup":[]}"#,
        );
        assert_eq!(
            pr.map(|p| (p.number, p.state, p.checks)),
            Some((7528, "OPEN".into(), String::new()))
        );
        assert_eq!(parse_pr("no pull requests found"), None);
    }
}
