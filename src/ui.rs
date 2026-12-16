use anstream::println;

const CYAN: &str = "\x1b[1;36m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const GREEN: &str = "\x1b[32m";
const AMBER: &str = "\x1b[33m";
const RESET: &str = "\x1b[0m";

struct Command(&'static str, &'static str, &'static str);

const GROUPS: &[(&str, &[Command])] = &[
    (
        "Getting started",
        &[
            Command(
                "init",
                "Discover agents and choose which ones to set up",
                "init [--all]",
            ),
            Command(
                "status",
                "Check agent setup and the current workspace",
                "status",
            ),
            Command(
                "agents",
                "List detected agent applications as JSON",
                "agents --json",
            ),
            Command(
                "watch",
                "Turn terminal or VS Code monitoring on or off for this user",
                "watch terminal|vscode on|off",
            ),
            Command(
                "setup",
                "Set up one agent",
                "setup --agent codex|claude-code|antigravity",
            ),
            Command(
                "hooks",
                "Check or enable Melopita file hooks for one application",
                "hooks --agent claude-code|gemini|antigravity --json [--enable REVISION]",
            ),
        ],
    ),
    (
        "Workspace",
        &[
            Command(
                "read",
                "Print file lines and highlight them in the editor",
                "read FILE [FIRST LAST]",
            ),
            Command(
                "preview",
                "Show the original lines before an edit",
                "preview FILE [FIRST LAST]",
            ),
            Command(
                "live",
                "Preview a Codex patch from stdin or follow app-server events",
                "live [--events]",
            ),
            Command(
                "selection",
                "Print the current VS Code selection as JSON",
                "selection",
            ),
            Command(
                "run",
                "Run a command in the agent terminal",
                "run [--agent codex|claude-code] [--standalone]\n           [--shell pwsh|powershell|cmd] [--raw] \"COMMAND\"",
            ),
            Command(
                "map",
                "Show modules, data, pages and routes",
                "map [ROOT] [--format json|mermaid]\n           [--view all|architecture|data|pages] [--out FILE]",
            ),
            Command(
                "map diff",
                "Compare two project snapshots",
                "map diff OLD.json NEW.json [--format text|json]",
            ),
        ],
    ),
    (
        "Editor integrations",
        &[
            Command("listen", "Start the listener for this folder", "listen"),
            Command(
                "hook",
                "Forward an agent event from standard input",
                "hook [--agent NAME] [--editor]",
            ),
            Command(
                "antigravity",
                "Start the Antigravity workspace server",
                "antigravity [WORKSPACE]",
            ),
        ],
    ),
];

pub fn title(page: &str) {
    println!(
        "\n  {CYAN}MELOPITA{RESET}  {DIM}v{}{RESET}   {BOLD}{page}{RESET}",
        env!("CARGO_PKG_VERSION")
    );
}

pub fn section(label: &str) {
    println!("\n  {BOLD}{label}{RESET}");
}

pub fn row(label: &str, value: &str, ready: bool) {
    let color = if ready { GREEN } else { AMBER };
    println!("    {label:<15} {color}{value}{RESET}");
}

pub fn note(text: &str) {
    println!("  {text}");
}

pub fn error(message: &str) {
    anstream::eprintln!("  \x1b[1;31mError{RESET}  {message}");
}

pub fn help() {
    title("Command guide");
    note("Follow coding agents in your editor.");
    for (group, commands) in GROUPS {
        section(group);
        for Command(name, summary, _) in *commands {
            println!("    {CYAN}{name:<13}{RESET} {summary}");
        }
    }
    println!("\n  {DIM}Usage{RESET}  melopita <command> [options]");
    println!("  {DIM}Help {RESET}  melopita <command> --help");
    println!("  {DIM}Flags{RESET}  -h, --help    -V, --version");
}

fn find_command(name: &str) -> Option<&'static Command> {
    GROUPS
        .iter()
        .flat_map(|(_, commands)| *commands)
        .find(|cmd| cmd.0 == name)
}

/// Prints the expected syntax for a known command on stderr.
pub fn usage_error(name: &str) {
    if let Some(Command(_, _, usage)) = find_command(name) {
        anstream::eprintln!("  {DIM}Usage{RESET}  melopita {usage}");
    }
}

pub fn command_help(name: &str) -> bool {
    let Some(Command(_, summary, usage)) = find_command(name) else {
        return false;
    };
    title(name);
    note(summary);
    section("Usage");
    println!("    {CYAN}melopita{RESET} {usage}");
    match name {
        "init" => note(
            "Use the arrow keys and Space to select agents. --all sets up every detected agent without a prompt.",
        ),
        "read" | "preview" => note("Line numbers start at 1. Both ends of the range are included."),
        "hook" => {
            note("Use --editor for this workspace, or set MELOPITA_PORT for a local listener.");
            note("Use melopita hook --agent antigravity for Gemini events in Last AI Changes.");
        }
        "run" => note("--raw streams the original output. Quote the command as one argument."),
        "map" => {
            note("ROOT defaults to the current folder. Use melopita map diff to compare snapshots.")
        }
        _ => {}
    }
    true
}
