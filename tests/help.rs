use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    process::{Command, Stdio},
};

// Every public command in the command guide. Private helpers such as
// `_terminal-host` are not listed in the guide and are left out.
const COMMANDS: &[&str] = &[
    "init",
    "status",
    "agents",
    "watch",
    "setup",
    "hooks",
    "read",
    "preview",
    "live",
    "selection",
    "run",
    "map",
    "map diff",
    "listen",
    "hook",
    "antigravity",
];

const GROUPS: &[&str] = &["Getting started", "Workspace", "Editor integrations"];

/// Runs the CLI in an empty home with closed stdin, no colors and no agent or
/// editor on PATH, and returns its standard output after checking that it
/// exited successfully without writing to stderr.
fn melopita(root: &Path, args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_melopita"))
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .env("NO_COLOR", "1")
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("APPDATA", root.join("Roaming"))
        .env("LOCALAPPDATA", root.join("Local"))
        .env("CLAUDE_CONFIG_DIR", root.join("claude"))
        .env("CODEX_HOME", root.join("codex"))
        .env("GEMINI_CLI_HOME", root.join("gemini"))
        .env("PATH", root.join("bin"))
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "melopita {args:?} failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
    assert!(
        stderr.is_empty(),
        "melopita {args:?} wrote to stderr:\n{stderr}"
    );
    stdout
}

fn isolated_root() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("bin")).unwrap();
    root
}

/// Reads the command rows of the top-level guide, the lines between a group
/// heading and the next blank line, and returns each command with its summary.
fn guide_commands(guide: &str) -> BTreeMap<&'static str, String> {
    let mut commands = BTreeMap::new();
    let mut in_group = false;
    for line in guide.lines().map(str::trim) {
        if GROUPS.contains(&line) {
            in_group = true;
        } else if line.is_empty() {
            in_group = false;
        } else if in_group {
            let name = COMMANDS
                .iter()
                .filter(|name| {
                    line.strip_prefix(**name)
                        .is_some_and(|rest| rest.starts_with(char::is_whitespace))
                })
                .max_by_key(|name| name.len())
                .unwrap_or_else(|| panic!("unknown command row, update COMMANDS: {line}"));
            let summary = line[name.len()..].trim().to_string();
            assert!(!summary.is_empty(), "{name} has no summary in the guide");
            assert!(
                commands.insert(*name, summary).is_none(),
                "{name} is listed twice"
            );
        }
    }
    commands
}

#[test]
fn top_level_help_flags_print_the_command_guide() {
    let root = isolated_root();
    for flag in ["-h", "--help"] {
        let out = melopita(root.path(), &[flag]);
        assert!(out.contains("Command guide"), "melopita {flag}:\n{out}");
        assert!(out.contains("melopita <command> --help"), "melopita {flag}:\n{out}");
        let listed: Vec<_> = guide_commands(&out).into_keys().collect();
        let mut expected = COMMANDS.to_vec();
        expected.sort_unstable();
        assert_eq!(listed, expected, "melopita {flag}:\n{out}");
    }
}

#[test]
fn every_public_command_answers_both_help_flags() {
    let root = isolated_root();
    let guide = melopita(root.path(), &["--help"]);
    for (name, summary) in guide_commands(&guide) {
        let usage = format!("melopita {name}");
        for flag in ["-h", "--help"] {
            let mut args: Vec<&str> = name.split(' ').collect();
            args.push(flag);
            let out = melopita(root.path(), &args);
            assert!(out.contains(&summary), "melopita {args:?}:\n{out}");
            assert!(
                out.lines()
                    .map(str::trim)
                    .any(|line| line == usage || line.starts_with(&format!("{usage} "))),
                "melopita {args:?} shows no usage line:\n{out}"
            );
            assert!(
                !out.contains("Command guide"),
                "melopita {args:?} fell back to the top-level guide:\n{out}"
            );
        }
    }
}

#[test]
fn map_diff_help_is_distinct_from_map_help() {
    let root = isolated_root();
    let guide = guide_commands(&melopita(root.path(), &["--help"]));
    let (map_summary, diff_summary) = (&guide["map"], &guide["map diff"]);
    for flag in ["-h", "--help"] {
        let map = melopita(root.path(), &["map", flag]);
        let diff = melopita(root.path(), &["map", "diff", flag]);
        assert!(map.contains(map_summary), "melopita map {flag}:\n{map}");
        assert!(!map.contains(diff_summary), "melopita map {flag}:\n{map}");
        assert!(diff.contains(diff_summary), "melopita map diff {flag}:\n{diff}");
        assert!(!diff.contains(map_summary), "melopita map diff {flag}:\n{diff}");
        assert!(
            diff.contains("melopita map diff OLD.json NEW.json"),
            "melopita map diff {flag}:\n{diff}"
        );
    }
}
