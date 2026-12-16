use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};

const CLI: &str = env!("CARGO_BIN_EXE_melopita");

fn cli(home: &Path, root: &Path) -> Command {
    let mut cmd = Command::new(CLI);
    cmd.current_dir(root)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env_remove("MELOPITA_PORT");
    cmd
}

struct Ide(Child, BufReader<ChildStdout>);

impl Ide {
    fn start(home: &Path, root: &Path, ide: &str) -> Self {
        let mut child = cli(home, root)
            .arg("listen")
            .env("MELOPITA_LISTENER_IDE", ide)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut ready = String::new();
        output.read_line(&mut ready).unwrap();
        assert_eq!(ready.trim(), r#"{"ready":true}"#);
        Self(child, output)
    }

    fn finish(mut self) -> Vec<Value> {
        drop(self.0.stdin.take());
        let mut output = String::new();
        self.1.read_to_string(&mut output).unwrap();
        assert!(self.0.wait().unwrap().success());
        output
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

fn hook(home: &Path, root: &Path, agent: &str, payload: Value) {
    let mut cmd = cli(home, root);
    cmd.args(["hook", "--agent", agent]);
    if agent == "codex" {
        cmd.arg("--editor");
    } else if agent == "gemini" {
        cmd.arg("--native");
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    serde_json::to_writer(child.stdin.take().unwrap(), &payload).unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
fn codex_drafts_reach_only_the_owner_and_do_not_write_files() {
    let home = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (home, root) = (home.path(), project.path());
    let owner = Ide::start(home, root, "vscode");
    let unrelated = Ide::start(home, other.path(), "vscode");
    let send = |events: bool, input: &str| {
        let mut cmd = cli(home, root);
        cmd.arg("live")
            .env("CODEX_THREAD_ID", "worker")
            .env("CODEX_SESSION_ID", "parent")
            .stdin(Stdio::piped());
        if events {
            cmd.arg("--events");
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());
    };
    send(false, "*** Add File: nested/a.js\n+one\n+two\n");
    let event = json!({
        "method":"item/fileChange/patchUpdated",
        "params":{"threadId":"thread","turnId":"turn","itemId":"call","changes":[
            {"path":"nested/a.js","kind":{"type":"add"},"diff":"one\ntwo\nthree\n"},
            {"path":"b.js","kind":{"type":"delete"},"diff":"unused"}
        ]}
    });
    send(
        true,
        &format!("not json\n{{\"method\":\"item/started\"}}\n{event}\n"),
    );
    // Only patches that were previewed and will not be applied are withdrawn.
    let patch = |item: &str, file: &str| {
        let mut patch = event.clone();
        patch["params"]["itemId"] = json!(item);
        patch["params"]["changes"][0]["path"] = json!(file);
        patch
    };
    let completed = |item: &str, status: &str| {
        json!({"method":"item/completed", "params":{"threadId":"thread", "turnId":"turn",
            "item":{"type":"fileChange", "id":item, "status":status, "changes":[]}}})
    };
    let events = [
        patch("applied", "a.js"),
        completed("applied", "completed"),
        patch("failed", "b.js"),
        completed("failed", "failed"),
        completed("unknown", "declined"),
        patch("interrupted", "c.js"),
        json!({"method":"turn/completed", "params":{"threadId":"thread", "turn":{"id":"turn", "status":"interrupted"}}}),
    ];
    send(true, &events.map(|e| e.to_string()).join("\n"));
    let mut frames = owner.finish();
    let later: Vec<_> = frames
        .split_off(2)
        .iter()
        .map(|f| {
            let name = Path::new(f["path"].as_str().unwrap()).file_name().unwrap();
            let name = name.to_str().unwrap().to_owned();
            (
                f["tool_use_id"].as_str().unwrap().to_owned(),
                name,
                f["phase"] == "cancelled",
            )
        })
        .collect();
    let expected = [
        ("applied", "a.js", false),
        ("failed", "b.js", false),
        ("failed", "b.js", true),
        ("interrupted", "c.js", false),
        ("interrupted", "c.js", true),
    ];
    assert_eq!(later, expected.map(|(a, b, c)| (a.into(), b.into(), c)));
    assert_eq!(frames[0]["kind"], "codexDraft");
    assert_eq!(frames[0]["thread_id"], "worker");
    assert_eq!(frames[0]["session_id"], "parent");
    assert_eq!(frames[0]["diff"], "one\ntwo\n");
    assert_eq!(frames[1]["thread_id"], "thread");
    assert_eq!(frames[1]["turn_id"], "turn");
    assert_eq!(frames[1]["tool_use_id"], "call");
    assert_eq!(frames[1]["diff"], "one\ntwo\nthree\n");
    assert!(unrelated.finish().is_empty());
    assert!(!root.join("nested").exists());
}

#[test]
fn gemini_cli_emits_reads_and_successful_edits_only_in_its_workspace() {
    let home = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let nested = project.path().join("nested");
    fs::create_dir(&nested).unwrap();
    let (home, root) = (home.path(), nested.as_path());
    let file = root.join("edit.txt");
    fs::write(&file, "before").unwrap();
    let vs = Ide::start(home, project.path(), "vscode");
    let send = |event: &str, tool: &str, file: &str, response: Value| {
        hook(
            home,
            root,
            "gemini",
            json!({
                "hook_event_name":event, "session_id":"cli-session", "cwd":root,
                "tool_name":tool,"tool_input":{"file_path":file}, "tool_response":response
            }),
        );
    };
    send("AfterTool", "read_file", "../other.txt", json!({}));
    send("AfterTool", "read_file", "edit.txt", json!({}));
    send("BeforeTool", "replace", "edit.txt", Value::Null);
    fs::write(&file, "after").unwrap();
    send(
        "AfterTool",
        "replace",
        "edit.txt",
        json!({"llmContent":"gemini-response-sentinel"}),
    );
    send("BeforeTool", "write_file", "edit.txt", Value::Null);
    send(
        "AfterTool",
        "write_file",
        "edit.txt",
        json!({"error":{"message":"failed"}}),
    );
    hook(
        home,
        root,
        "gemini",
        json!({
            "hook_event_name":"AfterAgent", "session_id":"cli-session", "cwd":root,
            "prompt":"gemini-prompt-sentinel", "prompt_response":"gemini-response-sentinel"
        }),
    );
    let events = vs.finish();
    assert_eq!(events.len(), 3);
    assert_eq!(
        events[2],
        json!({
            "version":1, "kind":"lifecycle", "phase":"turnEnd", "agent":"gemini",
            "session_id":"cli-session", "cwd":root
        })
    );
    assert_eq!(events[0]["reason"], "read");
    assert_eq!(events[1]["kind"], "snapshotEdit");
    assert_eq!(events[1]["agent"], "gemini");
    assert_eq!(events[1]["session_id"], "cli-session");
    assert_eq!(events[1]["before"], "before");
    assert_eq!(events[1]["text"], "after");
    assert!(!events[1].to_string().contains("gemini-response-sentinel"));
}

#[test]
fn gemini_routes_relative_paths_only_to_declared_workspace_folders() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = workspace.path().join("first");
    let second = workspace.path().join("second");
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    let target = second.join("code.txt");
    fs::write(&target, "example").unwrap();
    let vs = Ide::start(home.path(), &second, "vscode");
    for roots in [json!([first]), json!([first, second])] {
        hook(
            home.path(),
            &first,
            "antigravity",
            json!({
                "modelName":"gemini", "conversationId":"chat", "cwd":first, "workspacePaths":roots,
                "hookEventName":"PostToolUse",
                "toolCall":{"id":"read","name":"read_file","args":{"Path":"../second/code.txt"}}
            }),
        );
    }
    let events = vs.finish();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["path"], json!(target.canonicalize().unwrap()));
}

#[test]
fn each_source_chooses_one_live_ide_for_the_same_workspace() {
    let home = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (home, root) = (home.path(), project.path());
    let unrelated = Ide::start(home, other.path(), "antigravity-ide");
    let vs = Ide::start(home, root, "vscode");
    let ag = Ide::start(home, root, "antigravity-ide");
    let file = root.join("code.txt");
    fs::write(&file, "old\n").unwrap();
    let read = |args: Value, error: &str| {
        hook(
            home,
            root,
            "antigravity",
            json!({
                "modelName":"gemini", "conversationId":"chat", "cwd":root, "workspacePaths":[root],
                "hookEventName":"PostToolUse", "error":error,
                "toolCall":{"id":"read","name":"read_file","args":args}
            }),
        );
    };
    let gemini = |id: &str| {
        for phase in ["PreToolUse", "PostToolUse"] {
            hook(
                home,
                root,
                "antigravity",
                json!({
                    "modelName":"gemini", "conversationId":"chat", "cwd":root, "workspacePaths":[root],
                    "hookEventName":phase, "toolCall":{"id":id,"name":"edit_file","args":{"Path":"code.txt"}}
                }),
            );
            if phase == "PreToolUse" {
                fs::write(&file, id).unwrap();
            }
        }
    };
    let codex = |id: &str| {
        hook(
            home,
            root,
            "codex",
            json!({
                "session_id":"codex-chat","turn_id":"turn","cwd":root,"hook_event_name":"PostToolUse",
                "tool_use_id":id,"tool_name":"apply_patch","tool_input":{"command":"*** Begin Patch\n*** Update File: code.txt\n@@\n-old\n+new\n*** End Patch"}
            }),
        )
    };
    read(json!({"Path":"code.txt"}), "cancelled");
    read(json!({"Path":"code.txt","StartLine":1,"EndLine":1}), "");
    gemini("both");
    codex("both");
    let events = ag.finish();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0],
        json!({
            "version":1,"kind":"preview","reason":"read","agent":"gemini",
            "session_id":"chat","path":file.canonicalize().unwrap(),"lines":[1,1]
        })
    );
    assert_eq!(events[1]["kind"], "snapshotEdit");
    assert_eq!(events[1]["before"], "old\n");
    assert_eq!(events[1]["text"], "both");
    read(json!({"Path":"code.txt"}), "");
    gemini("only VS Code");
    let events = vs.finish();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["agent"], "codex");
    assert_eq!(events[1]["reason"], "read");
    assert_eq!(events[1]["lines"], Value::Null);
    assert_eq!(events[2]["text"], "only VS Code");
    let ag = Ide::start(home, root, "antigravity-ide");
    codex("only Antigravity IDE");
    let events = ag.finish();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["tool_use_id"], "only Antigravity IDE");
    read(json!({"Path":"code.txt"}), "");
    gemini("neither");
    assert!(unrelated.finish().is_empty());
}

#[test]
fn antigravity_stop_reaches_both_editors_of_its_workspaces() {
    let home = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (home, root) = (home.path(), project.path());
    let ides = ["vscode", "antigravity-ide"].map(|ide| Ide::start(home, root, ide));
    let unrelated = Ide::start(home, other.path(), "vscode");
    hook(
        home,
        root,
        "antigravity",
        json!({
            "modelName":"gemini", "conversationId":"chat", "cwd":root, "workspacePaths":[root],
            "hookEventName":"Stop", "terminationReason":"USER_CANCELED", "fullyIdle":true,
            "lastUserInput":"private-prompt-sentinel"
        }),
    );
    for ide in ides {
        assert_eq!(
            ide.finish(),
            [json!({
                "version":1, "kind":"lifecycle", "phase":"turnEnd", "agent":"gemini",
                "session_id":"chat", "cwd":root.canonicalize().unwrap()
            })]
        );
    }
    assert!(unrelated.finish().is_empty());
}

#[test]
fn edits_reach_the_editor_of_each_project_a_session_touches() {
    let home = tempfile::tempdir().unwrap();
    let projects = tempfile::tempdir().unwrap();
    let (home, session, lab) = (
        home.path(),
        projects.path().join("session"),
        projects.path().join("lab"),
    );
    fs::create_dir_all(session.join("src")).unwrap();
    fs::create_dir_all(lab.join("web/new")).unwrap();
    let codex = |id: &str, patch: String| {
        hook(
            home,
            &session,
            "codex",
            json!({
                "session_id":"codex-chat","turn_id":"turn","cwd":session,"hook_event_name":"PostToolUse",
                "tool_use_id":id,"tool_name":"apply_patch","tool_input":{"command":patch}
            }),
        )
    };
    let update = |file: &Path| format!("*** Update File: {}\n@@\n-old\n+new\n", file.display());
    let lab_file = lab.join("web/page.tsx");
    let lab_ide = Ide::start(home, &lab, "vscode");
    // The session has no editor of its own: the edited project's editor still hears it.
    codex(
        "lab only",
        format!(
            "*** Begin Patch\n{}*** Add File: {}\n+new\n*** End Patch",
            update(&lab_file),
            lab.join("web/new/added.ts").display()
        ),
    );
    let session_ide = Ide::start(home, &session, "vscode");
    codex(
        "both",
        format!(
            "*** Begin Patch\n*** Update File: src/main.rs\n@@\n-old\n+new\n{}*** End Patch",
            update(&lab_file)
        ),
    );
    codex(
        "session only",
        "*** Begin Patch\n*** Update File: src/main.rs\n@@\n-old\n+new\n*** End Patch".into(),
    );
    let ids = |events: Vec<Value>| -> Vec<String> {
        events
            .iter()
            .map(|e| e["tool_use_id"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(ids(lab_ide.finish()), ["lab only", "both"]);
    assert_eq!(ids(session_ide.finish()), ["both", "session only"]);
}

#[test]
fn live_edits_stream_to_the_project_that_owns_the_file_until_done_or_cancelled() {
    let home = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let home = home.path();
    let (cwd, root) = (session.path(), project.path());
    let ides = [cwd, root].map(|dir| Ide::start(home, dir, "vscode"));
    // The file and its folder do not exist yet.
    let file = root.join("new/code.ts");
    let content = "const owl = \"hoot\";\n";
    // Claude Code writes the path first, so the text can be shown as it arrives.
    let input = format!(
        r#"{{"file_path":{},"content":{}}}"#,
        json!(file),
        json!(content)
    );
    let (head, tail) = input.split_at(input.len() - 12);
    let live = |messages: &[Value]| {
        let mut child = cli(home, cwd)
            .args(["hook", "--agent", "claude-code", "--live"])
            .env("CLAUDE_CODE_SESSION_ID", "session")
            .env("CLAUDE_PROJECT_DIR", cwd)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        for message in messages {
            writeln!(stdin, "{message}").unwrap();
        }
        drop(stdin);
        assert!(child.wait().unwrap().success());
    };
    live(&[
        json!({"id":"w1", "tool":"Write", "agent_id":"a123"}),
        json!({"id":"w1", "json":head}),
        json!({"id":"w1", "json":tail}),
        // The response stops in the middle of this one.
        json!({"id":"w2", "tool":"Write"}),
        json!({"id":"w2", "json":head}),
    ]);
    live(&[json!({"id":"w1", "tool":"Write", "cancel":file})]);
    let edit =
        json!({"file_path":file, "old_string":"owl", "new_string":"crow", "replace_all":true});
    live(&[
        json!({"id":"e1", "tool":"Edit"}),
        json!({"id":"e1", "json":edit.to_string()}),
    ]);
    let [other, events] = ides.map(Ide::finish);
    assert!(other.is_empty(), "{other:?}");
    let seen: Vec<_> = events
        .iter()
        .map(|e| {
            assert_eq!(e["kind"], "live");
            assert_eq!(e["session_id"], "session");
            assert_eq!(e["path"], json!(file));
            (
                e["tool_use_id"].as_str().unwrap(),
                e["phase"].as_str().unwrap(),
                e["seq"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        seen,
        [
            ("w1", "text", 0),
            ("w1", "done", 1),
            ("w2", "text", 0),
            ("w2", "cancelled", 1),
            ("w1", "cancelled", 0),
            ("e1", "done", 0),
        ]
    );
    assert_eq!(events[5]["old"], "owl");
    assert_eq!(events[5]["replace_all"], true);
    assert!(events[1]["replace_all"].is_null());
    assert_eq!(events[0]["agent_id"], "a123");
    let text: String = events[..2]
        .iter()
        .map(|e| e["text"].as_str().unwrap())
        .collect();
    assert_eq!(text, content);
}
