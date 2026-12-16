use super::{Mode, config, hooks};
use crate::ui;
use serde_json::{Map, Value, json};
use std::{env, fs, io, path::Path};

pub(super) const OWNER: &str = "melopita-ai";
type Merge = fn(&mut Value) -> io::Result<bool>;

fn object<'a>(value: &'a mut Value, key: &str) -> io::Result<&'a mut Map<String, Value>> {
    value
        .as_object_mut()
        .and_then(|map| map.entry(key).or_insert_with(|| json!({})).as_object_mut())
        .ok_or_else(|| io::Error::other(format!("expected an object for {key}")))
}

fn melopita_program(program: &str) -> bool {
    let path = Path::new(program);
    if path.is_relative() && path.components().count() != 1 {
        return false;
    }
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if cfg!(windows) {
        name.eq_ignore_ascii_case("melopita.exe") || name.eq_ignore_ascii_case("melopita")
    } else {
        name == "melopita"
    }
}

fn is_server(value: &Value) -> bool {
    value["command"].as_str().is_some_and(melopita_program)
        && value["args"].as_array().is_some_and(|args| {
            args.first().and_then(Value::as_str) == Some("antigravity")
                && (args.len() == 1 || (args.len() == 2 && args[1].is_string()))
        })
}

fn merge_server(config: &mut Value) -> io::Result<bool> {
    let servers = object(config, "mcpServers")?;
    if let Some(server) = servers.get(OWNER) {
        if !is_server(server) {
            return Err(io::Error::other(
                "the melopita-ai server name is already in use by another command",
            ));
        }
        return Ok(false);
    }
    if servers.get("last-ai-changes").is_some_and(is_server) {
        let legacy = servers.remove("last-ai-changes").unwrap();
        servers.insert(OWNER.into(), legacy);
    } else if servers.values().any(is_server) {
        // A user may have given their working server a different display name.
        return Ok(false);
    } else {
        let exe = env::current_exe()?;
        servers.insert(OWNER.into(), json!({"command":exe,"args":["antigravity"]}));
    }
    Ok(true)
}

pub(super) fn is_handler(value: &Value) -> bool {
    if value["type"] != "command" {
        return false;
    }
    let Some(program) = value["command"]
        .as_str()
        .and_then(|command| command.trim().strip_suffix(" hook --agent antigravity"))
    else {
        return false;
    };
    let program = program.strip_prefix("& ").unwrap_or(program).trim();
    melopita_program(program.trim_matches(['\'', '"']))
}

fn merge_hooks(config: &mut Value) -> io::Result<bool> {
    Ok(fill_hooks(config, false)? > 0)
}

pub(super) fn fill_hooks(config: &mut Value, active_only: bool) -> io::Result<usize> {
    let mut added = 0;
    for (event, tools) in [
        ("PreToolUse", &["write_file", "edit_file"][..]),
        ("PostToolUse", &["read_file", "write_file", "edit_file"][..]),
    ] {
        let providers = config
            .as_object()
            .ok_or_else(|| io::Error::other("expected a hooks object"))?;
        let mut missing = tools.to_vec();
        for groups in providers
            .values()
            .filter(|p| !active_only || p["enabled"] != false)
            .filter_map(|p| p[event].as_array())
        {
            for group in groups {
                if !group["hooks"]
                    .as_array()
                    .is_some_and(|handlers| handlers.iter().any(is_handler))
                {
                    continue;
                }
                match group["matcher"].as_str().unwrap_or("") {
                    "" | "*" => missing.clear(),
                    pattern => {
                        let re = regex_lite::Regex::new(pattern).map_err(io::Error::other)?;
                        missing.retain(|name| !re.is_match(name));
                    }
                }
            }
        }
        if missing.is_empty() {
            continue;
        }
        let groups = object(config, OWNER)?
            .entry(event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| io::Error::other(format!("expected an array for {event}")))?;
        let matcher = format!("^({})$", missing.join("|"));
        let handler = hooks::hook_handler("antigravity")?;
        if let Some(group) = groups.iter_mut().find(|g| g["matcher"] == matcher) {
            group["hooks"]
                .as_array_mut()
                .ok_or_else(|| io::Error::other("expected a hooks array"))?
                .push(handler);
        } else {
            groups.push(json!({"matcher":matcher, "hooks":[handler]}));
        }
        added += 1;
    }
    // Stop lists its handlers directly, without a tool matcher.
    let stops = config
        .as_object()
        .into_iter()
        .flat_map(|providers| providers.values())
        .filter(|p| !active_only || p["enabled"] != false)
        .filter_map(|p| p["Stop"].as_array())
        .flatten()
        .any(is_handler);
    if !stops {
        object(config, OWNER)?
            .entry("Stop")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or_else(|| io::Error::other("expected an array for Stop"))?
            .push(hooks::hook_handler("antigravity")?);
        added += 1;
    }
    Ok(added)
}

pub(super) fn report(mode: Mode) -> io::Result<()> {
    let desktop = super::discovery::DESKTOP;
    ui::section(desktop.name);
    if mode == Mode::Inspect {
        desktop.report_installation("Application");
    }
    let dir = env::home_dir()
        .ok_or_else(|| io::Error::other("missing home directory"))?
        .join(".gemini/config");
    let files: [(&str, &str, Merge); 2] = [
        ("MCP server", "mcp_config.json", merge_server),
        ("File hooks", "hooks.json", merge_hooks),
    ];
    let mut updates = Vec::new();
    let mut first_error = None;
    // Validate both files before installing either. Under the lock, re-read
    // and merge the latest contents so a concurrent setup is safe to retry.
    for (label, name, merge) in files {
        let path = dir.join(name);
        let state = config::read(&path).and_then(|mut data| {
            let needed = merge(&mut data)?;
            let disabled = if name == "hooks.json" {
                // Setup preserves disabled providers. Check active coverage separately.
                fill_hooks(&mut data, true)? > 0
            } else {
                data["mcpServers"]
                    .as_object()
                    .is_some_and(|m| m.values().any(|v| is_server(v) && v["disabled"] == true))
            };
            Ok((needed, disabled))
        });
        match state {
            Ok((needed, disabled)) => {
                if mode == Mode::Install && needed {
                    updates.push((label, path, merge, disabled));
                } else {
                    let status = if disabled {
                        "Disabled in user settings"
                    } else if needed && !path.try_exists()? {
                        "Not configured"
                    } else if needed {
                        "Setup needed"
                    } else {
                        "Configured"
                    };
                    ui::row(label, status, !needed && !disabled);
                }
            }
            Err(error) => {
                ui::row(label, "Error", false);
                first_error.get_or_insert_with(|| {
                    io::Error::other(format!("{}: {error}", path.display()))
                });
            }
        }
    }
    if let Some(error) = first_error {
        return Err(error);
    }
    for (label, path, merge, disabled) in updates {
        fs::create_dir_all(&dir)?;
        let changed = config::update(&path, merge)
            .map_err(|error| io::Error::other(format!("{}: {error}", path.display())))?;
        let status = if disabled {
            "Disabled in user settings"
        } else if changed {
            "Installed"
        } else {
            "Configured"
        };
        ui::row(label, status, !disabled);
    }
    Ok(())
}
