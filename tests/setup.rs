use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn melopita(root: &Path, args: &[&str]) -> Output {
    melopita_with_gemini_home(root, root, args)
}

fn melopita_with_gemini_home(root: &Path, gemini_home: &Path, args: &[&str]) -> Output {
    let bin = root.join("test-bin");
    fs::create_dir_all(&bin).unwrap();
    for name in ["claude", "codex"] {
        let exe = bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        if !exe.exists() {
            fs::copy(env!("CARGO_BIN_EXE_melopita"), exe).unwrap();
        }
    }
    Command::new(env!("CARGO_BIN_EXE_melopita"))
        .args(args)
        .current_dir(root)
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("APPDATA", root.join("Roaming"))
        .env("LOCALAPPDATA", root.join("Local"))
        .env("ProgramFiles", root.join("Programs"))
        .env("ProgramFiles(x86)", root.join("Programs-x86"))
        .env("CLAUDE_CONFIG_DIR", root.join("claude"))
        .env("GEMINI_CLI_HOME", gemini_home)
        .env("CODEX_HOME", root.join("codex"))
        .env("PATH", &bin)
        .output()
        .unwrap()
}

fn hook_status(root: &Path, agent: &str) -> Value {
    let output = melopita(root, &["hooks", "--agent", agent, "--json"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn enable(root: &Path, agent: &str, status: &Value) -> Output {
    melopita(
        root,
        &[
            "hooks",
            "--agent",
            agent,
            "--json",
            "--enable",
            status["revision"].as_str().unwrap(),
        ],
    )
}

fn apply(root: &Path, agent: &str, status: &Value) -> Value {
    let result = enable(root, agent, status);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let updated: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(updated, hook_status(root, agent));
    updated
}

#[test]
fn panel_claude_counts_missing_events_and_requires_fresh_consent_for_global_changes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join("claude/settings.json");
    let agent = "claude-code";
    let empty = hook_status(root, agent);
    assert_eq!(empty["active"], 0);
    assert!(!file.parent().unwrap().exists());
    fs::create_dir(root.join("claude")).unwrap();
    let custom = json!({"hooks":[{"type":"command","command":"other"}]});
    let original = json!({"disableAllHooks":true,"hooks":{"SessionStart":[custom]},"theme":"dark"});
    fs::write(&file, original.to_string()).unwrap();
    assert!(!enable(root, agent, &empty).status.success());
    assert_eq!(fs::read_to_string(&file).unwrap(), original.to_string());
    let disabled = hook_status(root, agent);
    assert_eq!(disabled["action"], "global");
    let setup = apply(root, agent, &disabled);
    assert_eq!(setup["action"], "setup");
    let ready = apply(root, agent, &setup);
    assert_eq!(ready["active"], 7);
    assert!(ready["action"].is_null());
    assert!(!root.join("claude/skills/melopita-ide").exists());
    let plugin = root.join("claude/skills/ide-live-use");
    assert!(plugin.join("hooks/register.ts").is_file());
    let mut config: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(config["theme"], "dark");
    assert_eq!(config["hooks"]["SessionStart"][0], custom);
    assert_eq!(config["disableAllHooks"], false);
    // Installations from before turn-end support only lack Stop.
    config["hooks"].as_object_mut().unwrap().remove("Stop");
    fs::write(&file, config.to_string()).unwrap();
    let partial = hook_status(root, agent);
    assert_eq!(
        (&partial["active"], &partial["total"]),
        (&json!(6), &json!(7))
    );
    assert_eq!(partial["action"], "setup");
    assert_eq!(apply(root, agent, &partial)["active"], 7);
    assert!(!enable(root, agent, &partial).status.success());
    fs::remove_dir_all(&plugin).unwrap();
    let missing = hook_status(root, agent);
    assert_eq!(missing["action"], "setup");
    assert!(!plugin.exists(), "inspection must not install anything");
    assert_eq!(apply(root, agent, &missing)["active"], 7);
}

#[test]
fn panel_gemini_restores_only_owned_hooks_and_keeps_user_preferences() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join(".gemini/settings.json");
    let empty = hook_status(root, "gemini");
    assert!(!file.exists());
    let ready = apply(root, "gemini", &empty);
    assert_eq!(ready["active"], 3);
    let mut settings: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(settings["hooks"]["AfterAgent"][0].get("matcher"), None);
    let before = settings["hooks"]["BeforeTool"][0]["hooks"][0].clone();
    assert_eq!(before["timeout"], 3000);
    assert!(
        before["command"]
            .as_str()
            .unwrap()
            .ends_with(" hook --agent gemini --native")
    );
    settings["hooksConfig"] =
        json!({"enabled":false, "disabled":["other",before["name"]],"notifications":false});
    fs::write(&file, settings.to_string()).unwrap();
    let off = hook_status(root, "gemini");
    assert_eq!(off["action"], "global");
    assert_eq!(off["total"], 3);
    let partial = apply(root, "gemini", &off);
    assert_eq!(partial["active"], 2);
    assert_eq!(partial["action"], "enable");
    assert_eq!(apply(root, "gemini", &partial)["active"], 3);
    let result: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(result["hooks"], settings["hooks"]);
    assert_eq!(
        result["hooksConfig"],
        json!({"enabled":true,"disabled":["other"],"notifications":false})
    );
    settings["hooksConfig"]["enabled"] = json!(true);
    settings["hooks"]["SessionStart"] =
        json!([{"hooks":[{"name":before["name"],"type":"command","command":"other"}]}]);
    fs::write(&file, settings.to_string()).unwrap();
    let clash = hook_status(root, "gemini");
    assert_eq!(clash["action"], "review");
    assert!(!enable(root, "gemini", &clash).status.success());
    assert_eq!(fs::read_to_string(file).unwrap(), settings.to_string());
}

#[test]
fn panel_antigravity_only_enables_dedicated_melopita_hooks_and_never_touches_mcp() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let agent = "antigravity";
    let file = root.join(".gemini/config/hooks.json");
    let initial = hook_status(root, agent);
    assert!(!file.exists());
    assert_eq!(apply(root, agent, &initial)["active"], 3);
    let mut config: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    // Stop takes handlers without a matcher group. Earlier versions lack it.
    let stop = config["melopita-ai"].as_object_mut().unwrap().remove("Stop");
    assert_eq!(stop.as_ref().unwrap()[0]["type"], "command");
    fs::write(&file, config.to_string()).unwrap();
    let partial = hook_status(root, agent);
    assert_eq!(
        (&partial["active"], &partial["total"], &partial["action"]),
        (&json!(2), &json!(3), &json!("setup"))
    );
    assert_eq!(apply(root, agent, &partial)["active"], 3);
    config["melopita-ai"]["Stop"] = stop.unwrap();
    config["melopita-ai"]["enabled"] = json!(false);
    config["other"] = json!({"enabled":false});
    fs::write(&file, config.to_string()).unwrap();
    let off = hook_status(root, agent);
    assert_eq!(off["active"], 0);
    assert_eq!(off["action"], "enable");
    let report = melopita(root, &["status"]);
    assert!(
        String::from_utf8_lossy(&report.stdout)
            .lines()
            .any(|line| line.contains("File hooks") && line.contains("Disabled in user settings"))
    );
    assert_eq!(apply(root, agent, &off)["active"], 3);
    let updated: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(updated["other"], config["other"]);
    assert!(!file.with_file_name("mcp_config.json").exists());
    for handlers in ["/melopita-ai/PostToolUse/0/hooks", "/melopita-ai/Stop"] {
        let mut config = config.clone();
        config
            .pointer_mut(handlers)
            .and_then(Value::as_array_mut)
            .unwrap()
            .push(json!({"type":"command","command":"external"}));
        fs::write(&file, config.to_string()).unwrap();
        let shared = hook_status(root, agent);
        assert_eq!(shared["action"], "review");
        assert!(!enable(root, agent, &shared).status.success());
        assert_eq!(fs::read_to_string(&file).unwrap(), config.to_string());
    }
}

#[test]
fn panel_invalid_configuration_fails_closed() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for (agent, file, invalid) in [
        ("claude-code", "claude/settings.json", "{bad"),
        (
            "gemini",
            ".gemini/settings.json",
            r#"{"hooksConfig":{"disabled":true}}"#,
        ),
        (
            "antigravity",
            ".gemini/config/hooks.json",
            r#"{"melopita-ai":{"PostToolUse":"wrong"}}"#,
        ),
    ] {
        let file = root.join(file);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, invalid).unwrap();
        assert!(
            !melopita(root, &["hooks", "--agent", agent, "--json"])
                .status
                .success()
        );
        assert!(
            !enable(root, agent, &json!({"revision":"bad"}))
                .status
                .success()
        );
        assert_eq!(fs::read_to_string(file).unwrap(), invalid);
    }
}

#[test]
fn agent_discovery_reports_executables_without_installing_hooks() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let bin = root.join("test-bin");
    fs::create_dir(&bin).unwrap();
    // System-wide desktop apps remain visible even with an isolated home.
    let before = melopita(root, &["agents", "--json"]);
    assert!(before.status.success());
    let baseline: Value = serde_json::from_slice(&before.stdout).unwrap();
    for name in ["gemini", "antigravity"] {
        let exe = bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        fs::copy(env!("CARGO_BIN_EXE_melopita"), exe).unwrap();
    }

    let result = melopita(root, &["agents", "--json"]);
    assert!(result.status.success());
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(
        report,
        json!({"agents": ["claude-code", "codex", "antigravity", "gemini"], "desktop": baseline["desktop"]})
    );
    assert!(!root.join("claude").exists());
    assert!(!root.join("codex").exists());
    assert!(!root.join(".gemini").exists());
}

#[cfg(target_os = "macos")]
#[test]
fn claude_code_is_found_inside_claude_desktop() {
    for layout in ["2.1.345/e2e7c90ab5e3", "2.1.345"] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let scan = || -> Value {
            let output = Command::new(env!("CARGO_BIN_EXE_melopita"))
                .args(["agents", "--json"])
                .env("HOME", root)
                .env("PATH", "")
                .output()
                .unwrap();
            assert!(output.status.success());
            serde_json::from_slice(&output.stdout).unwrap()
        };
        let has = |report: &Value, key: &str| {
            let ids = report[key].as_array().unwrap();
            ids.contains(&json!("claude-code"))
        };
        if has(&scan(), "agents") {
            eprintln!("skipped: this Mac has a claude command in a system directory");
            return;
        }

        // An app folder without the executable is not an installation.
        let app = root
            .join("Library/Application Support/Claude/claude-code")
            .join(layout)
            .join("claude.app/Contents/MacOS");
        fs::create_dir_all(&app).unwrap();
        assert!(!has(&scan(), "agents"), "{layout}");

        fs::copy(env!("CARGO_BIN_EXE_melopita"), app.join("claude")).unwrap();
        let report = scan();
        assert!(has(&report, "agents"), "{layout}");
        assert!(has(&report, "desktop"), "{layout}");
        assert!(!root.join(".claude").exists());
    }
}

#[test]
fn init_merges_both_user_configs_and_is_repeatable() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let claude = root.join("claude/settings.json");
    let codex = root.join("codex/hooks.json");
    fs::create_dir(root.join("claude")).unwrap();
    let custom = json!({"matcher":"Write", "hooks":[{"type":"command","command":"custom"}]});
    let original = json!({"permissions":{"allow":["Read"]},"hooks":{"PostToolUse":[custom]}});
    fs::write(&claude, original.to_string()).unwrap();

    let result = melopita(root, &["init", "--all"]);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let configs = [fs::read(&claude).unwrap(), fs::read(&codex).unwrap()];
    for (bytes, agent, matcher) in [
        (&configs[0], "claude-code", "^(Edit|Write)$"),
        (&configs[1], "codex", "^apply_patch$"),
    ] {
        let config: Value = serde_json::from_slice(bytes).unwrap();
        let hooks = &config["hooks"];
        // Codex turns are read from its app server, without a sixth hook to approve.
        let claude = agent == "claude-code";
        assert_eq!(hooks.as_object().unwrap().len(), if claude { 6 } else { 5 });
        assert_eq!(hooks.get("Stop").is_some(), claude);
        for (event, groups) in hooks.as_object().unwrap() {
            let group = groups.as_array().unwrap().last().unwrap();
            let command = group["hooks"][0]["command"].as_str().unwrap();
            assert!(command.ends_with(&format!(" hook --agent {agent} --editor")));
            assert_eq!(
                group.get("matcher").and_then(Value::as_str),
                (event == "PostToolUse").then_some(matcher)
            );
        }
        if agent == "claude-code" {
            assert_eq!(config["permissions"], original["permissions"]);
            assert_eq!(hooks["PostToolUse"][0], custom);
        }
    }
    assert!(melopita(root, &["init", "--all"]).status.success());
    assert_eq!(fs::read(claude).unwrap(), configs[0]);
    assert_eq!(fs::read(codex).unwrap(), configs[1]);
}

#[test]
fn claude_setup_installs_the_live_plugin_and_updates_only_its_own_copy() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let plugin = root.join("claude/skills/ide-live-use");
    let cli = plugin.join("hooks/cli.ts");
    let setup = || {
        let output = melopita(root, &["setup", "--agent", "claude-code"]);
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    setup();
    for file in [".claude-plugin/plugin.json", "hooks/hooks.json"] {
        let text = fs::read_to_string(plugin.join(file)).unwrap();
        let json = serde_json::from_str::<Value>(&text).unwrap();
        if file == ".claude-plugin/plugin.json" {
            assert_eq!(json["name"], "ide-live-use");
        }
    }
    // The plugin starts the CLI directly, without looking it up on PATH.
    let installed = fs::read_to_string(&cli).unwrap();
    let path = installed
        .strip_prefix("export const cli = ")
        .and_then(|text| serde_json::from_str::<String>(text.trim()).ok())
        .unwrap();
    assert!(Path::new(&path).is_absolute() && Path::new(&path).is_file());
    assert_eq!(fs::read_dir(root.join("claude/skills")).unwrap().count(), 3);

    // A copy with the user's changes is left alone.
    let register = plugin.join("hooks/register.ts");
    let current = fs::read_to_string(&register).unwrap();
    fs::write(&register, "// my changes").unwrap();
    assert!(setup().contains("Locally modified copy preserved"));
    assert_eq!(fs::read_to_string(&register).unwrap(), "// my changes");
    assert_eq!(hook_status(root, "claude-code")["active"], 7);
    fs::remove_dir_all(&plugin).unwrap();
    setup();
    assert_eq!(fs::read_to_string(&register).unwrap(), current);
}

#[test]
fn scoped_setup_preserves_invalid_settings_and_reports_failure() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let claude = root.join("claude/settings.json");
    fs::create_dir(root.join("claude")).unwrap();
    for original in ["{unfinished", r#"{"hooks":{"PostToolUse":{}}}"#] {
        fs::write(&claude, original).unwrap();
        let result = melopita(root, &["setup", "--agent", "claude-code"]);
        assert!(!result.status.success());
        assert!(String::from_utf8_lossy(&result.stderr).contains("settings.json"));
        assert_eq!(fs::read_to_string(&claude).unwrap(), original);
        assert!(!root.join("codex").exists());
    }
    fs::write(&claude, "{}").unwrap();
    assert!(
        melopita(root, &["setup", "--agent", "claude-code"])
            .status
            .success()
    );
    assert!(!root.join("codex").exists());
}

#[test]
fn status_is_read_only_and_reflects_hook_coverage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let before = melopita(root, &["status"]);
    assert!(before.status.success());
    assert!(String::from_utf8_lossy(&before.stdout).contains("Not installed"));
    assert!(!root.join("claude").exists() && !root.join("codex").exists());
    assert!(melopita(root, &["init", "--all"]).status.success());
    let path = root.join("codex/hooks.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    config["hooks"]
        .as_object_mut()
        .unwrap()
        .remove("SubagentStop");
    fs::write(&path, config.to_string()).unwrap();
    let after = melopita(root, &["status"]);
    let text = String::from_utf8(after.stdout).unwrap();
    assert!(after.status.success() && text.contains("Setup needed") && text.contains("Configured"));
    assert_eq!(fs::read_to_string(path).unwrap(), config.to_string());
    // The test executable stands in for Codex and cannot answer hooks/list.
    assert!(melopita(root, &["setup", "--agent", "codex"]).status.success());
    let status = melopita(root, &["status"]);
    assert!(status.status.success());
    let text = String::from_utf8(status.stdout).unwrap();
    assert!(text.contains("Hook trust") && text.contains("Unable to verify"));
    assert!(text.contains("/hooks"));
}

#[test]
fn setup_migrates_packaged_skills_and_preserves_user_edits() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let skill = include_str!("../skills/melopita-ide/SKILL.md");
    for (agent, old) in [
        (
            "claude",
            skill.replacen("name: melopita-ide", "name: melopita-workspace", 1),
        ),
        ("codex", "custom instructions".to_string()),
    ] {
        let legacy = root.join(agent).join("skills/melopita-workspace");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("SKILL.md"), old).unwrap();
    }
    let installed = melopita(root, &["init", "--all"]);
    assert!(installed.status.success());
    assert!(!String::from_utf8_lossy(&installed.stdout).contains("Migrated from"));
    assert!(!root.join("claude/skills/melopita-workspace").exists());
    assert_eq!(
        fs::read_to_string(root.join("codex/skills/melopita-workspace/SKILL.md")).unwrap(),
        "custom instructions"
    );
    let dest = root.join("claude/skills/melopita-ide/SKILL.md");
    assert_eq!(fs::read_to_string(&dest).unwrap(), skill);
    assert!(melopita(root, &["init", "--all"]).status.success());
    fs::write(&dest, "my instructions").unwrap();
    assert!(
        !melopita(root, &["setup", "--agent", "claude-code"])
            .status
            .success()
    );
    assert_eq!(fs::read_to_string(dest).unwrap(), "my instructions");
}

#[test]
fn init_migrates_melopita_ai_only_when_the_whole_directory_is_packaged() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let current = include_str!("../skills/melopita-ide/SKILL.md");
    let previous = include_str!("fixtures/melopita-ai-v0.1.18.md");
    let codex = root.join("codex/skills/melopita-ai");
    let claude = root.join("claude/skills/melopita-ai");
    fs::create_dir_all(&codex).unwrap();
    fs::create_dir_all(&claude).unwrap();
    let windows = previous.replace("\r\n", "\n").replace('\n', "\r\n");
    fs::write(codex.join("SKILL.md"), &windows).unwrap();
    fs::write(claude.join("SKILL.md"), "custom").unwrap();

    let before = melopita(root, &["status"]);
    assert!(before.status.success());
    assert_eq!(
        String::from_utf8_lossy(&before.stdout)
            .matches("Legacy name")
            .count(),
        2
    );
    assert_eq!(fs::read_to_string(codex.join("SKILL.md")).unwrap(), windows);
    assert!(!root.join("codex/skills/melopita-ide").exists());

    let result = melopita(root, &["init", "--all"]);
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains("custom melopita-ai preserved"));
    assert!(!codex.exists());
    assert_eq!(
        fs::read_to_string(claude.join("SKILL.md")).unwrap(),
        "custom"
    );
    for agent in ["claude", "codex"] {
        let path = root.join(agent).join("skills/melopita-ide/SKILL.md");
        assert_eq!(fs::read_to_string(path).unwrap(), current);
    }

    fs::write(claude.join("SKILL.md"), previous).unwrap();
    fs::write(claude.join("notes.txt"), "keep").unwrap();
    assert!(melopita(root, &["init", "--all"]).status.success());
    assert!(claude.join("SKILL.md").exists());
    assert_eq!(
        fs::read_to_string(claude.join("notes.txt")).unwrap(),
        "keep"
    );
    fs::remove_file(claude.join("notes.txt")).unwrap();
    assert!(melopita(root, &["init", "--all"]).status.success());
    assert!(!claude.exists());
}

#[test]
fn init_upgrades_only_recognized_releases_and_status_is_read_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let current = include_str!("../skills/melopita-ide/SKILL.md");
    let previous = include_str!("fixtures/melopita-ai-v0.1.18.md").replace("\r\n", "\n");
    let codex = root.join("codex/skills/melopita-ide/SKILL.md");
    let claude = root.join("claude/skills/melopita-ide/SKILL.md");
    let custom = format!("{previous}\nCustom instructions\n");
    for path in [&codex, &claude] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
    }
    let windows = previous.replace('\n', "\r\n");
    fs::write(&codex, &windows).unwrap();
    fs::write(&claude, &custom).unwrap();
    let extra = codex.with_file_name("notes.txt");
    fs::write(&extra, "keep").unwrap();

    let before = melopita(root, &["status"]);
    assert!(before.status.success());
    let text = String::from_utf8_lossy(&before.stdout);
    assert_eq!(text.matches("Update available").count(), 1, "{text}");
    assert_eq!(text.matches("Locally modified").count(), 1, "{text}");
    assert_eq!(fs::read_to_string(&codex).unwrap(), windows);

    let mixed = melopita(root, &["init", "--all"]);
    assert!(!mixed.status.success());
    assert_eq!(fs::read_to_string(&claude).unwrap(), custom);
    assert_eq!(fs::read_to_string(&codex).unwrap(), current);
    assert_eq!(fs::read_to_string(&extra).unwrap(), "keep");

    fs::write(&claude, previous).unwrap();
    let upgraded = melopita(root, &["init", "--all"]);
    assert!(upgraded.status.success());
    assert_eq!(
        String::from_utf8_lossy(&upgraded.stdout)
            .matches("Updated")
            .count(),
        1
    );
    assert_eq!(fs::read_to_string(&claude).unwrap(), current);
    let repeated = melopita(root, &["init", "--all"]);
    assert!(repeated.status.success());
    assert_eq!(
        String::from_utf8_lossy(&repeated.stdout)
            .matches("Already installed")
            .count(),
        3
    );
    let after = melopita(root, &["status"]);
    assert!(after.status.success());
    assert_eq!(
        String::from_utf8_lossy(&after.stdout)
            .lines()
            .filter(|line| line.contains("melopita-ide skill") && line.contains("Installed"))
            .count(),
        2
    );
}

#[test]
fn init_requires_selection_when_input_is_redirected() {
    let temp = tempfile::tempdir().unwrap();
    let result = melopita(temp.path(), &["init"]);
    assert!(!result.status.success());
    assert!(!temp.path().join("codex").exists());
    assert!(!temp.path().join("claude").exists());
}

fn fake_app(root: &Path, name: &str) {
    let bin = root.join("test-bin");
    fs::create_dir_all(&bin).unwrap();
    fs::copy(
        env!("CARGO_BIN_EXE_melopita"),
        bin.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)),
    )
    .unwrap();
}

#[test]
fn desktop_setup_accepts_manual_configuration_and_fills_only_missing_events() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fake_app(root, "antigravity");
    let config = root.join(".gemini/config");
    let mcp = config.join("mcp_config.json");
    let hooks = config.join("hooks.json");
    fs::create_dir_all(&config).unwrap();
    let server = json!({"command":env!("CARGO_BIN_EXE_melopita"),"args":["antigravity",root],"env":{"CUSTOM":"1"}});
    let original =
        json!({"mcpServers":{"melopita-ai":server,"custom":{"command":"custom"}}}).to_string();
    fs::write(&mcp, &original).unwrap();
    let existing = json!({"matcher":"^write_file$","hooks":[{"type":"command","command":"melopita hook --agent antigravity"}]});
    let other = json!({"matcher":".*","hooks":[{"type":"command","command":"custom"}]});
    fs::write(
        &hooks,
        json!({"custom":{"PreToolUse":[existing,other]}}).to_string(),
    )
    .unwrap();

    let setup = melopita(root, &["init", "--all"]);
    assert!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    assert!(
        String::from_utf8_lossy(&setup.stdout)
            .lines()
            .any(|line| line.trim() == "Antigravity Desktop")
    );
    let bytes = fs::read(&hooks).unwrap();
    let result: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(result["custom"]["PreToolUse"], json!([existing, other]));
    assert_eq!(
        result["melopita-ai"]["PreToolUse"][0]["matcher"],
        "^(edit_file)$"
    );
    assert_eq!(
        result["melopita-ai"]["PostToolUse"][0]["matcher"],
        "^(read_file|write_file|edit_file)$"
    );
    assert!(melopita(root, &["init", "--all"]).status.success());
    let status = melopita(root, &["status"]);
    assert!(status.status.success());
    let stdout = String::from_utf8_lossy(&status.stdout);
    for heading in ["Current folder", "Antigravity Desktop", "Antigravity IDE"] {
        assert_eq!(
            stdout.lines().filter(|line| line.trim() == heading).count(),
            1
        );
    }
    for label in ["MCP server", "File hooks"] {
        assert!(
            stdout
                .lines()
                .any(|line| line.contains(label) && line.contains("Configured")),
            "{stdout}"
        );
    }
    assert_eq!(fs::read(&hooks).unwrap(), bytes);
    assert_eq!(fs::read_to_string(&mcp).unwrap(), original);
}

#[test]
fn desktop_setup_creates_new_files_and_preserves_a_legacy_server() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fake_app(root, "antigravity");
    let config = root.join(".gemini/config");
    assert!(melopita(root, &["status"]).status.success());
    assert!(!config.exists());
    assert!(melopita(root, &["init", "--all"]).status.success());
    let mcp = config.join("mcp_config.json");
    let hooks = config.join("hooks.json");
    let mut json: Value = serde_json::from_slice(&fs::read(&mcp).unwrap()).unwrap();
    let mut server = json["mcpServers"]
        .as_object_mut()
        .unwrap()
        .remove("melopita-ai")
        .unwrap();
    assert_eq!(server["args"], json!(["antigravity"]));
    assert!(Path::new(server["command"].as_str().unwrap()).is_absolute());
    server["disabled"] = json!(true);
    json["mcpServers"]["last-ai-changes"] = server.clone();
    fs::write(&mcp, json.to_string()).unwrap();
    let manual = include_bytes!("../docs/antigravity-hooks.json");
    fs::write(&hooks, manual).unwrap();
    assert!(melopita(root, &["init", "--all"]).status.success());
    let result: Value = serde_json::from_slice(&fs::read(&mcp).unwrap()).unwrap();
    assert_eq!(result["mcpServers"], json!({"melopita-ai":server}));
    assert_eq!(fs::read(&hooks).unwrap(), manual);
    assert!(
        String::from_utf8_lossy(&melopita(root, &["status"]).stdout)
            .contains("Disabled in user settings")
    );
}

#[test]
fn invalid_desktop_configuration_is_reported_before_writing_other_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let config = root.join(".gemini/config");
    fs::create_dir_all(&config).unwrap();
    let hooks = config.join("hooks.json");
    fs::write(&hooks, "{broken").unwrap();
    assert!(
        !melopita(root, &["setup", "--agent", "antigravity"])
            .status
            .success()
    );
    assert_eq!(fs::read_to_string(&hooks).unwrap(), "{broken");
    assert!(!config.join("mcp_config.json").exists());
}

#[cfg(windows)]
#[test]
fn ide_alone_is_detected_without_installing_desktop_hooks() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fake_app(root, "antigravity-ide");
    let result = melopita(root, &["init", "--all"]);
    let text = String::from_utf8_lossy(&result.stdout);
    assert!(result.status.success());
    assert!(
        text.lines()
            .any(|l| l.contains("Antigravity IDE") && l.contains("Found"))
    );
    assert!(
        text.lines()
            .any(|l| l.contains("Antigravity Desktop") && l.contains("Not found"))
    );
    assert!(!root.join(".gemini").exists());
}

fn gemini_section(text: &str) -> &str {
    let start = text.find("Gemini CLI").expect("Gemini CLI section");
    let rest = &text[start..];
    let end = rest
        .match_indices("\n\n")
        .nth(1)
        .map_or(rest.len(), |(i, _)| i);
    &rest[..end]
}

#[test]
fn status_reports_missing_gemini_settings_without_creating_them() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success());
    let section = gemini_section(&text);
    assert!(section.contains("Missing") && section.contains("Not configured"));
    assert!(section.contains("0/3 active"));
    assert!(text.contains("Antigravity Desktop"));
    assert!(!root.join(".gemini").exists());
}

#[test]
fn status_counts_gemini_hooks_like_the_json_command_and_stays_read_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join(".gemini/settings.json");
    let empty = hook_status(root, "gemini");
    apply(root, "gemini", &empty);
    let bytes = fs::read(&file).unwrap();
    let json = hook_status(root, "gemini");
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success());
    let section = gemini_section(&text);
    let expected = format!("{}/{} active", json["active"], json["total"]);
    assert!(section.contains(&expected) && section.contains("Configured"));
    assert_eq!(fs::read(&file).unwrap(), bytes);

    // Partial coverage through a disabled hook name.
    let mut settings: Value = serde_json::from_slice(&bytes).unwrap();
    let name = settings["hooks"]["BeforeTool"][0]["hooks"][0]["name"].clone();
    settings["hooksConfig"] = json!({"disabled": [name]});
    fs::write(&file, settings.to_string()).unwrap();
    let json = hook_status(root, "gemini");
    assert_eq!(json["active"], 2);
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(gemini_section(&text).contains("2/3 active"));
    assert_eq!(fs::read_to_string(&file).unwrap(), settings.to_string());
}

#[test]
fn status_reports_disabled_gemini_hooks_without_enabling_them() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join(".gemini/settings.json");
    apply(root, "gemini", &hook_status(root, "gemini"));
    let mut settings: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    settings["hooksConfig"] = json!({"enabled": false});
    fs::write(&file, settings.to_string()).unwrap();
    let json = hook_status(root, "gemini");
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success());
    let section = gemini_section(&text);
    assert!(section.contains("Hooks disabled"));
    assert!(section.contains(&format!("{}/{} active", json["active"], json["total"])));
    assert_eq!(fs::read_to_string(&file).unwrap(), settings.to_string());
}

#[test]
fn status_reports_malformed_gemini_settings_and_keeps_other_sections() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join(".gemini/settings.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "{ not json").unwrap();
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(!output.status.success());
    assert!(gemini_section(&text).contains("Error"));
    assert!(errors.contains("settings.json"));
    let section = gemini_section(&text);
    let found = section.find("Settings file").expect("settings row");
    assert!(section[found..].lines().next().unwrap().contains("Found"));
    assert!(found < section.find("Global hooks").unwrap());
    assert!(text.contains("Claude Code") && text.contains("Codex"));
    assert!(text.contains("Antigravity Desktop"));
    assert_eq!(fs::read_to_string(&file).unwrap(), "{ not json");
    assert!(!root.join(".gemini/.melopita-setup.lock").exists());
}

#[test]
fn status_reads_gemini_settings_from_gemini_cli_home() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let home = root.join("home");
    let gemini = root.join("gemini-home");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&gemini).unwrap();
    let json = melopita_with_gemini_home(&home, &gemini, &["hooks", "--agent", "gemini", "--json"]);
    let json: Value = serde_json::from_slice(&json.stdout).unwrap();
    let enabled = melopita_with_gemini_home(
        &home,
        &gemini,
        &[
            "hooks",
            "--agent",
            "gemini",
            "--json",
            "--enable",
            json["revision"].as_str().unwrap(),
        ],
    );
    assert!(enabled.status.success());
    assert!(gemini.join(".gemini/settings.json").exists());
    let output = melopita_with_gemini_home(&home, &gemini, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success());
    let section = gemini_section(&text);
    assert!(section.contains("Found") && section.contains("Configured"));
    assert!(section.contains("3/3 active"));
    assert!(!home.join(".gemini").exists());
}

#[test]
fn status_reports_gemini_hooks_that_need_review_or_setup() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = root.join(".gemini/settings.json");
    apply(root, "gemini", &hook_status(root, "gemini"));
    let ready = fs::read_to_string(&file).unwrap();

    // Same name as an Melopita hook with a different command.
    let mut settings: Value = serde_json::from_str(&ready).unwrap();
    settings["hooks"]["BeforeTool"][0]["hooks"][0]["command"] = json!("other");
    fs::write(&file, settings.to_string()).unwrap();
    assert_eq!(hook_status(root, "gemini")["action"], "review");
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success());
    assert!(gemini_section(&text).contains("Needs review"));
    assert_eq!(fs::read_to_string(&file).unwrap(), settings.to_string());

    // Partial coverage without disabled hooks.
    let mut settings: Value = serde_json::from_str(&ready).unwrap();
    settings["hooks"]
        .as_object_mut()
        .unwrap()
        .remove("AfterAgent");
    fs::write(&file, settings.to_string()).unwrap();
    let json = hook_status(root, "gemini");
    assert_eq!(json["active"], 2);
    assert_eq!(json["action"], "setup");
    let output = melopita(root, &["status"]);
    let text = String::from_utf8(output.stdout).unwrap();
    let section = gemini_section(&text);
    assert!(section.contains("Setup needed") && section.contains("2/3 active"));
    assert_eq!(fs::read_to_string(&file).unwrap(), settings.to_string());
}
