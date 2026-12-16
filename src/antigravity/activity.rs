use super::{Preview, gemini};
use crate::terminal::Agent;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

const FILE_LIMIT: u64 = 256 * 1024;
const HISTORY: usize = 12;
const WATCH_LIFETIME: Duration = Duration::from_secs(300);
// File systems record modification times with a coarse clock. A write in the
// same tick as the snapshot keeps the old time, so recent files are compared
// by content and older ones only when their size or time changes.
const TIMESTAMP_SLACK: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
}

impl Stamp {
    fn of(metadata: &fs::Metadata) -> Self {
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        }
    }

    fn settled(&self) -> bool {
        self.modified
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age > TIMESTAMP_SLACK)
    }
}

struct Watch {
    path: PathBuf,
    old: String,
    stamp: Stamp,
    agent: Agent,
    started: Instant,
    group: String,
}

struct GeminiSnapshot {
    event: gemini::Event,
    before: Option<String>,
}

pub(super) struct Activity {
    roots: Vec<PathBuf>,
    seq: u64,
    history: VecDeque<Arc<Value>>,
    pending: VecDeque<Watch>,
    gemini_edits: VecDeque<GeminiSnapshot>,
    pub(super) changes: super::changes::Changes,
}

impl Activity {
    pub fn new(roots: Vec<PathBuf>) -> Self {
        Self {
            roots,
            seq: 0,
            history: VecDeque::with_capacity(HISTORY),
            pending: VecDeque::new(),
            gemini_edits: VecDeque::new(),
            changes: Default::default(),
        }
    }

    fn text(&self, path: &Path) -> io::Result<(String, Stamp)> {
        let canonical = path.canonicalize()?;
        if self.root_for(&canonical).is_none() {
            return Err(io::Error::other(
                "file is outside the configured workspace or is not a regular file",
            ));
        }
        let mut file = fs::File::open(canonical)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other(
                "file is outside the configured workspace or is not a regular file",
            ));
        }
        if metadata.len() > FILE_LIMIT {
            return Err(io::Error::other(
                "preview supports text files up to 256 KiB",
            ));
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        (&mut file).take(FILE_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > FILE_LIMIT || bytes.contains(&0) {
            return Err(io::Error::other(
                "preview supports text files up to 256 KiB",
            ));
        }
        let mut text = String::from_utf8(bytes).map_err(io::Error::other)?;
        if text.contains('\r') {
            text = text.replace("\r\n", "\n");
        }
        Ok((text, Stamp::of(&metadata)))
    }

    fn root_for(&self, path: &Path) -> Option<&PathBuf> {
        self.roots
            .iter()
            .filter(|root| path.starts_with(root))
            .max_by_key(|root| root.components().count())
    }

    fn label(&self, path: &Path) -> io::Result<PathBuf> {
        let root = self
            .root_for(path)
            .ok_or_else(|| io::Error::other("file outside project"))?;
        let relative = path.strip_prefix(root).unwrap();
        Ok(if self.roots.len() > 1 {
            root.file_name()
                .map(Path::new)
                .unwrap_or(root)
                .join(relative)
        } else {
            relative.to_owned()
        })
    }

    pub fn record(&mut self, group: &str, title: Option<&str>, path: &Path) -> io::Result<()> {
        let path = path.canonicalize()?;
        let label = self.label(&path)?;
        let metadata = path.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other("expected a file"));
        }
        let stamp = Stamp::of(&metadata);
        if !group.starts_with("preview/") {
            self.changes.remove_preview(&path, stamp);
        }
        self.changes.record(
            group,
            title,
            &path,
            label.to_string_lossy().into_owned(),
            stamp,
        );
        Ok(())
    }

    pub fn confirm(&mut self, group: &str, title: Option<&str>, path: &Path) -> io::Result<()> {
        self.refresh();
        let path = path.canonicalize()?;
        self.record(group, title, &path)?;
        self.pending.retain(|watch| watch.path != path);
        Ok(())
    }

    pub fn recorded_file(&self, id: u64) -> Option<PathBuf> {
        self.available_file(self.changes.file(id)?)
    }

    pub fn recorded_group(&self, id: &str) -> Option<(Vec<PathBuf>, usize)> {
        let mut files = Vec::new();
        let mut missing = 0;
        for path in self.changes.group_files(id)? {
            match self.available_file(path) {
                Some(path) => files.push(path),
                None => missing += 1,
            }
        }
        Some((files, missing))
    }

    fn available_file(&self, path: &Path) -> Option<PathBuf> {
        let path = path.canonicalize().ok()?;
        self.root_for(&path)?;
        path.is_file().then_some(path)
    }

    fn push(&mut self, path: &Path, agent: impl serde::Serialize, mut event: Value) {
        self.seq += 1;
        event["seq"] = self.seq.into();
        event["path"] = json!(self.label(path).expect("validated workspace path"));
        event["agent"] = json!(agent);
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(Arc::new(event));
    }

    pub fn accept(&mut self, event: Preview) -> io::Result<()> {
        self.refresh();
        let path = event.path.canonicalize()?;
        let (before, stamp) = self.text(&path)?;
        let kind = if event.editing { "preview" } else { "read" };
        self.push(
            &path,
            event.agent,
            json!({"kind":kind,"text":&before,"lines":event.lines}),
        );
        if event.editing {
            self.pending.retain(|watch| watch.path != path);
            if self.pending.len() == HISTORY {
                self.pending.pop_front();
            }
            self.pending.push_back(Watch {
                path,
                old: before,
                stamp,
                agent: event.agent,
                started: Instant::now(),
                group: format!(
                    "preview/{}",
                    event
                        .group
                        .unwrap_or_else(|| event.path.to_string_lossy().into_owned())
                ),
            });
        }
        Ok(())
    }

    pub(super) fn has_snapshot(&self, event: &gemini::Event) -> bool {
        self.gemini_edits.iter().any(|s| {
            s.event.conversation == event.conversation
                && s.event.call == event.call
                && s.event.path == event.path
        })
    }

    pub(super) fn gemini(&mut self, event: gemini::Event) -> io::Result<Option<Arc<Value>>> {
        use gemini::Phase;
        if self.root_for(&event.path).is_none() {
            return Err(io::Error::other("file is outside the configured workspace"));
        }
        let previous = self.gemini_edits.iter().position(|snapshot| {
            snapshot.event.conversation == event.conversation && snapshot.event.call == event.call
        });
        match event.phase {
            Phase::Read => {
                let (text, _) = self.text(&event.path)?;
                self.push(
                    &event.path,
                    "gemini",
                    json!({"kind":"read","text":text,"lines":event.lines}),
                );
            }
            Phase::Before if previous.is_none() => {
                let before = match self.text(&event.path) {
                    Ok((text, _)) => Some(text),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                    Err(error) => return Err(error),
                };
                if self.gemini_edits.len() == HISTORY {
                    self.gemini_edits.pop_front();
                }
                self.gemini_edits
                    .push_back(GeminiSnapshot { event, before });
            }
            Phase::After | Phase::Failed => {
                let Some(snapshot) = previous.and_then(|i| self.gemini_edits.remove(i)) else {
                    return Ok(None);
                };
                if matches!(event.phase, Phase::After) && snapshot.event.path == event.path {
                    let (text, _) = self.text(&event.path)?;
                    if snapshot.before.as_ref() != Some(&text) {
                        self.record(&format!("gemini/{}", event.conversation), None, &event.path)?;
                        self.push(
                            &event.path,
                            "gemini",
                            json!({"kind":"edit","before":snapshot.before.unwrap_or_default(),"text":text}),
                        );
                        return Ok(self.history.back().cloned());
                    }
                }
            }
            Phase::Before => {}
        }
        Ok(None)
    }

    /// Whether a file is waiting for an edit, so a waiting reader must keep checking.
    pub fn watching(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn refresh(&mut self) {
        for mut watch in std::mem::take(&mut self.pending) {
            if watch.started.elapsed() > WATCH_LIFETIME {
                continue;
            }
            // A metadata query is far cheaper than reading the whole file on every poll.
            let current = fs::metadata(&watch.path).map(|m| Stamp::of(&m));
            let unchanged = current
                .as_ref()
                .is_ok_and(|stamp| *stamp == watch.stamp && stamp.settled());
            if unchanged || current.is_err() {
                self.pending.push_back(watch);
                continue;
            }
            match self.text(&watch.path) {
                Ok((text, _)) if text != watch.old => {
                    let _ = self.record(&watch.group, None, &watch.path);
                    self.push(
                        &watch.path,
                        watch.agent,
                        json!({"kind":"edit","before":watch.old,"text":text}),
                    );
                }
                Ok((_, stamp)) => {
                    watch.stamp = stamp;
                    self.pending.push_back(watch);
                }
                Err(_) => self.pending.push_back(watch),
            }
        }
    }

    pub fn next(&mut self, after: u64) -> Option<Arc<Value>> {
        self.refresh();
        self.available(after)
    }

    pub fn available(&self, after: u64) -> Option<Arc<Value>> {
        if after == 0 {
            self.history.back().cloned()
        } else {
            self.history
                .iter()
                .find(|e| e["seq"].as_u64().is_some_and(|seq| seq > after))
                .cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opening_a_group_resolves_only_its_distinct_available_files() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().canonicalize().unwrap();
        let mut activity = Activity::new(vec![root.clone()]);
        for (group, name) in [
            ("one", "a"),
            ("one", "b"),
            ("one", "a"),
            ("two", "c"),
            ("one", "d"),
        ] {
            let path = root.join(name);
            fs::write(&path, "change").unwrap();
            activity.record(group, None, &path).unwrap();
        }
        fs::remove_file(root.join("b")).unwrap();
        assert_eq!(
            activity.recorded_group("one"),
            Some((vec![root.join("a"), root.join("d")], 1))
        );
        assert_eq!(activity.recorded_group("unknown"), None);
    }
}
