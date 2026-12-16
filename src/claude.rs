//! Claude Code subagents share their parent's session id and environment, so a
//! command they run cannot tell them apart. Claude Code stores each subagent's
//! transcript as `<session>/subagents/agent-<id>.jsonl`, next to the session's own
//! `<session>.jsonl`, and appends a tool call to it before running it: the
//! subagent whose transcript holds the still unanswered call is the one that ran
//! this command. Only transcripts written in the last minutes are read, and only
//! their tails, so a session without running subagents costs one directory read.

use serde::Deserialize;
use std::{
    env, fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

/// Transcripts untouched for longer than this cannot hold a running command.
const ACTIVE: Duration = Duration::from_secs(120);
/// A tool call is written right before it runs, so it sits near the end.
const TAIL_BYTES: u64 = 512 * 1024;
const MAX_TRANSCRIPTS: usize = 16;
const MAX_TITLE_CHARS: usize = 80;

#[derive(Default)]
pub(crate) struct Subagent {
    pub id: String,
    pub kind: Option<String>,
    pub title: Option<String>,
}

#[derive(Deserialize)]
struct Meta {
    #[serde(rename = "agentType")]
    agent_type: Option<String>,
    description: Option<String>,
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(crate) fn short(text: String) -> String {
    let text = text.split(['\r', '\n']).next().unwrap_or("").trim();
    match text.char_indices().nth(MAX_TITLE_CHARS) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

/// The folder holding a session's subagents, beside its transcript. Accepts the
/// session's transcript or the transcript of one of its subagents.
pub(crate) fn session_dir(transcript: &Path) -> PathBuf {
    match transcript.parent() {
        Some(parent) if parent.file_name().is_some_and(|name| name == "subagents") => {
            parent.parent().unwrap_or(parent).to_path_buf()
        }
        _ => transcript.with_extension(""),
    }
}

/// The transcript of one subagent of the session.
pub(crate) fn subagent_transcript(transcript: &Path, id: &str) -> PathBuf {
    session_dir(transcript)
        .join("subagents")
        .join(format!("agent-{id}.jsonl"))
}

/// Type and task description Claude Code records when it starts a subagent.
pub(crate) fn describe(session_dir: &Path, id: &str) -> Subagent {
    let meta = valid_id(id)
        .then(|| {
            fs::read(
                session_dir
                    .join("subagents")
                    .join(format!("agent-{id}.meta.json")),
            )
            .ok()
        })
        .flatten()
        .filter(|bytes| bytes.len() <= 64 * 1024)
        .and_then(|bytes| serde_json::from_slice::<Meta>(&bytes).ok());
    Subagent {
        id: id.to_owned(),
        kind: meta.as_ref().and_then(|m| m.agent_type.clone()).map(short),
        title: meta.and_then(|m| m.description).map(short),
    }
}

/// Claude Code names a project folder after its path, with every character other
/// than an ASCII letter or digit replaced by `-`.
fn project_name(path: &Path) -> String {
    let path = path.to_string_lossy();
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn projects() -> Option<PathBuf> {
    env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|home| home.join(".claude")))
        .map(|dir| dir.join("projects"))
}

/// A session started in a parent folder keeps its transcript under that folder's name.
fn find_session(cwd: &Path, session: &str) -> Option<PathBuf> {
    let projects = projects()?;
    cwd.ancestors()
        .map(|dir| projects.join(project_name(dir)).join(session))
        .find(|dir| dir.with_extension("jsonl").is_file())
}

/// The subagent of `session` that is running a command mentioning every word of `words`.
pub(crate) fn running_subagent(cwd: &Path, session: &str, words: &[&str]) -> Option<Subagent> {
    if !valid_id(session) || words.is_empty() {
        return None;
    }
    let dir = find_session(cwd, session)?;
    let now = SystemTime::now();
    let mut recent: Vec<(SystemTime, PathBuf, String)> = fs::read_dir(dir.join("subagents"))
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name
                .strip_prefix("agent-")?
                .strip_suffix(".jsonl")?
                .to_owned();
            let modified = entry.metadata().ok()?.modified().ok()?;
            (valid_id(&id) && now.duration_since(modified).unwrap_or_default() <= ACTIVE)
                .then(|| (modified, entry.path(), id))
        })
        .collect();
    recent.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.0));
    recent.truncate(MAX_TRANSCRIPTS);
    let escaped: Vec<String> = words.iter().map(|word| json_escaped(word)).collect();
    recent
        .into_iter()
        .find(|(_, path, _)| pending_call(path, &escaped, words))
        .map(|(_, _, id)| describe(&dir, &id))
}

fn json_escaped(text: &str) -> String {
    let quoted = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into());
    quoted[1..quoted.len() - 1].to_owned()
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    needle.is_empty()
        || haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

fn tail(path: &Path) -> Option<Vec<u8>> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut bytes).ok()?;
    if start > 0 {
        // The first row is cut: skip to the next whole one.
        let first = bytes.iter().position(|&b| b == b'\n')? + 1;
        bytes.drain(..first);
    }
    Some(bytes)
}

/// Whether the transcript ends with a call that mentions every word and has no
/// result yet. `escaped` holds the words as they appear inside a JSON string.
fn pending_call(path: &Path, escaped: &[String], words: &[&str]) -> bool {
    let Some(bytes) = tail(path) else {
        return false;
    };
    let mut end = bytes.len();
    for row in bytes.rsplit(|&b| b == b'\n') {
        let start = end - row.len();
        end = start.saturating_sub(1);
        if !contains(row, br#""tool_use""#)
            || !escaped.iter().all(|word| contains(row, word.as_bytes()))
        {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(row) else {
            continue;
        };
        let later = &bytes[start + row.len()..];
        let calls = value["message"]["content"].as_array().into_iter().flatten();
        for call in calls.filter(|c| c["type"] == "tool_use") {
            let (Some(id), Some(command)) =
                (call["id"].as_str(), call["input"]["command"].as_str())
            else {
                continue;
            };
            if words.iter().all(|word| command.contains(word))
                && !contains(later, format!(r#""tool_use_id":"{id}""#).as_bytes())
            {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_folders_follow_claude_code_naming() {
        assert_eq!(
            project_name(Path::new(r"\\?\C:\Users\me\projects\melopita-ai")),
            "C--Users-me-projects-melopita-ai"
        );
        assert_eq!(project_name(Path::new("/home/me/a.b")), "-home-me-a-b");
    }

    #[test]
    fn titles_are_one_short_line() {
        assert_eq!(short("  Fix parser\nmore".into()), "Fix parser");
        assert_eq!(short("é".repeat(90)).chars().count(), MAX_TITLE_CHARS + 1);
        assert!(!valid_id("../x") && valid_id("a502ee1c-x_1"));
    }

    #[test]
    fn only_an_unanswered_call_with_every_word_is_running() {
        let dir = env::temp_dir().join(format!("melopita-claude-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("agent-x.jsonl");
        let call = |id: &str, command: &str| {
            serde_json::json!({"type":"assistant","message":{"content":[
                {"type":"tool_use","id":id,"name":"Bash","input":{"command":command}}]}})
            .to_string()
        };
        let result = |id: &str| {
            serde_json::json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":id}]}})
            .to_string()
        };
        let words = ["preview", r"src\a b.rs"];
        let escaped: Vec<String> = words.iter().map(|w| json_escaped(w)).collect();
        let check = |rows: &[String]| {
            fs::write(&file, rows.join("\n") + "\n").unwrap();
            pending_call(&file, &escaped, &words)
        };
        let command = r#"rtk proxy melopita preview "src\a b.rs" 1 4"#;
        assert!(check(&[call("t1", command)]));
        assert!(!check(&[call("t1", command), result("t1")]));
        assert!(check(&[
            call("t0", command),
            result("t0"),
            call("t1", command)
        ]));
        assert!(!check(&[call("t1", r"melopita read src\a b.rs")]));
        fs::remove_dir_all(&dir).unwrap();
    }
}
