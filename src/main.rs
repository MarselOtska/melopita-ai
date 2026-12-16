mod antigravity;
mod claude;
mod codex_live;
mod compact;
mod hook;
mod listener;
mod live;
mod map;
mod preview;
mod setup;
mod standalone;
mod terminal;
mod ui;
mod watch;

use std::{env, process::ExitCode};

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let args: Vec<_> = args.iter().map(|arg| arg.to_str().unwrap_or("")).collect();
    let (agent, editor) = match args.as_slice() {
        ["--help" | "-h"] | [] => {
            ui::help();
            return ExitCode::SUCCESS;
        }
        [command, "--help" | "-h"] if ui::command_help(command) => {
            return ExitCode::SUCCESS;
        }
        ["map", "diff", "--help" | "-h"] => {
            ui::command_help("map diff");
            return ExitCode::SUCCESS;
        }
        ["init"] => return setup::wizard::run(false),
        ["init", "--all"] => return setup::wizard::run(true),
        ["agents", "--json"] => {
            println!("{}", setup::detected_agents());
            return ExitCode::SUCCESS;
        }
        ["hooks", "--agent", agent, "--json"] => return setup::panel::run(agent, None),
        ["hooks", "--agent", agent, "--json", "--enable", revision] => {
            return setup::panel::run(agent, Some(revision));
        }
        ["status"] => {
            return setup::report(
                &["claude-code", "codex", "gemini", "antigravity"],
                setup::Mode::Inspect,
            );
        }
        [
            "watch",
            target @ ("terminal" | "vscode"),
            state @ ("on" | "off"),
        ] => {
            let watch = match *target {
                "terminal" => watch::Watch::Terminal,
                _ => watch::Watch::VsCode,
            };
            if let Err(error) = watch.set(*state == "on").and_then(|()| watch.report()) {
                ui::error(&format!("melopita watch: {error}"));
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        ["watch", ..] => {
            ui::error("Invalid watch command.");
            ui::usage_error("watch");
            return ExitCode::from(2);
        }
        ["setup", "--agent", agent] => {
            return setup::report(&[agent], setup::Mode::Install);
        }
        ["--version", "--json"] => {
            // Capture the build label at compile time. The editor's environment
            // can be different from the one that built this particular CLI.
            let build = option_env!("MELOPITA_BUILD").unwrap_or(if cfg!(debug_assertions) {
                "test"
            } else {
                "source"
            });
            let version = env!("CARGO_PKG_VERSION");
            let info = serde_json::json!({ "version": version, "build": build });
            println!("{info}");
            return ExitCode::SUCCESS;
        }
        ["--version" | "-V"] => {
            println!("melopita {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        ["live"] | ["live", "--events"] => {
            if watch::Watch::VsCode.enabled().unwrap_or(false) {
                codex_live::run(args.len() == 2);
            }
            return ExitCode::SUCCESS;
        }
        [command @ ("read" | "preview"), file, rest @ ..] => {
            if let Err(error) = preview::run(*command == "read", file, rest) {
                eprintln!("melopita {command}: {error}");
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        #[cfg(windows)]
        ["_terminal-host", shell, agent, program] => {
            return standalone::host(shell, agent, program, "0");
        }
        #[cfg(windows)]
        ["_terminal-host", shell, agent, program, slot] => {
            return standalone::host(shell, agent, program, slot);
        }
        #[cfg(windows)]
        ["_terminal-done", code] => return standalone::done(code),
        #[cfg(windows)]
        ["_terminal-wait"] => return standalone::wait(),
        #[cfg(windows)]
        ["_terminal-idle", pid] => return standalone::idle(pid),
        ["run", rest @ ..] => match terminal::run(rest) {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("melopita run: {error}");
                return ExitCode::FAILURE;
            }
        },
        ["map", rest @ ..] => {
            if let Err(error) = map::run(rest) {
                eprintln!("melopita map: {error}");
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        ["selection"] => {
            if let Err(error) = listener::selection() {
                eprintln!("melopita selection: {error}");
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        ["antigravity"] | ["antigravity", _] => {
            if let Err(error) = antigravity::run(args.get(1).map(std::path::Path::new)) {
                eprintln!("melopita antigravity: {error}");
                return ExitCode::FAILURE;
            }
            return ExitCode::SUCCESS;
        }
        [
            "_desktop-edit",
            ide @ ("vscode" | "antigravity-ide"),
            file,
            group,
            title,
        ] => {
            if let Ok(root) = env::current_dir().and_then(|p| p.canonicalize()) {
                let owner = if listener::Editor::VsCode.connect(&root).is_ok() {
                    "vscode"
                } else {
                    "antigravity-ide"
                };
                if owner == *ide {
                    antigravity::changed(&root, std::path::Path::new(file), group, Some(title));
                    println!("selected");
                }
            }
            return ExitCode::SUCCESS;
        }
        ["listen"] => {
            return match listener::run() {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("melopita listen: {error}");
                    ExitCode::FAILURE
                }
            };
        }
        ["hook", "--agent", "gemini", "--native"] => {
            antigravity::gemini::cli_hook();
            return ExitCode::SUCCESS;
        }
        ["hook", "--agent", "antigravity"] => {
            antigravity::gemini::hook();
            return ExitCode::SUCCESS;
        }
        ["hook", "--agent", agent @ "claude-code", "--live"] => {
            if watch::Watch::VsCode.enabled().unwrap_or(false) {
                live::run(agent);
            }
            return ExitCode::SUCCESS;
        }
        ["hook"] => (None, false),
        ["hook", "--editor"] => (None, true),
        ["hook", "--agent", agent] if hook::valid_agent(agent) => (Some(*agent), false),
        ["hook", "--agent", agent, "--editor"] if hook::valid_agent(agent) => (Some(*agent), true),
        _ => {
            ui::error("Unknown command or invalid arguments. Run melopita --help for usage.");
            return ExitCode::from(2);
        }
    };

    let port = env::var("MELOPITA_PORT").ok().and_then(|s| s.parse().ok());
    if (editor || port.is_some()) && watch::Watch::VsCode.enabled().unwrap_or(false) {
        hook::forward(if editor { None } else { port }, agent);
    }
    ExitCode::SUCCESS
}
