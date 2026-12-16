//! Reads the index codegraph keeps in `.codegraph/codegraph.db`.
//!
//! The database is opened read-only and never locked for writing, so a
//! running codegraph daemon is not disturbed. A file whose content changed
//! since it was indexed is reported as stale: its facts are taken from
//! melopita's own scanners instead.

use super::{model::Route, scan::Project};
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    path::Path,
};

pub struct Index {
    /// Routes found in files whose indexed content matches the disk.
    pub routes: Vec<Route>,
    /// Files that changed, or appeared, after the last index.
    pub stale: BTreeSet<String>,
}

pub fn load(root: &Path, project: &Project) -> Result<Option<Index>, String> {
    let path = root.join(".codegraph").join("codegraph.db");
    if !path.is_file() {
        return Ok(None);
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(&path, flags).map_err(|e| format!("codegraph: {e}"))?;
    read(&db, root, project).map(Some).map_err(|e| format!("codegraph: {e}"))
}

fn read(db: &Connection, root: &Path, project: &Project) -> rusqlite::Result<Index> {
    let mut hashes = BTreeMap::new();
    let mut statement = db.prepare("SELECT path, content_hash FROM files")?;
    for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
        let (file, hash) = row?;
        hashes.insert(file.replace('\\', "/"), hash);
    }
    let stale: BTreeSet<String> = project
        .texts
        .keys()
        .filter(|file| super::scan::is_code(file))
        .filter(|file| match hashes.get(*file) {
            Some(indexed) => std::fs::read(root.join(file)).map(|bytes| sha256(&bytes) != *indexed).unwrap_or(true),
            None => true,
        })
        .cloned()
        .collect();

    // A route node references the method that handles it.
    let mut statement = db.prepare(
        "SELECT r.id, r.name, r.file_path, m.qualified_name
           FROM nodes r
           LEFT JOIN edges e ON e.source = r.id AND e.kind = 'references'
           LEFT JOIN nodes m ON m.id = e.target AND m.kind IN ('method', 'function')
          WHERE r.kind = 'route'
          ORDER BY r.id, m.qualified_name IS NULL",
    )?;
    let mut routes: BTreeMap<String, Route> = BTreeMap::new();
    for row in statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?))
    })? {
        let (id, name, file, handler) = row?;
        let file = file.replace('\\', "/");
        if routes.contains_key(&id) || stale.contains(&file) || !project.files.contains(&file) {
            continue;
        }
        let Some((method, path)) = name.split_once(' ') else { continue };
        routes.insert(
            id,
            Route {
                method: method.to_ascii_uppercase(),
                path: path.to_string(),
                handler: handler.map(|h| h.replace("::", ".")).unwrap_or_default(),
                file,
                source: "codegraph".to_string(),
            },
        );
    }
    Ok(Index { routes: routes.into_values().collect(), stale })
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().fold(String::with_capacity(64), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_routes_and_detects_stale_files() {
        let root = std::env::temp_dir().join(format!("melopita-codegraph-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join(".codegraph")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.controller.ts"), "indexed").unwrap();
        fs::write(root.join("src/b.controller.ts"), "changed after indexing").unwrap();
        fs::write(root.join("src/new.ts"), "never indexed").unwrap();
        let db = Connection::open(root.join(".codegraph/codegraph.db")).unwrap();
        db.execute_batch(&format!(
            "CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL);
             CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT);
             CREATE TABLE edges (source TEXT, target TEXT, kind TEXT);
             INSERT INTO files VALUES ('src/a.controller.ts', '{}'), ('src/b.controller.ts', 'old');
             INSERT INTO nodes VALUES
               ('r1', 'route', 'GET /a/:id', 'GET:/a/:id', 'src/a.controller.ts'),
               ('m1', 'method', 'find', 'AController::find', 'src/a.controller.ts'),
               ('r2', 'route', 'POST /b', 'POST:/b', 'src/b.controller.ts');
             INSERT INTO edges VALUES ('r1', 'm1', 'references');",
            sha256(b"indexed")
        ))
        .unwrap();
        drop(db);

        let project = Project::load(&root).unwrap();
        let index = load(&root, &project).unwrap().unwrap();
        assert_eq!(index.stale.iter().map(String::as_str).collect::<Vec<_>>(), ["src/b.controller.ts", "src/new.ts"]);
        assert_eq!(index.routes.len(), 1);
        assert_eq!(index.routes[0].key(), "GET /a/:id");
        assert_eq!(index.routes[0].handler, "AController.find");
        fs::remove_dir_all(&root).unwrap();
    }
}
