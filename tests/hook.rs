use serde_json::{Value, json};
use std::{
    io::{Read, Seek, Write},
    net::TcpListener,
    process::{Command, Stdio},
};

fn run_hook(agent: Option<&str>, port: Option<u16>, input: &str) {
    let home = tempfile::tempdir().unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_melopita"));
    command
        .arg("hook")
        .env_remove("MELOPITA_PORT")
        .env("HOME", home.path())
        .env("USERPROFILE", home.path());
    if let Some(agent) = agent {
        command.args(["--agent", agent]);
    }
    if let Some(port) = port {
        command.env("MELOPITA_PORT", port.to_string());
    }
    // Without a port the hook can exit before the parent writes to a pipe.
    let mut stdin = tempfile::tempfile().unwrap();
    stdin.write_all(input.as_bytes()).unwrap();
    stdin.rewind().unwrap();
    let output = command.stdin(Stdio::from(stdin)).output().unwrap();
    assert!(output.status.success());
    assert!(output.stdout.is_empty());
    assert!(output.stderr.is_empty());
}

#[test]
fn delivers_agent_events_as_single_frames() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    for (agent, hook, tool, input, action, phase) in [
        (
            "claude-code",
            "PreToolUse",
            "Read",
            json!({"file_path": "/demo/main.rs", "offset": 4, "limit": 2}),
            "read",
            "started",
        ),
        (
            "example-ai",
            "PostToolUse",
            "Edit",
            json!({"file_path": "../other/main.rs"}),
            "edit",
            "finished",
        ),
        (
            "codex",
            "PostToolUse",
            "Bash",
            json!({"command": "Get-Content main.rs"}),
            "command",
            "finished",
        ),
        (
            "codex",
            "PreToolUse",
            "apply_patch",
            json!({"command": "example patch"}),
            "edit",
            "started",
        ),
    ] {
        let mut payload = json!({
            "session_id": "session", "cwd": "/demo", "tool_use_id": "call",
            "hook_event_name": hook, "tool_name": tool, "tool_input": input
        });
        if hook == "PostToolUse" {
            payload["tool_response"] = json!("first line\nsecond line");
        }
        run_hook(Some(agent), Some(port), &payload.to_string());
        let (mut stream, _) = listener.accept().expect("hook should connect");
        let mut frame = String::new();
        stream.read_to_string(&mut frame).unwrap();
        assert!(frame.ends_with('\n'));
        assert_eq!(frame.lines().count(), 1);
        let event: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(event["session_id"], "session");
        assert_eq!(event["tool"], tool);
        assert_eq!(event["agent"], agent);
        assert_eq!(event["action"], action);
        assert_eq!(event["phase"], phase);
        assert_eq!(event["tool_use_id"], "call");
        assert_eq!(event["input"], input);
        assert_eq!(event["output"], payload["tool_response"]);
    }
}

fn deliver(listener: &TcpListener, agent: &str, payload: &Value) -> Value {
    let port = listener.local_addr().unwrap().port();
    run_hook(Some(agent), Some(port), &payload.to_string());
    let (mut stream, _) = listener.accept().expect("hook should connect");
    let mut frame = String::new();
    stream.read_to_string(&mut frame).unwrap();
    serde_json::from_str(&frame).unwrap()
}

#[test]
fn claude_edits_are_grouped_by_the_prompt_in_the_transcript() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let dir = std::env::temp_dir().join(format!("melopita-hook-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let transcript = dir.join("session.jsonl");
    let edit = |tool: &str, transcript: &std::path::Path| {
        json!({
            "session_id": "session", "cwd": "/demo", "tool_use_id": "call",
            "hook_event_name": "PostToolUse", "tool_name": tool,
            "tool_input": {"file_path": "/demo/main.rs"}, "tool_response": {},
            "transcript_path": transcript.to_str().unwrap()
        })
    };

    // The last row with a prompt id wins; the key quoted inside a string does not count.
    std::fs::write(&transcript, [
        r#"{"type":"user","promptId":"first-prompt","message":{"content":"one"}}"#,
        r#"{"type":"user","promptId":"second-prompt","message":{"content":[{"type":"tool_result"}]}}"#,
        r#"{"type":"assistant","message":{"content":"{\"promptId\":\"quoted\"}"}}"#,
        "",
    ].join("\n")).unwrap();
    assert_eq!(
        deliver(&listener, "claude-code", &edit("Edit", &transcript))["turn_id"],
        "second-prompt"
    );
    assert_eq!(
        deliver(&listener, "claude-code", &edit("Read", &transcript)).get("turn_id"),
        None
    );

    // The hook reads the file backwards in 256 KiB blocks: split the key between two of them.
    let row = r#"{"type":"user","promptId":"split-prompt","message":{"content":"two"}}"#.to_owned()
        + "\n";
    let key = row.find(r#""promptId""#).unwrap();
    let padding = 256 * 1024 - (row.len() - key) + 4;
    let filler = r#"{"type":"assistant","pad":""}"#.len() + 1;
    let pad = format!(
        "{{\"type\":\"assistant\",\"pad\":\"{}\"}}\n",
        "x".repeat(padding - filler)
    );
    std::fs::write(&transcript, row + &pad).unwrap();
    assert_eq!(
        deliver(&listener, "claude-code", &edit("Write", &transcript))["turn_id"],
        "split-prompt"
    );

    // A turn id sent by the agent is kept, and a missing transcript is not an error.
    let mut codex = edit("apply_patch", &transcript);
    codex["turn_id"] = json!("codex-turn");
    assert_eq!(deliver(&listener, "codex", &codex)["turn_id"], "codex-turn");
    let missing = edit("Edit", &dir.join("missing.jsonl"));
    assert_eq!(
        deliver(&listener, "claude-code", &missing).get("turn_id"),
        None
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn ignores_invalid_input_and_absent_listener_silently() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    run_hook(None, Some(port), "{");
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    drop(listener);
    let event = r#"{"session_id":"s","cwd":"/demo","tool_use_id":"c","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pwd"}}"#;
    run_hook(None, Some(port), event);
    run_hook(None, None, event);
}

#[test]
fn codex_lifecycle_and_edits_preserve_the_same_thread_and_turn() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    for hook in ["SubagentStart", "PostToolUse", "SubagentStop"] {
        let payload = json!({
            "session_id": "root", "turn_id": "turn", "cwd": "/demo", "hook_event_name": hook,
            "tool_name": "apply_patch", "tool_use_id": "edit", "agent_id": "child", "agent_type": "worker"
        });
        let event = deliver(&listener, "codex", &payload);
        for field in ["session_id", "agent_id", "agent_type", "turn_id"] {
            assert_eq!(event[field], payload[field]);
        }
    }
}

#[test]
fn subagent_events_and_lifecycle_carry_the_subagent() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let dir = std::env::temp_dir().join(format!("melopita-subagent-{}", std::process::id()));
    let subagents = dir.join("session").join("subagents");
    std::fs::create_dir_all(&subagents).unwrap();
    let transcript = dir.join("session.jsonl");
    std::fs::write(&transcript, "").unwrap();
    std::fs::write(
        subagents.join("agent-a1b2.meta.json"),
        r#"{"agentType":"Explore","description":"Find the parser\nsecond line"}"#,
    )
    .unwrap();
    std::fs::write(subagents.join("agent-a1b2.jsonl"), "").unwrap();
    let base = json!({
        "session_id": "session", "cwd": "/demo",
        "transcript_path": transcript.to_str().unwrap()
    });
    let with = |extra: Value| {
        let mut payload = base.clone();
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        payload
    };

    let edit = deliver(
        &listener,
        "claude-code",
        &with(json!({
            "hook_event_name": "PostToolUse", "tool_name": "Edit", "tool_use_id": "call",
            "tool_input": {"file_path": "/demo/main.rs"}, "tool_response": {},
            "agent_id": "a1b2", "agent_type": "Explore"
        })),
    );
    assert_eq!(edit["agent_id"], "a1b2");
    assert_eq!(edit["agent_type"], "Explore");
    assert_eq!(edit["agent_title"], "Find the parser");
    assert_eq!(edit["phase"], "finished");
    // Each thread ends in its own transcript.
    assert_eq!(
        edit["transcript_path"],
        json!(subagents.join("agent-a1b2.jsonl"))
    );

    let main = deliver(
        &listener,
        "claude-code",
        &with(json!({
            "hook_event_name": "PostToolUse", "tool_name": "Edit", "tool_use_id": "call",
            "tool_input": {}, "tool_response": {}
        })),
    );
    assert_eq!(main.get("agent_id"), None);
    assert_eq!(main.get("agent_title"), None);
    assert_eq!(main["transcript_path"], json!(transcript));

    let start = deliver(
        &listener,
        "claude-code",
        &with(json!({
            "hook_event_name": "SubagentStart", "agent_id": "a1b2", "agent_type": "Explore"
        })),
    );
    assert_eq!(start["kind"], "lifecycle");
    assert_eq!(start["phase"], "subagentStart");
    assert_eq!(start["agent_title"], "Find the parser");
    assert_eq!(start["session_id"], "session");

    let session = deliver(
        &listener,
        "codex",
        &with(json!({
            "hook_event_name": "SessionStart", "session_title": "Refactor\nthe hook"
        })),
    );
    assert_eq!(session["phase"], "sessionStart");
    assert_eq!(session["session_title"], "Refactor");
    assert_eq!(session["agent"], "codex");

    let stop = deliver(
        &listener,
        "claude-code",
        &with(json!({
            "hook_event_name": "Stop", "stop_hook_active": false,
            "last_assistant_message": "private-response-sentinel"
        })),
    );
    assert_eq!(stop["kind"], "lifecycle");
    assert_eq!(stop["phase"], "turnEnd");
    assert_eq!(stop["session_id"], "session");
    assert_eq!(stop.get("agent_id"), None);
    assert!(!stop.to_string().contains("private-response-sentinel"));

    // An unsafe subagent id never reaches the file system, and a subagent
    // lifecycle event without an id is dropped.
    let unsafe_id = deliver(
        &listener,
        "claude-code",
        &with(json!({
            "hook_event_name": "PostToolUse", "tool_name": "Edit", "tool_use_id": "call",
            "tool_input": {}, "agent_id": "../x"
        })),
    );
    assert_eq!(unsafe_id.get("agent_id"), None);
    run_hook(
        Some("claude-code"),
        Some(listener.local_addr().unwrap().port()),
        &with(json!({"hook_event_name": "SubagentStop"})).to_string(),
    );
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
