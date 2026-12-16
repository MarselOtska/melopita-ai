use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn melopita(home: &Path, cwd: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_melopita"))
        .args(args)
        .current_dir(cwd)
        .env("USERPROFILE", home)
        .env("HOME", home)
        .env("CODEX_HOME", home.join(".codex"))
        .env("CLAUDE_CONFIG_DIR", home.join(".claude"))
        .env("NO_COLOR", "1")
        .output()
        .unwrap()
}

#[test]
fn independent_user_switches_apply_in_another_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let project = home.join("project");
    fs::create_dir(&project).unwrap();
    let status = |terminal: &str, vscode: &str| {
        let output = melopita(home, &project, &["status"]);
        assert!(output.status.success());
        let text = String::from_utf8_lossy(&output.stdout);
        for (label, state) in [("Terminal watch", terminal), ("VS Code watch", vscode)] {
            assert!(
                text.lines().any(|line| line
                    .trim()
                    .strip_prefix(label)
                    .is_some_and(|s| s.trim() == state)),
                "{text}"
            );
        }
        assert!(text.contains("VS Code bridge"));
    };
    status("On", "On");
    let switch =
        |target, state| assert!(melopita(home, home, &["watch", target, state]).status.success());
    switch("vscode", "off");
    status("On", "Off");
    switch("terminal", "off");
    switch("terminal", "off");
    status("Off", "Off");
    switch("vscode", "on");
    status("Off", "On");
    #[cfg(windows)]
    let args = [
        "run",
        "--standalone",
        "--shell",
        "cmd",
        "echo local-output & exit /b 17",
    ];
    #[cfg(not(windows))]
    let args = ["run", "--standalone", "echo local-output; exit 17"];
    let output = melopita(home, &project, &args);
    assert_eq!(output.status.code(), Some(17), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stdout).contains("local-output"));
    #[cfg(windows)]
    {
        let output = melopita(
            home,
            &project,
            &[
                "run",
                "--shell",
                "powershell",
                "Write-Output 'a b'; cmd /d /c exit 23",
            ],
        );
        assert_eq!(output.status.code(), Some(23), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stdout).contains("a b"));
        let failed = melopita(
            home,
            &project,
            &[
                "run",
                "--shell",
                "powershell",
                "cmd /d /c exit 17; Write-Error example",
            ],
        );
        assert_eq!(failed.status.code(), Some(1), "{failed:?}");
    }
    switch("terminal", "on");
    switch("terminal", "on");
    assert!(
        !melopita(home, home, &["watch", "terminal", "invalid"])
            .status
            .success()
    );
    status("On", "On");
}

#[test]
fn invalid_watch_commands_show_usage_and_change_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let settings = |home: &Path| {
        let output = melopita(home, home, &["status"]);
        assert!(output.status.success());
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        text.lines()
            .filter(|line| line.contains("watch"))
            .map(|line| line.trim().to_string())
            .collect::<Vec<_>>()
    };
    assert!(
        melopita(home, home, &["watch", "vscode", "off"])
            .status
            .success()
    );
    let before = settings(home);
    for args in [
        &["watch"][..],
        &["watch", "terminal"],
        &["watch", "editor", "on"],
        &["watch", "terminal", "enable"],
        &["watch", "terminal", "on", "extra"],
    ] {
        let output = melopita(home, home, args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("melopita watch terminal|vscode on|off"),
            "{stderr}"
        );
        assert_eq!(settings(home), before, "{args:?}");
    }
    for flag in ["-h", "--help"] {
        let output = melopita(home, home, &["watch", flag]);
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("terminal|vscode on|off"));
    }
}
