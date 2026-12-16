use super::{discovery, hooks};
use crate::ui;
use serde_json::{Value, json};
use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

#[derive(Debug, PartialEq)]
enum Trust {
    Trusted,
    ApprovalRequired,
    Disabled,
    Unverified,
}

pub(super) fn report(settings: &Path, matcher: &str) {
    let status = inspect(settings, matcher).unwrap_or(Trust::Unverified);
    let label = match status {
        Trust::Trusted => "Trusted",
        Trust::ApprovalRequired => "Approval required",
        Trust::Disabled => "Disabled",
        Trust::Unverified => "Unable to verify",
    };
    ui::row("Hook trust", label, status == Trust::Trusted);
    if status != Trust::Trusted {
        ui::note("  Review Melopita hooks in Codex /hooks or Settings > Hooks.");
    }
}

fn inspect(settings: &Path, matcher: &str) -> Option<Trust> {
    let codex = discovery::AGENTS.iter().find(|agent| agent.id == "codex")?;
    let exe = codex.discover()?;
    let cwd = env::current_dir().ok()?;
    let mut child = Command::new(exe)
        .args(["app-server", "--stdio"])
        .current_dir(env::home_dir()?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    // Keep status usable even if an older app server never answers.
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let _ = send.send(list_hooks(input, output, &cwd));
    });
    let response = receive.recv_timeout(Duration::from_secs(5));
    let _ = child.kill();
    let _ = child.wait();
    let response = response.ok()??;
    let mut commands = vec![
        json!("melopita hook --agent codex --editor"),
        hooks::hook_handler("codex").ok()?["command"].clone(),
    ];
    if let Some(installed) = hooks::installed_codex_handler() {
        commands.push(installed["command"].clone());
    }
    Some(classify(&response, settings, matcher, &commands))
}

fn list_hooks(mut input: impl Write, output: impl Read, cwd: &Path) -> Option<Value> {
    let mut lines = BufReader::new(output.take(8 * 1024 * 1024)).lines();
    let mut reply = |id: u64| {
        for line in lines.by_ref() {
            let frame: Value = serde_json::from_str(&line.ok()?).ok()?;
            if frame["id"] == id {
                return frame.get("result").cloned();
            }
        }
        None
    };
    let init = json!({"id": 1, "method": "initialize", "params": {
        "clientInfo": {"name": "melopita", "version": env!("CARGO_PKG_VERSION")},
        "capabilities": {"experimentalApi": true}
    }});
    writeln!(input, "{init}").ok()?;
    reply(1)?;
    let request = json!({"id": 2, "method": "hooks/list", "params": {"cwds": [cwd]}});
    writeln!(input, "{}", json!({"method": "initialized"})).ok()?;
    writeln!(input, "{request}").ok()?;
    reply(2)
}

fn classify(result: &Value, settings: &Path, matcher: &str, commands: &[Value]) -> Trust {
    let mut covered = [false; hooks::EVENTS.len()];
    let mut disabled = false;
    let mut unknown = false;
    let rows = result["data"].as_array().into_iter().flatten();
    for hook in rows.flat_map(|row| row["hooks"].as_array().into_iter().flatten()) {
        let Some(source) = hook["sourcePath"].as_str() else {
            continue;
        };
        if Path::new(source) != settings
            || !hook["command"].is_string()
            || !commands.contains(&hook["command"])
        {
            continue;
        }
        let event = hook["eventName"].as_str().unwrap_or_default();
        let Some(index) = hooks::EVENTS
            .iter()
            .position(|e| e.eq_ignore_ascii_case(event))
        else {
            continue;
        };
        let pattern = hook["matcher"].as_str().unwrap_or_default();
        if !(matches!(pattern, "" | "*")
            || (hooks::EVENTS[index] == "PostToolUse" && pattern == matcher))
        {
            continue;
        }
        match (hook["enabled"].as_bool(), hook["trustStatus"].as_str()) {
            (Some(false), _) => disabled = true,
            (Some(true), Some("trusted")) => covered[index] = true,
            (Some(true), Some("untrusted" | "modified")) => return Trust::ApprovalRequired,
            _ => unknown = true,
        }
    }
    if disabled {
        Trust::Disabled
    } else if unknown || covered.contains(&false) {
        Trust::Unverified
    } else {
        Trust::Trusted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trust_requires_all_melopita_events_from_the_expected_source() {
        let settings = Path::new("user/hooks.json");
        let command = json!("melopita hook --agent codex --editor");
        let entries = hooks::EVENTS.map(|event| {
            json!({
                "eventName": event, "command": command, "sourcePath": settings,
                "enabled": true, "trustStatus": "trusted"
            })
        });
        let mut result = json!({"data": [{"hooks": entries}]});
        let commands = [command];
        let check = |value: &Value| classify(value, settings, "^apply_patch$", &commands);
        let edit = &mut result["data"][0]["hooks"][4];
        edit["eventName"] = json!("postToolUse");
        edit["matcher"] = json!("^apply_patch$");
        assert_eq!(check(&result), Trust::Trusted);
        result["data"][0]["hooks"][4]["trustStatus"] = json!("untrusted");
        assert_eq!(check(&result), Trust::ApprovalRequired);
        result["data"][0]["hooks"][4]["enabled"] = json!(false);
        assert_eq!(check(&result), Trust::Disabled);
        result["data"][0]["hooks"][4]["sourcePath"] = json!("project/hooks.json");
        assert_eq!(check(&result), Trust::Unverified);
        result["data"][0]["hooks"][4]["sourcePath"] = json!(settings);
        result["data"][0]["hooks"][4]["command"] = json!("another tool");
        assert_eq!(check(&result), Trust::Unverified);
        assert_eq!(check(&Value::Null), Trust::Unverified);
    }
}
