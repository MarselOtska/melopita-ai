use super::{ProjectServer, Shared};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::UNIX_EPOCH,
};

const LIMIT: usize = 10;
const CONFIGURED: &str = "configured";

#[derive(Clone)]
struct Project {
    id: String,
    name: String,
    roots: Vec<PathBuf>,
    last_used: i64,
}

// Desktop stores local folders as file URIs, including percent-encoded Windows
// drive letters. Only local absolute paths can host a workspace listener.
fn local_folder(uri: &str) -> Option<PathBuf> {
    let path = uri.strip_prefix("file:///")?;
    if path.contains(['?', '#']) {
        return None;
    }
    let mut decoded = Vec::new();
    let mut bytes = path.bytes();
    while let Some(b) = bytes.next() {
        decoded.push(if b == b'%' {
            let high = char::from(bytes.next()?).to_digit(16)?;
            let low = char::from(bytes.next()?).to_digit(16)?;
            (high * 16 + low) as u8
        } else {
            b
        });
    }
    let path = String::from_utf8(decoded).ok()?;
    if path.starts_with(['/', '\\']) {
        return None;
    }
    #[cfg(windows)]
    let path = PathBuf::from(path);
    #[cfg(not(windows))]
    let path = Path::new("/").join(path);
    if !path.is_absolute() || !path.is_dir() {
        return None;
    }
    path.canonicalize().ok()
}

fn last_used(home: &Path) -> rusqlite::Result<HashMap<String, i64>> {
    let db = Connection::open_with_flags(
        home.join("antigravity/conversation_summaries.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(100))?;
    let mut query = db.prepare("SELECT project_id, MAX(unixepoch(last_modified_time)) FROM conversation_summaries WHERE project_id IS NOT NULL GROUP BY project_id")?;
    Ok(query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .flatten()
        .collect())
}

fn discover(home: &Path) -> Vec<Project> {
    let Ok(files) = fs::read_dir(home.join("config/projects")) else {
        return Vec::new();
    };
    let activity = last_used(home).unwrap_or_default();
    files
        .flatten()
        .filter_map(|file| {
            let path = file.path();
            if path.extension()?.to_str()? != "json" {
                return None;
            }
            let id = path.file_stem()?.to_str()?;
            if id.is_empty()
                || id.len() > 80
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return None;
            }
            let bytes = fs::read(&path).ok()?;
            let definition: Value =
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                    .ok()?;
            let name = definition["name"].as_str()?.to_owned();
            let mut roots: Vec<_> = definition
                .pointer("/projectResources/resources")?
                .as_array()?
                .iter()
                .filter_map(|r| {
                    r.get("folderUri")
                        .or_else(|| r.pointer("/gitFolder/folderUri"))?
                        .as_str()
                        .and_then(local_folder)
                })
                .collect();
            roots.sort();
            roots.dedup();
            if roots.is_empty() {
                return None;
            }
            // A change of folders starts a new event stream, even if the
            // project name and Desktop ID stay the same.
            let mut folders = DefaultHasher::new();
            roots.hash(&mut folders);
            let last_used = activity.get(id).copied().unwrap_or_else(|| {
                file.metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_secs() as i64)
            });
            Some(Project {
                id: format!("ag-{id}-{:x}", folders.finish()),
                name,
                roots,
                last_used,
            })
        })
        .collect()
}

pub(super) struct Projects {
    home: Option<PathBuf>,
    configured: Option<Project>,
    recent: Vec<Project>,
    servers: HashMap<String, ProjectServer>,
}

impl Projects {
    pub fn new(root: Option<&Path>) -> io::Result<Self> {
        let mut projects = Self {
            home: env::home_dir().map(|p| p.join(".gemini")),
            configured: None,
            recent: Vec::new(),
            servers: HashMap::new(),
        };
        if let Some(root) = root {
            let root = root.canonicalize()?;
            if !root.is_dir() {
                return Err(io::Error::other("expected a workspace directory"));
            }
            let name = root
                .file_name()
                .unwrap_or(root.as_os_str())
                .to_string_lossy()
                .into_owned();
            let configured = Project {
                id: CONFIGURED.into(),
                name,
                roots: vec![root],
                last_used: 0,
            };
            projects.servers.insert(
                CONFIGURED.into(),
                ProjectServer::open(&configured.roots, CONFIGURED)?,
            );
            projects.configured = Some(configured);
        }
        Ok(projects)
    }

    pub fn list(&mut self) -> Value {
        let mut recent = self.home.as_deref().map(discover).unwrap_or_default();
        if let Some(configured) = &self.configured
            && !recent.iter().any(|p| p.roots == configured.roots)
        {
            recent.push(configured.clone());
        }
        recent.sort_by(|a, b| {
            b.last_used
                .cmp(&a.last_used)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
        recent.truncate(LIMIT);
        self.servers
            .retain(|id, _| id == CONFIGURED || recent.iter().any(|p| &p.id == id));
        self.recent = recent;
        Value::Array(
            self.recent
                .iter()
                .map(|p| json!({"id":p.id,"name":p.name}))
                .collect(),
        )
    }

    pub fn open(&mut self, id: Option<&str>) -> io::Result<Arc<Shared>> {
        let id = id.unwrap_or(CONFIGURED);
        if let Some(server) = self.servers.get(id) {
            return Ok(server.shared.clone());
        }
        let project = self
            .recent
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| io::Error::other("Unknown project"))?;
        if self
            .configured
            .as_ref()
            .is_some_and(|p| p.roots == project.roots)
        {
            return Ok(self.servers[CONFIGURED].shared.clone());
        }
        let server = ProjectServer::open(&project.roots, id)?;
        let shared = server.shared.clone();
        self.servers.insert(id.to_owned(), server);
        Ok(shared)
    }
}
