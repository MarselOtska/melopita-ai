use serde_json::{Value, json};
use std::{io, path::Path};

/// Registered for every agent. Each adds its own end-of-turn signal.
pub(super) const EVENTS: [&str; 5] = [
    "SessionStart",
    "SessionEnd",
    "SubagentStart",
    "SubagentStop",
    "PostToolUse",
];

/// Claude Code reports the end of a response through `Stop`. The extension
/// asks the Codex app server instead, which needs no extra hook approval.
pub(super) fn events(agent: &str) -> impl Iterator<Item = &'static str> {
    EVENTS
        .into_iter()
        .chain((agent == "claude-code").then_some("Stop"))
}

pub(super) fn install(path: &Path, agent: &str, edit_matcher: &str) -> io::Result<bool> {
    super::config::update(path, |config| {
        Ok(merge(config, agent, edit_matcher, None)? > 0)
    })
}

pub(super) fn inspect(path: &Path, agent: &str, matcher: &str) -> io::Result<(&'static str, bool)> {
    let Some(bytes) = super::config::read_optional(path)? else {
        return Ok(("Not configured", false));
    };
    let mut config = super::config::parse(Some(&bytes))?;
    if agent == "claude-code" && config["disableAllHooks"] == true {
        return Ok(("Disabled in user settings", false));
    }
    // Apply the same coverage check as init to an in-memory copy only.
    let installed = (agent == "codex").then(installed_codex_handler).flatten();
    if merge(&mut config, agent, matcher, installed.as_ref())? > 0 {
        Ok(("Setup needed", false))
    } else {
        Ok(("Configured", true))
    }
}

pub(super) fn merge(
    config: &mut Value,
    agent: &str,
    edit_matcher: &str,
    installed: Option<&Value>,
) -> io::Result<usize> {
    let invalid =
        |field: &str| io::Error::new(io::ErrorKind::InvalidData, format!("invalid {field}"));
    let config = config
        .as_object_mut()
        .ok_or_else(|| invalid("settings object"))?;
    let hooks = config
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| invalid("hooks object"))?;
    let handler = hook_handler(agent)?;
    let legacy = format!("melopita hook --agent {agent} --editor");
    let mut added = 0;
    for event in events(agent) {
        let matcher = (event == "PostToolUse").then_some(edit_matcher);
        let groups = hooks
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| invalid(event))?;
        if groups.iter().any(|group| {
            let pattern = group.get("matcher").and_then(Value::as_str);
            (pattern == matcher || matches!(pattern, None | Some("" | "*")))
                && group["hooks"].as_array().is_some_and(|handlers| {
                    handlers.iter().any(|h| {
                        h["type"] == "command"
                            && (h["command"] == handler["command"]
                                || h["command"] == legacy
                                || installed.is_some_and(|exe| h["command"] == exe["command"]))
                    })
                })
        }) {
            continue;
        }
        let mut group = json!({"hooks": [&handler]});
        if let Some(pattern) = matcher {
            group["matcher"] = json!(pattern);
        }
        groups.push(group);
        added += 1;
    }
    Ok(added)
}

pub(super) fn hook_handler(agent: &str) -> io::Result<Value> {
    handler_for(agent, &std::env::current_exe()?)
}

// The extension can run a bundled CLI while hooks use the installed copy.
pub(super) fn installed_codex_handler() -> Option<Value> {
    let cargo = std::env::var_os("CARGO_HOME")
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".cargo")))?;
    let exe = cargo
        .join("bin")
        .join(format!("melopita{}", std::env::consts::EXE_SUFFIX));
    if !exe.is_file() {
        return None;
    }
    handler_for("codex", &exe).ok()
}

/// The running CLI, as another program can start it without a shell.
pub(super) fn executable() -> io::Result<String> {
    let exe = std::env::current_exe()?;
    let exe = exe
        .to_str()
        .ok_or_else(|| io::Error::other("non-UTF-8 executable path"))?;
    Ok(exe.strip_prefix(r"\\?\").unwrap_or(exe).to_owned())
}

fn handler_for(agent: &str, exe: &Path) -> io::Result<Value> {
    // A global hook runs from the project directory. Invoke the installed
    // binary directly so a same-named executable in a project cannot shadow it.
    let exe = exe
        .to_str()
        .ok_or_else(|| io::Error::other("non-UTF-8 executable path"))?;
    #[cfg(windows)]
    let exe = exe.strip_prefix(r"\\?\").unwrap_or(exe).replace('\\', "/");
    let mut handler = json!({"type": "command", "timeout": 3});
    let program = if exe
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "/:._-".contains(c))
    {
        exe.to_string()
    } else if cfg!(windows) && agent == "claude-code" {
        handler["shell"] = json!("powershell");
        format!("& '{}'", exe.replace('\'', "''"))
    } else if cfg!(windows) {
        // Codex's default Windows hook shell is cmd.exe. Quoting protects
        // spaces and metacharacters, but cmd expands percent variables even
        // inside quotes.
        if exe.contains(['%', '!', '\r', '\n']) {
            return Err(io::Error::other(
                "cannot safely quote this executable path for cmd.exe",
            ));
        }
        format!("\"{exe}\"")
    } else {
        format!("'{}'", exe.replace('\'', "'\\''"))
    };
    let flags = match agent {
        "antigravity" => "",
        "gemini" => {
            handler["timeout"] = json!(3000);
            " --native"
        }
        _ => " --editor",
    };
    handler["command"] = json!(format!("{program} hook --agent {agent}{flags}"));
    Ok(handler)
}
