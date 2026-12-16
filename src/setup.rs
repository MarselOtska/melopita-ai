mod antigravity;
mod codex_trust;
mod config;
mod discovery;
mod hooks;
mod live;
pub mod panel;
mod skill;
pub mod wizard;

use crate::ui;
use std::{env, fs, io, process::ExitCode};

/// Read-only discovery for the editor. Do not inspect hooks or start agent clients.
/// `desktop` lists the detected agents whose executable comes from a desktop app.
pub fn detected_agents() -> serde_json::Value {
    let (mut agents, mut desktop) = (Vec::new(), Vec::new());
    for agent in discovery::AGENTS.into_iter().chain([discovery::GEMINI]) {
        let Some(path) = agent.discover() else {
            continue;
        };
        agents.push(agent.id);
        if discovery::in_desktop_app(&path) {
            desktop.push(agent.id);
        }
    }
    serde_json::json!({ "agents": agents, "desktop": desktop })
}

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Install,
    Inspect,
}

pub fn report(agents: &[&str], mode: Mode) -> ExitCode {
    let inspect = mode == Mode::Inspect;
    ui::title(if inspect { "Status" } else { "Agent setup" });
    report_agents(agents, mode)
}

fn report_agents(agents: &[&str], mode: Mode) -> ExitCode {
    let inspect = mode == Mode::Inspect;
    if inspect {
        ui::section("User settings");
        for watch in [crate::watch::Watch::Terminal, crate::watch::Watch::VsCode] {
            if let Err(error) = watch.report() {
                ui::error(&error.to_string());
                return ExitCode::FAILURE;
            }
        }
        ui::section("Current folder");
        match env::current_dir().and_then(|dir| {
            ui::note(&format!("  {}", dir.display()));
            dir.canonicalize()
        }) {
            Ok(dir) => {
                use crate::listener::Editor;
                for (name, editor) in [
                    ("VS Code bridge", Editor::VsCode),
                    ("Antigravity IDE bridge", Editor::Antigravity),
                ] {
                    let connected = dir.ancestors().any(|p| editor.connect(p).is_ok());
                    ui::row(
                        name,
                        if connected {
                            "Connected"
                        } else {
                            "Not connected"
                        },
                        connected,
                    );
                }
            }
            Err(error) => {
                ui::error(&error.to_string());
                return ExitCode::FAILURE;
            }
        }
    }
    let mut success = true;
    for &agent in agents {
        if let Err(error) = agent_report(agent, mode) {
            ui::error(&error.to_string());
            success = false;
        }
    }
    if inspect {
        ui::section(discovery::IDE.name);
        discovery::IDE.report_installation("Application");
    }
    if !inspect && success {
        ui::section("Next steps");
        ui::note("  Open a new agent session to load melopita-ide.");
        if agents.contains(&"codex") {
            ui::note("  Review new Codex hooks in /hooks or Settings > Hooks.");
        }
    }
    if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn settings_dir(variable: &str, fallback: &str) -> io::Result<std::path::PathBuf> {
    env::var_os(variable)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| env::home_dir().map(|dir| dir.join(fallback)))
        .ok_or_else(|| io::Error::other("missing agent configuration directory"))
}

fn gemini_report() -> io::Result<()> {
    ui::section(discovery::GEMINI.name);
    match panel::gemini_health() {
        Ok(health) => {
            let ready = health.active == health.total;
            let label = if ready {
                "Configured"
            } else if !health.exists {
                "Not configured"
            } else {
                match health.action {
                    Some("global") => "Hooks disabled",
                    Some("review") => "Needs review",
                    _ => "Setup needed",
                }
            };
            ui::row(
                "Settings file",
                if health.exists { "Found" } else { "Missing" },
                health.exists,
            );
            ui::row(
                "Global hooks",
                &format!("{label} ({}/{} active)", health.active, health.total),
                ready,
            );
            Ok(())
        }
        Err(error) => {
            // The path is not known if the home directory is missing.
            let path = panel::gemini_path();
            if let Some(exists) = path.as_ref().ok().and_then(|p| p.try_exists().ok()) {
                ui::row(
                    "Settings file",
                    if exists { "Found" } else { "Missing" },
                    exists,
                );
            }
            ui::row("Global hooks", "Error", false);
            let path = path.map(|p| format!("{}: ", p.display()));
            Err(io::Error::new(
                error.kind(),
                format!("{}{error}", path.unwrap_or_default()),
            ))
        }
    }
}

fn agent_report(agent: &str, mode: Mode) -> io::Result<()> {
    if agent == discovery::DESKTOP.id {
        return antigravity::report(mode);
    }
    if agent == discovery::GEMINI.id && mode == Mode::Inspect {
        return gemini_report();
    }
    let (variable, fallback, filename, matcher) = match agent {
        "codex" => ("CODEX_HOME", ".codex", "hooks.json", "^apply_patch$"),
        "claude-code" => (
            "CLAUDE_CONFIG_DIR",
            ".claude",
            "settings.json",
            "^(Edit|Write)$",
        ),
        _ => {
            return Err(io::Error::other(
                "expected codex, claude-code or antigravity",
            ));
        }
    };
    let config = settings_dir(variable, fallback)?;
    ui::section(if agent == "codex" {
        "Codex"
    } else {
        "Claude Code"
    });
    let settings = config.join(filename);
    let skills = config.join("skills");
    let result = if mode == Mode::Inspect {
        hooks::inspect(&settings, agent, matcher)
    } else {
        fs::create_dir_all(&config)?;
        hooks::install(&settings, agent, matcher).map(|changed| {
            (
                if changed {
                    "Installed"
                } else {
                    "Already configured"
                },
                true,
            )
        })
    };
    // Report skill health even if the hook file cannot be inspected.
    let hook_error = match result {
        Ok((label, ready)) => {
            ui::row("Global hooks", label, ready);
            if mode == Mode::Inspect && agent == "codex" && ready {
                codex_trust::report(&settings, matcher);
            }
            None
        }
        Err(e) => {
            ui::row("Global hooks", "Error", false);
            Some(io::Error::new(
                e.kind(),
                format!("{}: {e}", settings.display()),
            ))
        }
    };
    if mode == Mode::Inspect || hook_error.is_none() {
        if agent == "claude-code" {
            use live::State;
            let (label, ready) = if mode == Mode::Inspect {
                match live::inspect(&skills)? {
                    State::Missing => ("Not installed", false),
                    State::Outdated => ("Update available", false),
                    State::Current => ("Installed", true),
                    State::Custom => ("Locally modified", true),
                }
            } else {
                match live::install(&skills)? {
                    State::Missing => ("Installed", true),
                    State::Outdated => ("Updated", true),
                    State::Current => ("Already installed", true),
                    State::Custom => ("Locally modified copy preserved", true),
                }
            };
            ui::row("Live plugin", label, ready);
        }
        let (label, ready) = if mode == Mode::Inspect {
            skill::inspect(&skills)?
        } else {
            skill::install(&skills)?
        };
        ui::row("melopita-ide skill", label, ready);
    }
    if let Some(error) = hook_error {
        return Err(error);
    }
    Ok(())
}
