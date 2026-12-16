//! Edits shown while the agent is still writing them. Its plugin passes on the
//! tool arguments piece by piece, as JSON text cut at any character. The hook
//! that follows the finished edit stays the authority on what was written.

use crate::hook::SubagentFields;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead},
    path::PathBuf,
};

/// Bounds a runaway stream. The finished edit still arrives through the hook.
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;

/// One line from the plugin: a call begins, continues or will not be applied.
#[derive(Deserialize)]
struct Message {
    id: String,
    tool: Option<String>,
    agent_id: Option<String>,
    json: Option<String>,
    /// Names the file of a cancelled call, whose stream has already ended.
    cancel: Option<String>,
}

#[derive(Serialize)]
struct Frame<'a> {
    version: u8,
    kind: &'static str,
    agent: &'a str,
    session_id: &'a str,
    cwd: &'a str,
    tool_use_id: &'a str,
    #[serde(flatten)]
    subagent: &'a SubagentFields,
    phase: &'static str,
    path: &'a str,
    /// Each frame travels on its own connection: the editor drops a stream with a gap.
    seq: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    old: Option<&'a str>,
    /// The other occurrences change too, known at the latest with the last argument.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    replace_all: bool,
    text: &'a str,
}

/// The top-level string arguments, and those that are true, of a JSON object that is still arriving.
#[derive(Default)]
struct Args {
    done: HashMap<String, String>,
    key: String,
    /// The string being read, at any depth.
    text: Option<String>,
    escape: Option<String>,
    high: Option<u32>,
    depth: usize,
    value: bool,
    finished: bool,
}

impl Args {
    fn push(&mut self, json: &str) {
        for c in json.chars() {
            let Some(text) = &mut self.text else {
                match c {
                    '"' => self.text = Some(String::new()),
                    '{' | '[' => self.depth += 1,
                    '}' | ']' => {
                        self.depth = self.depth.saturating_sub(1);
                        self.finished |= self.depth == 0;
                    }
                    ':' if self.depth == 1 => self.value = true,
                    ',' if self.depth == 1 => self.value = false,
                    't' if self.depth == 1 && self.value => {
                        let key = std::mem::take(&mut self.key);
                        self.done.insert(key, "true".into());
                    }
                    _ => {}
                }
                continue;
            };
            if let Some(escape) = &mut self.escape {
                escape.push(c);
                if escape.starts_with('u') && escape.len() < 5 {
                    continue;
                }
                let decoded = match escape.as_bytes()[0] {
                    b'u' => {
                        let unit = u32::from_str_radix(&escape[1..], 16).unwrap_or(0xfffd);
                        match (self.high.take(), unit) {
                            (_, 0xd800..0xdc00) => {
                                self.high = Some(unit);
                                None
                            }
                            (Some(high), 0xdc00..0xe000) => {
                                char::from_u32(0x10000 + ((high - 0xd800) << 10) + unit - 0xdc00)
                            }
                            _ => Some(char::from_u32(unit).unwrap_or('\u{fffd}')),
                        }
                    }
                    b'n' => Some('\n'),
                    b't' => Some('\t'),
                    b'r' => Some('\r'),
                    b'b' => Some('\u{8}'),
                    b'f' => Some('\u{c}'),
                    _ => Some(c),
                };
                text.extend(decoded);
                self.escape = None;
            } else if c == '\\' {
                self.escape = Some(String::new());
            } else if c == '"' {
                let text = self.text.take().unwrap_or_default();
                if self.depth != 1 {
                    continue;
                }
                if self.value {
                    self.done.insert(std::mem::take(&mut self.key), text);
                } else {
                    self.key = text;
                }
            } else {
                text.push(c);
            }
        }
    }

    /// A value as far as it has arrived.
    fn partial(&self, key: &str) -> Option<&str> {
        self.done.get(key).map(String::as_str).or_else(|| {
            let open = self.value && self.depth == 1 && self.key == key;
            self.text.as_deref().filter(|_| open)
        })
    }
}

struct Call {
    tool: String,
    subagent: SubagentFields,
    args: Args,
    /// Bytes of the new text already sent.
    sent: usize,
    seq: u32,
    /// No editor has this file open, or it stopped answering.
    closed: bool,
}

struct Session<'a> {
    agent: &'a str,
    id: String,
    cwd: String,
}

impl Session<'_> {
    fn send(&self, id: &str, call: &mut Call, phase: &'static str) {
        let Some(path) = call.args.done.get("file_path") else {
            return;
        };
        let old = call.args.done.get("old_string").map(String::as_str);
        if call.closed || call.tool == "Edit" && old.is_none() {
            return;
        }
        let key = if call.tool == "Edit" {
            "new_string"
        } else {
            "content"
        };
        let new = call.args.partial(key).unwrap_or_default();
        let text = &new[call.sent.min(new.len())..];
        if call.seq > 0 && text.is_empty() && phase == "text" {
            return;
        }
        let file = PathBuf::from(&self.cwd).join(path);
        let frame = Frame {
            version: 1,
            kind: "live",
            agent: self.agent,
            session_id: &self.id,
            cwd: &self.cwd,
            tool_use_id: id,
            subagent: &call.subagent,
            phase,
            path: file.to_str().unwrap_or(path),
            seq: call.seq,
            old: old.filter(|_| call.seq == 0),
            replace_all: phase == "done"
                && call
                    .args
                    .done
                    .get("replace_all")
                    .is_some_and(|v| v == "true"),
            text,
        };
        let streams = crate::listener::connect_each(file.parent().map(Into::into));
        call.closed = streams.is_empty() || new.len() > MAX_TEXT_BYTES;
        for stream in streams {
            crate::listener::send_frame(stream, &frame);
        }
        call.sent = new.len();
        call.seq += 1;
    }
}

/// Reads the plugin's messages until it closes the pipe at the end of a response.
pub fn run(agent: &str) {
    let (Ok(id), Ok(cwd)) = (
        env::var("CLAUDE_CODE_SESSION_ID"),
        env::var("CLAUDE_PROJECT_DIR"),
    ) else {
        return;
    };
    let session = Session { agent, id, cwd };
    let mut calls: HashMap<String, Call> = HashMap::new();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(message) = serde_json::from_str::<Message>(&line) else {
            continue;
        };
        if let Some(tool) = message.tool {
            calls.insert(
                message.id.clone(),
                Call {
                    tool,
                    subagent: SubagentFields {
                        agent_id: message.agent_id.filter(|id| crate::claude::valid_id(id)),
                        ..Default::default()
                    },
                    args: Args::default(),
                    sent: 0,
                    seq: 0,
                    closed: false,
                },
            );
        }
        let Some(call) = calls.get_mut(&message.id) else {
            continue;
        };
        if let Some(path) = message.cancel {
            call.args.done.insert("file_path".into(), path);
            call.args.done.entry("old_string".into()).or_default();
            session.send(&message.id, call, "cancelled");
            calls.remove(&message.id);
        } else if let Some(json) = message.json {
            call.args.push(&json);
            let phase = if call.args.finished { "done" } else { "text" };
            session.send(&message.id, call, phase);
            if call.args.finished {
                calls.remove(&message.id);
            }
        }
    }
    // The response was cut short: these calls will never run.
    for (id, mut call) in calls {
        if call.seq > 0 {
            session.send(&id, &mut call, "cancelled");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_decode_the_same_wherever_the_json_is_cut() {
        let text = "a \"quoted\" \\ path\n\t\u{1f989}\u{e9}/\u{1}\u{1f989}";
        let u = "\\u";
        let escaped =
            format!(r#"a \"quoted\" \\ path\n\t{u}d83e{u}dd89{u}00e9\/{u}0001"#) + "\u{1f989}";
        let json = format!(
            r#"{{"edits":[{{"content":"nested","a":[1,"]"]}}],"replace_all":false,"all":true, "file_path": "/x","content":"{escaped}"}}"#
        );
        let json: Vec<char> = json.chars().collect();
        for size in 1..json.len() {
            let mut args = Args::default();
            let mut seen = String::new();
            for piece in json.chunks(size) {
                assert!(!args.finished);
                args.push(&piece.iter().collect::<String>());
                let now = args.partial("content").unwrap_or_default();
                assert!(
                    text.starts_with(now) && now.starts_with(&seen),
                    "{size}: {now:?} after {seen:?}"
                );
                seen = now.to_owned();
            }
            assert!(args.finished);
            assert_eq!(args.done["file_path"], "/x");
            assert_eq!(args.done["content"], text);
            assert!(!args.done.contains_key("a") && !args.done.contains_key("replace_all"));
            assert_eq!(args.done["all"], "true");
        }
    }
}
