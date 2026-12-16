//! One-way previews. The model's normal apply_patch call remains the only writer.
//! A Desktop agent can send a growing patch section, or an app-server client
//! can forward its public JSONL notifications. Never forward unrelated events.
use serde_json::{Value, json};
use std::io::{self, BufRead, Read};
use std::{collections::HashMap, env, path::Path, path::PathBuf};

const LIMIT: u64 = 2 * 1024 * 1024;

fn section(text: &str) -> Option<(&str, bool, String)> {
    let mut lines = text.lines();
    let mut header = lines.next()?;
    if header == "*** Begin Patch" {
        header = lines.next()?;
    }
    let add = header.strip_prefix("*** Add File: ");
    let file = add.or_else(|| header.strip_prefix("*** Update File: "))?;
    if file.trim().is_empty() {
        return None;
    }
    let mut body = String::new();
    for line in lines {
        if line == "*** End Patch" {
            break;
        }
        let line = if add.is_some() {
            line.strip_prefix('+')?
        } else if line.starts_with("*** ") && line != "*** End of File" {
            return None;
        } else {
            line
        };
        body.push_str(line);
        body.push('\n');
    }
    Some((file, add.is_some(), body))
}

struct Draft<'a> {
    thread: &'a str,
    session: &'a str,
    turn: Option<&'a str>,
    item: Option<&'a str>,
}

impl Draft<'_> {
    fn send(&self, cwd: &Path, file: &str, added: bool, diff: &str) {
        if self.thread.is_empty() || file.is_empty() || diff.is_empty() {
            return;
        }
        self.frame(&cwd.join(file), json!({"added": added, "diff": diff}));
    }

    /// The editor closes every preview of this call.
    fn cancel(&self, path: &Path) {
        self.frame(path, json!({"phase": "cancelled"}));
    }

    fn frame(&self, path: &Path, mut frame: Value) {
        frame["version"] = json!(1);
        frame["agent"] = json!("codex");
        frame["kind"] = json!("codexDraft");
        frame["thread_id"] = json!(self.thread);
        frame["session_id"] = json!(self.session);
        frame["turn_id"] = json!(self.turn);
        frame["tool_use_id"] = json!(self.item);
        frame["path"] = json!(path);
        for stream in crate::listener::connect_each(path.parent().map(Into::into)) {
            crate::listener::send_frame(stream, &frame);
        }
    }
}

/// A patch that has been previewed and has not finished yet.
struct Open {
    thread: String,
    turn: String,
    files: Vec<PathBuf>,
}

impl Open {
    fn cancel(&self, item: &str) {
        for file in &self.files {
            Draft {
                thread: &self.thread,
                session: &self.thread,
                turn: Some(&self.turn),
                item: Some(item),
            }
            .cancel(file);
        }
    }
}

fn notification(cwd: &Path, open: &mut HashMap<String, Open>, event: &Value) -> Option<()> {
    let p = &event["params"];
    let thread = p["threadId"].as_str()?;
    match event["method"].as_str()? {
        "item/fileChange/patchUpdated" => (),
        // The hook confirms an applied patch. A failed or declined one only ends here.
        "item/completed" => {
            let item = p["item"]["id"].as_str()?;
            let patch = open.remove(item)?;
            if matches!(p["item"]["status"].as_str(), Some("failed" | "declined")) {
                patch.cancel(item);
            }
            return Some(());
        }
        // An interrupted turn can leave a patch without any outcome.
        "turn/completed" => {
            let turn = p["turn"]["id"].as_str()?;
            open.retain(|item, patch| {
                let ended = patch.thread == thread && patch.turn == turn;
                if ended {
                    patch.cancel(item);
                }
                !ended
            });
            return Some(());
        }
        _ => return None,
    }
    let (turn, item) = (p["turnId"].as_str()?, p["itemId"].as_str()?);
    let draft = Draft {
        thread,
        session: thread,
        turn: Some(turn),
        item: Some(item),
    };
    let patch = open.entry(item.into()).or_insert_with(|| Open {
        thread: thread.into(),
        turn: turn.into(),
        files: vec![],
    });
    for change in p["changes"].as_array()? {
        let kind = &change["kind"];
        if !kind["move_path"].is_null() || !kind["movePath"].is_null() {
            continue;
        }
        let added = match kind["type"].as_str() {
            Some("add") => true,
            Some("update") => false,
            _ => continue,
        };
        if let (Some(file), Some(diff)) = (change["path"].as_str(), change["diff"].as_str()) {
            draft.send(cwd, file, added, diff);
            let path = cwd.join(file);
            if !patch.files.contains(&path) {
                patch.files.push(path);
            }
        }
    }
    Some(())
}

pub fn run(events: bool) {
    let Ok(cwd) = env::current_dir() else { return };
    let mut input = io::stdin().lock();
    if events {
        // Bound each line, including malformed or unterminated input.
        let mut bytes = Vec::new();
        let mut open = HashMap::new();
        loop {
            bytes.clear();
            match input.by_ref().take(LIMIT + 1).read_until(b'\n', &mut bytes) {
                Ok(n) if n > 0 && n <= LIMIT as usize => (),
                _ => break,
            }
            if let Ok(event) = serde_json::from_slice(&bytes) {
                notification(&cwd, &mut open, &event);
            }
        }
        return;
    }
    let Ok(thread) = env::var("CODEX_THREAD_ID") else {
        return;
    };
    let session = env::var("CODEX_SESSION_ID").unwrap_or_else(|_| thread.clone());
    let mut text = String::new();
    if matches!(input.take(LIMIT + 1).read_to_string(&mut text), Ok(1..))
        && text.len() <= LIMIT as usize
        && let Some((file, added, diff)) = section(&text)
    {
        Draft {
            thread: &thread,
            session: &session,
            turn: None,
            item: None,
        }
        .send(&cwd, file, added, &diff);
    }
}

#[test]
fn preview_only_one_patch_section() {
    assert_eq!(
        section("*** Begin Patch\r\n*** Add File: a b.js\r\n+à\r\n+\r\n*** End Patch"),
        Some(("a b.js", true, "à\n\n".into()))
    );
    assert_eq!(
        section("*** Update File: a\n@@\n-old\n+new"),
        Some(("a", false, "@@\n-old\n+new\n".into()))
    );
    assert!(section("*** Delete File: a").is_none());
    assert!(section("*** Add File: a\n+code\n*** Update File: b").is_none());
    assert!(section("*** Update File: a\n*** Move to: b").is_none());
}
