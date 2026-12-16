mod activity;
mod changes;
pub(crate) mod gemini;
mod open;
mod panel;
mod projects;

use crate::{listener, terminal::Agent};
use activity::Activity;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    net::{Shutdown, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

/// Activity shared by the socket thread and the panel, which waits on `changed`.
pub(crate) struct Shared {
    activity: Mutex<Activity>,
    changed: Condvar,
}

#[derive(Deserialize, Serialize)]
struct Preview {
    path: PathBuf,
    lines: Option<[usize; 2]>,
    editing: bool,
    agent: Agent,
    #[serde(default)]
    group: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum PanelMessage {
    Preview(Preview),
    Gemini(gemini::Event),
    Changed {
        path: PathBuf,
        group: String,
        title: Option<String>,
    },
}

pub fn selected() -> bool {
    if let Ok(editor) = env::var("MELOPITA_EDITOR") {
        return editor == "antigravity";
    }
    env::home_dir()
        .and_then(|home| fs::read(home.join(".melopita/preferences.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|prefs| prefs["editor"] == "antigravity")
}

fn registry() -> io::Result<PathBuf> {
    Ok(env::home_dir()
        .ok_or_else(|| io::Error::other("missing home directory"))?
        .join(".melopita/antigravity"))
}

pub fn preview(file: &Path, lines: Option<[usize; 2]>, editing: bool) -> io::Result<()> {
    let preview = Preview {
        path: file.into(),
        lines,
        editing,
        agent: Agent::detect(None),
        group: env::var("CODEX_THREAD_ID")
            .or_else(|_| env::var("CLAUDE_CODE_SESSION_ID"))
            .ok(),
    };
    let parent = file
        .parent()
        .ok_or_else(|| io::Error::other("missing parent directory"))?
        .canonicalize()?;
    send(parent.ancestors(), &preview)
}

fn send<'a>(roots: impl Iterator<Item = &'a Path>, event: &impl Serialize) -> io::Result<()> {
    let registry = registry()?;
    let mut message = serde_json::to_vec(event)?;
    message.push(b'\n');
    for root in roots {
        let directory = listener::entry(&registry, root).with_extension("");
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        let mut delivered = false;
        for path in entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "json"))
        {
            let Ok(mut stream) = listener::connect_at(&path) else {
                continue;
            };
            stream.set_read_timeout(Some(Duration::from_secs(3)))?;
            stream.write_all(&message)?;
            stream.shutdown(Shutdown::Write)?;
            let mut reply = String::new();
            BufReader::new(stream).read_line(&mut reply)?;
            if reply.trim() != "ok" {
                return Err(io::Error::other(format!(
                    "Antigravity preview: {}",
                    reply.trim()
                )));
            }
            delivered = true;
        }
        if delivered {
            return Ok(());
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "No Antigravity Desktop panel connected for this folder. Enable the melopita-ai MCP server.",
    ))
}

pub fn changed(cwd: &Path, path: &Path, group: &str, title: Option<&str>) {
    if let Ok(root) = cwd.canonicalize() {
        let path = root.join(path);
        let _ = send(
            root.ancestors(),
            &serde_json::json!({"path":path, "group":group, "title":title}),
        );
    }
}

pub fn run(root: Option<&Path>) -> io::Result<()> {
    panel::serve(projects::Projects::new(root)?)
}

struct WorkspaceListener {
    _registration: listener::Registered,
    address: SocketAddr,
    stopping: Arc<AtomicBool>,
}

impl Drop for WorkspaceListener {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        // Wake the blocking accept when a project leaves the recent list.
        let _ = TcpStream::connect(self.address);
    }
}

struct ProjectServer {
    shared: Arc<Shared>,
    _listeners: Vec<WorkspaceListener>,
}

impl ProjectServer {
    fn open(roots: &[PathBuf], id: &str) -> io::Result<Self> {
        let shared = Arc::new(Shared {
            activity: Mutex::new(Activity::new(roots.to_vec())),
            changed: Condvar::new(),
        });
        let mut listeners = Vec::new();
        for root in roots {
            let dir = listener::entry(&registry()?, root).with_extension("");
            // Multiple Antigravity projects may include the same folder.
            let name = format!("{}-{id}.json", std::process::id());
            listeners.push(listen(listener::register(dir.join(name))?, shared.clone())?);
        }
        Ok(Self {
            shared,
            _listeners: listeners,
        })
    }
}

fn listen(endpoint: listener::Registered, events: Arc<Shared>) -> io::Result<WorkspaceListener> {
    let socket = endpoint.socket.try_clone()?;
    let address = socket.local_addr()?;
    let key = endpoint.key;
    let stopping = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&stopping);
    thread::spawn(move || {
        for mut stream in socket.incoming().flatten() {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let Ok(bytes) = listener::receive(&mut stream, &key) else {
                continue;
            };
            let result = serde_json::from_slice(&bytes)
                .map_err(io::Error::from)
                .and_then(|event| {
                    let mut activity = events.activity.lock().unwrap();
                    match event {
                        PanelMessage::Preview(preview) => activity.accept(preview),
                        PanelMessage::Gemini(event) => activity.gemini(event).map(|_| ()),
                        PanelMessage::Changed { path, group, title } => {
                            activity.confirm(&group, title.as_deref(), &path)
                        }
                    }
                });
            events.changed.notify_all();
            let reply = result
                .err()
                .map_or_else(|| "ok".to_owned(), |e| e.to_string());
            let _ = writeln!(stream, "{reply}");
        }
    });
    Ok(WorkspaceListener {
        _registration: endpoint,
        address,
        stopping,
    })
}
