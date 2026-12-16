use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

#[test]
fn editor_hook_finds_the_listener_from_a_subdirectory() {
    let exe = env!("CARGO_BIN_EXE_melopita");
    let home = tempfile::tempdir().unwrap();
    let cli = || {
        let mut command = Command::new(exe);
        command
            .env("HOME", home.path())
            .env("USERPROFILE", home.path());
        command
    };
    let workspace = std::env::temp_dir().join(format!("melopita-test-{}", std::process::id()));
    let nested = workspace.join("src");
    std::fs::create_dir_all(&nested).unwrap();
    let mut listener = cli()
        .arg("listen")
        .current_dir(&workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut events = BufReader::new(listener.stdout.take().unwrap());
    let mut line = String::new();
    events.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), r#"{"ready":true}"#);

    // Pausing VS Code keeps both explicit selection and terminal requests available.
    assert!(
        cli()
            .args(["watch", "vscode", "off"])
            .output()
            .unwrap()
            .status
            .success()
    );
    let selection = cli()
        .arg("selection")
        .current_dir(&nested)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    line.clear();
    events.read_line(&mut line).unwrap();
    let request: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(request["kind"], "selectionRequest");
    let selected = json!({"path": nested.join("demo.rs"), "ranges": [{
        "start": {"line": 2, "column": 1}, "end": {"line": 2, "column": 4}, "text": "a🦉"
    }]});
    writeln!(
        listener.stdin.as_mut().unwrap(),
        "{}",
        json!({"request": request["request"], "result": selected})
    )
    .unwrap();
    let response = selection.wait_with_output().unwrap();
    assert!(response.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&response.stdout).unwrap(),
        selected
    );

    // Keep a terminal request open while the listener serves another client.
    let launch = |name| {
        cli()
            .env("CODEX_SESSION_ID", "codex-session")
            .env("CLAUDE_CODE_SESSION_ID", "claude-session")
            .args(["run", "--raw", "--agent", name, "cargo test"])
            .current_dir(&nested)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let terminal = launch("codex");
    line.clear();
    events.read_line(&mut line).unwrap();
    let job: Value = serde_json::from_str(line.strip_prefix("TERM ").unwrap()).unwrap();
    assert_eq!(job["command"], "cargo test");
    assert_eq!(job["agent"], "codex");
    assert_eq!(job["session_id"], "codex-session");
    // A second command of the same agent reaches the editor, which may queue it.
    let second = launch("codex");
    line.clear();
    events.read_line(&mut line).unwrap();
    let queued: Value = serde_json::from_str(line.strip_prefix("TERM ").unwrap()).unwrap();
    assert_eq!(queued["agent"], "codex");
    assert_ne!(queued["request"], job["request"]);
    for part in [
        json!({"queued": 1}),
        json!({"started": true}),
        json!({"exit": 0}),
    ] {
        let mut part = part;
        part["terminal"] = queued["request"].clone();
        writeln!(listener.stdin.as_mut().unwrap(), "{part}").unwrap();
    }
    let second = second.wait_with_output().unwrap();
    assert!(second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("queued at position 1"));
    let claude = launch("claude-code");
    line.clear();
    events.read_line(&mut line).unwrap();
    let other: Value = serde_json::from_str(line.strip_prefix("TERM ").unwrap()).unwrap();
    assert_eq!(other["agent"], "claude-code");
    assert_eq!(other["session_id"], "claude-session");
    assert_ne!(other["request"], job["request"]);
    let pipe = listener.stdin.as_mut().unwrap();
    writeln!(pipe, "{}", json!({"terminal":other["request"],"exit":3})).unwrap();
    assert_eq!(claude.wait_with_output().unwrap().status.code(), Some(3));
    for mut part in [
        json!({"started": true}),
        json!({"output":"one\n"}),
        json!({"output":"two\n"}),
        json!({"exit":7}),
    ] {
        part["terminal"] = job["request"].clone();
        writeln!(pipe, "{part}").unwrap();
    }
    let result = terminal.wait_with_output().unwrap();
    assert_eq!(result.status.code(), Some(7));
    assert_eq!(result.stdout, b"one\ntwo\n");

    let payload = json!({
        "hook_event_name": "PostToolUse", "tool_name": "apply_patch",
        "session_id": "test", "tool_use_id": "one", "cwd": nested,
        "tool_input": {"command": "*** Begin Patch\n*** Add File: example\n+hello\n*** End Patch"},
        "tool_response": {"success": true}
    });
    assert!(
        cli()
            .args(["watch", "vscode", "on"])
            .output()
            .unwrap()
            .status
            .success()
    );
    let mut hook = cli()
        .args(["hook", "--agent", "codex", "--editor"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    hook.stdin
        .take()
        .unwrap()
        .write_all(payload.to_string().as_bytes())
        .unwrap();
    let result = hook.wait_with_output().unwrap();
    assert!(result.status.success() && result.stdout.is_empty());
    drop(listener.stdin.take());
    assert!(listener.wait().unwrap().success());
    line.clear();
    events.read_line(&mut line).unwrap();
    let event: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(event["agent"], "codex");
    assert_eq!(event["tool_use_id"], "one");
    assert_eq!(event["input"], payload["tool_input"]);
    assert_eq!(event["phase"], "finished");
    std::fs::remove_dir(nested).unwrap();
    std::fs::remove_dir(workspace).unwrap();
}
