use super::{Shared, projects::Projects};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const URI: &str = "ui://last-ai-changes/activity.html";
const MIME: &str = "text/html;profile=mcp-app";
/// The longest a panel request may wait for activity, well under the panel's 10 s timeout.
const MAX_WAIT: Duration = Duration::from_secs(6);
/// How often a waiting request looks for edits to files announced by `melopita preview`.
const EDIT_CHECK: Duration = Duration::from_millis(300);
/// Waiting requests beyond this number are answered at once.
const MAX_WAITERS: usize = 4;

type Reply = Result<Value, (i32, &'static str)>;

enum Answer {
    Now(Reply),
    Wait {
        shared: Arc<Shared>,
        after: u64,
        wait: Duration,
    },
}

fn activity(event: Option<Arc<Value>>) -> Reply {
    Ok(json!({"content":[],"_meta":{"activity":event.as_deref()}}))
}

fn reply(request: &Value, projects: &mut Projects) -> Answer {
    let params = &request["params"];
    Answer::Now(match request["method"].as_str() {
        Some("initialize") => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26" | "2025-06-18"))
                .unwrap_or("2025-11-25");
            Ok(
                json!({"protocolVersion":version,"capabilities":{"tools":{},"resources":{}},"serverInfo":{"name":"melopita-ai","version":env!("CARGO_PKG_VERSION")}}),
            )
        }
        Some("ping") => Ok(json!({})),
        Some("resources/list") => {
            Ok(json!({"resources":[{"name":"Last AI Changes","uri":URI,"mimeType":MIME}]}))
        }
        Some("resources/templates/list") => Ok(json!({"resourceTemplates":[]})),
        Some("resources/read") if params["uri"] == URI => {
            Ok(json!({"contents":[{"uri":URI,"mimeType":MIME,"text":include_str!("panel.html")}]}))
        }
        Some("resources/read") => Err((-32002, "Unknown resource")),
        Some("tools/list") => Ok(json!({"tools":[
            {"name":"open_activity","title":"Last AI Changes","description":"Show local agent file activity in this workspace.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"resourceUri":URI},"com.google.antigravity/ui":{"entrypoints":[{"type":"aux_pane","title":"Last AI Changes"},{"type":"global","title":"Last AI Changes"}]}}},
            {"name":"next_activity","description":"Read the next display update for the selected project.","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"after":{"type":"integer","minimum":0},"wait":{"type":"integer","minimum":0,"maximum":MAX_WAIT.as_millis() as u64}},"required":["after"],"additionalProperties":false},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"list_changes","description":"List groups of modified files in a project.","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"after":{"type":"integer","minimum":0}},"required":["project"],"additionalProperties":false},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"open_file","description":"Open a recorded file in the chosen editor.","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"file":{"type":"integer"},"editor":{"type":"string","enum":["vscode","antigravity-ide"]}},"required":["project","file","editor"],"additionalProperties":false},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"open_group","description":"Open all available files of a change group in the chosen editor.","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"group":{"type":"string"},"editor":{"type":"string","enum":["vscode","antigravity-ide"]}},"required":["project","group","editor"],"additionalProperties":false},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"list_projects","description":"List recent local Antigravity projects.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"visibility":["app"]}}}
        ]})),
        Some("tools/call") if params["name"] == "open_activity" => Ok(
            json!({"content":[{"type":"text","text":"Local file activity is available in Last AI Changes."}]}),
        ),
        Some("tools/call") if params["name"] == "list_projects" => {
            Ok(json!({"content":[],"_meta":{"projects":projects.list()}}))
        }
        Some("tools/call")
            if matches!(
                params["name"].as_str(),
                Some("list_changes" | "open_file" | "open_group")
            ) =>
        {
            let args = &params["arguments"];
            let Some(shared) = args["project"]
                .as_str()
                .and_then(|id| projects.open(Some(id)).ok())
            else {
                return Answer::Now(Err((-32602, "Project unavailable")));
            };
            let mut activity = shared.activity.lock().unwrap();
            if params["name"] == "list_changes" {
                activity.refresh();
                Ok(json!({"content":[], "_meta":activity.changes.snapshot(args["after"].as_u64())}))
            } else if params["name"] == "open_group" {
                let Some(editor @ ("vscode" | "antigravity-ide")) = args["editor"].as_str() else {
                    return Answer::Now(Err((-32602, "Unknown editor")));
                };
                let Some((files, missing)) = args["group"]
                    .as_str()
                    .and_then(|id| activity.recorded_group(id))
                else {
                    return Answer::Now(Err((-32602, "Group unavailable")));
                };
                drop(activity);
                let failed = missing + super::open::files(editor, &files);
                Ok(json!({"content":[], "_meta":{"failed":failed}}))
            } else {
                let Some(path) = args["file"]
                    .as_u64()
                    .and_then(|id| activity.recorded_file(id))
                else {
                    return Answer::Now(Err((-32602, "File unavailable")));
                };
                drop(activity);
                super::open::file(args["editor"].as_str().unwrap_or_default(), &path)
                    .map(|_| json!({"content":[]}))
                    .map_err(|_| (-32000, "Could not open the file in the selected IDE"))
            }
        }
        Some("tools/call") if params["name"] == "next_activity" => {
            let arguments = &params["arguments"];
            let Some(after) = arguments["after"].as_u64() else {
                return Answer::Now(Err((-32602, "Invalid event cursor")));
            };
            let wait = Duration::from_millis(arguments["wait"].as_u64().unwrap_or(0)).min(MAX_WAIT);
            let id = match arguments.get("project") {
                None => None,
                Some(Value::String(id)) => Some(id.as_str()),
                _ => return Answer::Now(Err((-32602, "Invalid project"))),
            };
            let Ok(shared) = projects.open(id) else {
                return Answer::Now(Err((-32602, "Project unavailable")));
            };
            let event = shared.activity.lock().unwrap().next(after);
            if event.is_none() && !wait.is_zero() {
                return Answer::Wait {
                    shared,
                    after,
                    wait,
                };
            }
            activity(event)
        }
        Some("tools/call") => Err((-32602, "Unknown tool")),
        _ => Err((-32601, "Method not found")),
    })
}

/// Holds a panel request until activity arrives, so an idle panel costs one
/// round trip every few seconds instead of several per second.
fn wait_for(shared: &Shared, after: u64, wait: Duration) -> Option<Arc<Value>> {
    let deadline = Instant::now() + wait;
    let mut activity = shared.activity.lock().unwrap();
    loop {
        if let Some(event) = activity.available(after) {
            return Some(event);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        // Edits to previewed files are found by checking them; other activity wakes the condvar.
        let pause = if activity.watching() {
            left.min(EDIT_CHECK)
        } else {
            left
        };
        activity = shared.changed.wait_timeout(activity, pause).unwrap().0;
        activity.refresh();
    }
}

fn write(output: &Mutex<io::Stdout>, id: Value, result: Reply) -> io::Result<()> {
    let message = match result {
        Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
        Err((code, message)) => {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
        }
    };
    let mut line = serde_json::to_vec(&message)?;
    line.push(b'\n');
    let stdout = output.lock().unwrap();
    let mut stdout = stdout.lock();
    stdout.write_all(&line)?;
    stdout.flush()
}

pub(super) fn serve(mut projects: Projects) -> io::Result<()> {
    let output = Arc::new(Mutex::new(io::stdout()));
    let waiters = Arc::new(AtomicUsize::new(0));
    for line in io::stdin().lock().lines() {
        let (id, answer) = match serde_json::from_str::<Value>(&line?) {
            Ok(request) if request.get("id").is_some() => {
                (request["id"].clone(), reply(&request, &mut projects))
            }
            Ok(_) => continue,
            Err(_) => (Value::Null, Answer::Now(Err((-32700, "Invalid JSON")))),
        };
        match answer {
            Answer::Wait {
                shared,
                after,
                wait,
            } if waiters.load(Ordering::Acquire) < MAX_WAITERS => {
                waiters.fetch_add(1, Ordering::AcqRel);
                let (output, waiters) = (Arc::clone(&output), Arc::clone(&waiters));
                thread::spawn(move || {
                    let event = wait_for(&shared, after, wait);
                    waiters.fetch_sub(1, Ordering::AcqRel);
                    let _ = write(&output, id, activity(event));
                });
            }
            Answer::Wait { .. } => write(&output, id, activity(None))?,
            Answer::Now(result) => write(&output, id, result)?,
        }
    }
    Ok(())
}
