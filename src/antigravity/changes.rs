use super::activity::Stamp;
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
};

#[derive(Serialize)]
struct ChangedFile {
    id: u64,
    path: String,
    #[serde(skip)]
    absolute: PathBuf,
    #[serde(skip)]
    stamp: Stamp,
}

#[derive(Serialize)]
struct Group {
    id: String,
    title: String,
    files: VecDeque<ChangedFile>,
}

#[derive(Default)]
pub(super) struct Changes {
    revision: u64,
    groups: VecDeque<Group>,
}

impl Changes {
    pub fn record(
        &mut self,
        id: &str,
        title: Option<&str>,
        file: &Path,
        label: String,
        stamp: Stamp,
    ) {
        let previous = self.groups.iter().position(|g| g.id == id);
        let mut group = previous
            .and_then(|i| self.groups.remove(i))
            .unwrap_or_else(|| Group {
                id: id.into(),
                title: format!(
                    "Changes to {}",
                    file.file_name().unwrap_or_default().to_string_lossy()
                ),
                files: VecDeque::new(),
            });
        if let Some(title) = title.filter(|t| !t.is_empty()) {
            group.title = title.into();
        }
        self.revision += 1;
        if let Some(entry) = group.files.iter_mut().find(|f| f.absolute == file) {
            entry.stamp = stamp;
        } else {
            group.files.push_back(ChangedFile {
                id: self.revision,
                path: label,
                absolute: file.into(),
                stamp,
            });
            if group.files.len() > 512 {
                group.files.pop_front();
            }
        }
        self.groups.push_front(group);
        self.groups.truncate(64);
    }

    pub fn remove_preview(&mut self, path: &Path, stamp: Stamp) {
        for group in &mut self.groups {
            if group.id.starts_with("preview/") {
                group
                    .files
                    .retain(|file| file.absolute != path || file.stamp != stamp);
            }
        }
        self.groups.retain(|group| !group.files.is_empty());
    }

    pub fn snapshot(&self, after: Option<u64>) -> serde_json::Value {
        if after == Some(self.revision) {
            serde_json::json!({"revision":self.revision})
        } else {
            serde_json::json!({"revision":self.revision, "groups":self.groups})
        }
    }

    pub fn file(&self, id: u64) -> Option<&Path> {
        self.groups
            .iter()
            .flat_map(|g| &g.files)
            .find(|f| f.id == id)
            .map(|f| f.absolute.as_path())
    }

    pub fn group_files(&self, id: &str) -> Option<impl Iterator<Item = &Path>> {
        let group = self.groups.iter().find(|g| g.id == id)?;
        Some(group.files.iter().map(|f| f.absolute.as_path()))
    }
}
