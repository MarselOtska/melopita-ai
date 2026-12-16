use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdout, Command, Stdio},
};

const CLI: &str = env!("CARGO_BIN_EXE_melopita");

fn request(
    host: &mut Child,
    output: &mut BufReader<ChildStdout>,
    method: &str,
    params: Value,
) -> Value {
    let pipe = host.stdin.as_mut().unwrap();
    writeln!(
        pipe,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
    )
    .unwrap();
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert!(response["error"].is_null(), "{response}");
    response["result"].clone()
}

#[test]
fn recent_project_selection_routes_only_the_selected_projects_files() {
    let home = tempfile::tempdir().unwrap();
    let app = home.path().join(".gemini");
    let definitions = app.join("config/projects");
    fs::create_dir_all(&definitions).unwrap();
    fs::create_dir(app.join("antigravity")).unwrap();
    let db = rusqlite::Connection::open(app.join("antigravity/conversation_summaries.db")).unwrap();
    db.execute(
        "CREATE TABLE conversation_summaries(project_id TEXT, last_modified_time TEXT)",
        [],
    )
    .unwrap();
    for i in 1..=12 {
        let name = format!("project {i}");
        let root = home.path().join(&name);
        fs::create_dir(&root).unwrap();
        fs::write(root.join("example.txt"), &name).unwrap();
        let path = root
            .to_str()
            .unwrap()
            .replace('\\', "/")
            .replace(':', "%3A")
            .replace(' ', "%20");
        let uri = format!("file:///{}", path.trim_start_matches('/'));
        let resource = if i % 2 == 0 {
            json!({"gitFolder":{"folderUri":uri}})
        } else {
            json!({"folderUri":uri})
        };
        fs::write(
            definitions.join(format!("{i}.json")),
            json!({"name":name,"projectResources":{"resources":[resource]}}).to_string(),
        )
        .unwrap();
        db.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2)",
            [i.to_string(), format!("2026-01-{i:02} 12:00:00+00:00")],
        )
        .unwrap();
    }
    let command = || {
        let mut cli = Command::new(CLI);
        cli.env("USERPROFILE", home.path()).env("HOME", home.path());
        cli
    };
    let mut host = command()
        .arg("antigravity")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    let recent = request(
        &mut host,
        &mut output,
        "tools/call",
        json!({"name":"list_projects","arguments":{}}),
    );
    let recent = recent["_meta"]["projects"].as_array().unwrap();
    assert_eq!(recent.len(), 10);
    assert_eq!(recent[0]["name"], "project 12");
    assert_eq!(recent[9]["name"], "project 3");
    let mut next = |i: usize, after| {
        request(
            &mut host,
            &mut output,
            "tools/call",
            json!({"name":"next_activity","arguments":{"after":after,"project":recent[i]["id"]}}),
        )["_meta"]["activity"]
            .clone()
    };
    assert!(next(0, 0).is_null());
    assert!(next(1, 0).is_null());
    for i in [12, 11] {
        let result = command()
            .args(["read", "example.txt"])
            .current_dir(home.path().join(format!("project {i}")))
            .env("MELOPITA_EDITOR", "antigravity")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    assert_eq!(next(0, 0)["text"], "project 12");
    assert_eq!(next(1, 0)["text"], "project 11");
    assert!(next(0, 1).is_null());
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
}

#[test]
fn desktop_panel_delivers_read_ranges_and_a_real_before_after_change() {
    let root = env::temp_dir().join(format!("melopita-panel-test-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let file = root.join("example.txt");
    fs::write(&file, "first\nsecond\n").unwrap();
    let mut host = Command::new(CLI)
        .arg("antigravity")
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    let init = request(
        &mut host,
        &mut output,
        "initialize",
        json!({"protocolVersion":"2025-11-25"}),
    );
    assert!(init["capabilities"]["resources"].is_object());
    assert_eq!(init["serverInfo"]["name"], "melopita-ai");
    let tools = request(&mut host, &mut output, "tools/list", json!({}));
    assert_eq!(tools["tools"][0]["title"], "Last AI Changes");
    let resource = &tools["tools"][0]["_meta"]["ui"]["resourceUri"];
    let panel = request(
        &mut host,
        &mut output,
        "resources/read",
        json!({"uri":resource}),
    );
    assert_eq!(
        panel["contents"][0]["mimeType"],
        "text/html;profile=mcp-app"
    );
    let run = |cmd: &str| {
        let result = Command::new(CLI)
            .args([cmd, "example.txt", "2", "2"])
            .current_dir(&root)
            .env("MELOPITA_EDITOR", "antigravity")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        result
    };
    let mut next = |after| {
        request(
            &mut host,
            &mut output,
            "tools/call",
            json!({"name":"next_activity","arguments":{"after":after}}),
        )["_meta"]["activity"]
            .clone()
    };
    assert_eq!(
        String::from_utf8(run("read").stdout).unwrap().trim(),
        "2:second"
    );
    let read = next(0);
    assert_eq!(read["lines"], json!([2, 2]));
    assert_eq!(read["kind"], "read");
    run("preview");
    fs::write(&file, "first\nupdated\n").unwrap();
    assert_eq!(next(1)["kind"], "preview");
    let edit = next(2);
    assert_eq!(edit["path"], "example.txt");
    assert_eq!(edit["before"], "first\nsecond\n");
    assert_eq!(edit["text"], "first\nupdated\n");
    assert!(next(3).is_null());
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
    fs::remove_file(file).unwrap();
    fs::remove_dir(root).unwrap();
}

#[test]
fn gemini_hooks_replay_successful_edits_in_the_workspace_panel() {
    let workspace = tempfile::tempdir().unwrap();
    let root = workspace.path();
    let path = root.join("new.txt");
    let mut host = Command::new(CLI)
        .arg("antigravity")
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    request(&mut host, &mut output, "initialize", json!({}));
    let hook = |phase: &str, tool: &str, id: &str, error: &str, model: &str| {
        let payload = json!({
            "hookEventName":phase, "modelName":model, "workspacePaths":[root],
            "cwd":root, "conversationId":"test", "error":error,
            "toolCall":{"id":id,"name":tool,"args":{"Path":"new.txt","StartLine":1,"EndLine":1}}
        });
        let mut child = Command::new(CLI)
            .args(["hook", "--agent", "antigravity"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        serde_json::to_writer(child.stdin.take().unwrap(), &payload).unwrap();
        let response = child.wait_with_output().unwrap();
        assert!(response.status.success());
        let reply: Value = serde_json::from_slice(&response.stdout).unwrap();
        assert_eq!(
            reply,
            match phase {
                "PreToolUse" => json!({"decision":"allow"}),
                "Stop" => json!({"decision":"stop"}),
                _ => json!({}),
            }
        );
    };
    let mut next = |after| {
        request(
            &mut host,
            &mut output,
            "tools/call",
            json!({"name":"next_activity","arguments":{"after":after}}),
        )["_meta"]["activity"]
            .clone()
    };
    let gemini = "gemini-4-hydrogen";
    hook("PreToolUse", "write_file", "create", "", gemini);
    fs::write(&path, "first\n").unwrap();
    hook("PostToolUse", "write_file", "create", "", gemini);
    let created = next(0);
    assert_eq!(created["kind"], "edit");
    assert_eq!(created["before"], "");
    assert_eq!(created["text"], "first\n");
    assert_eq!(created["agent"], "gemini");
    hook("PostToolUse", "read_file", "read", "", gemini);
    assert_eq!(next(1)["lines"], json!([1, 1]));
    hook("PreToolUse", "edit_file", "failed", "", gemini);
    hook("PostToolUse", "edit_file", "failed", "cancelled", gemini);
    hook("PreToolUse", "edit_file", "change", "", gemini);
    fs::write(&path, "new\nfirst\n").unwrap();
    hook("PostToolUse", "edit_file", "failed", "", gemini);
    hook("PostToolUse", "read_file", "other", "", "different-model");
    assert!(next(2).is_null());
    hook("PostToolUse", "edit_file", "change", "", gemini);
    hook("Stop", "", "", "", gemini);
    let edited = next(2);
    assert_eq!(edited["before"], "first\n");
    assert_eq!(edited["text"], "new\nfirst\n");
    let changes = request(
        &mut host,
        &mut output,
        "tools/call",
        json!({"name":"list_changes","arguments":{"project":"configured"}}),
    );
    let groups = changes["_meta"]["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["id"], "gemini/test");
    let files = groups[0]["files"].as_array().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["path"], "new.txt");
    assert_eq!(files[0].as_object().unwrap().len(), 2);
    assert_eq!(changes["_meta"]["revision"], 2);
    fs::remove_file(&path).unwrap();
    let opened = request(
        &mut host,
        &mut output,
        "tools/call",
        json!({"name":"open_group","arguments":{"project":"configured","group":"gemini/test","editor":"vscode"}}),
    );
    assert_eq!(opened["_meta"]["failed"], 1);
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
}

#[test]
fn waiting_panel_request_returns_on_activity_or_timeout() {
    let root = env::temp_dir().join(format!("melopita-panel-wait-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let file = root.join("example.txt");
    fs::write(&file, "one\ntwo\n").unwrap();
    let mut host = Command::new(CLI)
        .arg("antigravity")
        .arg(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(host.stdout.take().unwrap());
    request(&mut host, &mut output, "initialize", json!({}));
    let started = std::time::Instant::now();
    let idle = request(
        &mut host,
        &mut output,
        "tools/call",
        json!({"name":"next_activity","arguments":{"after":0,"wait":300}}),
    );
    assert!(idle["_meta"]["activity"].is_null());
    assert!(started.elapsed() >= std::time::Duration::from_millis(250));
    // The held request is answered as soon as a read arrives.
    writeln!(
        host.stdin.as_mut().unwrap(),
        "{}",
        json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"next_activity","arguments":{"after":0,"wait":6000}}})
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(200));
    let started = std::time::Instant::now();
    let read = Command::new(CLI)
        .args(["read", "example.txt", "1", "1"])
        .current_dir(&root)
        .env("MELOPITA_EDITOR", "antigravity")
        .output()
        .unwrap();
    assert!(read.status.success());
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], 7);
    assert_eq!(response["result"]["_meta"]["activity"]["kind"], "read");
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    // An edit to a previewed file is noticed by the waiting request.
    let preview = Command::new(CLI)
        .args(["preview", "example.txt"])
        .current_dir(&root)
        .env("MELOPITA_EDITOR", "antigravity")
        .output()
        .unwrap();
    assert!(preview.status.success());
    writeln!(
        host.stdin.as_mut().unwrap(),
        "{}",
        json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"next_activity","arguments":{"after":2,"wait":6000}}})
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(200));
    fs::write(&file, "one\nTWO\n").unwrap();
    line.clear();
    output.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["id"], 8);
    assert_eq!(response["result"]["_meta"]["activity"]["kind"], "edit");
    assert_eq!(
        response["result"]["_meta"]["activity"]["text"],
        "one\nTWO\n"
    );
    drop(host.stdin.take());
    assert!(host.wait().unwrap().success());
    fs::remove_file(file).unwrap();
    fs::remove_dir(root).unwrap();
}
