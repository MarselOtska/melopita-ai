//! The Claude Code plugin that shows edits while they are being written. It
//! goes in the user's skills folder, which Claude Code loads by itself. A
//! version without plugin support ignores it and edits are replayed as before.
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

const NAME: &str = "ide-live-use";
const LEGACY: &str = "melopita-live";
const FILES: [(&str, &str); 3] = [
    (
        ".claude-plugin/plugin.json",
        include_str!("../../plugins/claude-code/.claude-plugin/plugin.json"),
    ),
    (
        "hooks/hooks.json",
        include_str!("../../plugins/claude-code/hooks/hooks.json"),
    ),
    (
        "hooks/register.ts",
        include_str!("../../plugins/claude-code/hooks/register.ts"),
    ),
];
const CLI: &str = "hooks/cli.ts";
/// Fingerprint of the files as Melopita wrote them, to recognize later edits.
const MARK: &str = ".melopita";

#[derive(Clone, Copy, PartialEq)]
pub(super) enum State {
    Missing,
    Outdated,
    Current,
    Custom,
}

impl State {
    /// A copy the user changed is theirs: leave it alone and do not ask again.
    pub fn ready(self) -> bool {
        matches!(self, Self::Current | Self::Custom)
    }
}

fn contents() -> io::Result<Vec<(&'static str, String)>> {
    let cli = serde_json::to_string(&super::hooks::executable()?)?;
    Ok(FILES
        .iter()
        .map(|&(name, text)| (name, text.replace("\r\n", "\n")))
        .chain([(CLI, format!("export const cli = {cli}\n"))])
        .collect())
}

fn fingerprint<'a>(files: impl IntoIterator<Item = &'a str>) -> String {
    let mut hash = Sha256::new();
    for text in files {
        hash.update(Sha256::digest(text.as_bytes()));
    }
    format!("{:x}", hash.finalize())
}

pub(super) fn inspect(skills: &Path) -> io::Result<State> {
    Ok(locate(skills)?.1)
}

fn locate(skills: &Path) -> io::Result<(PathBuf, State)> {
    let dir = skills.join(NAME);
    let state = inspect_dir(&dir)?;
    if state != State::Missing {
        return Ok((dir, state));
    }
    let old = skills.join(LEGACY);
    match inspect_dir(&old)? {
        State::Missing => Ok((dir, State::Missing)),
        State::Custom => Ok((old, State::Custom)),
        State::Current | State::Outdated => Ok((old, State::Outdated)),
    }
}

fn inspect_dir(dir: &Path) -> io::Result<State> {
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(State::Missing),
        Err(e) => return Err(e),
        Ok(meta) if !meta.is_dir() => return Ok(State::Custom),
        Ok(_) => {}
    }
    for subdir in [".claude-plugin", "hooks"] {
        if !fs::symlink_metadata(dir.join(subdir)).is_ok_and(|m| m.is_dir()) {
            return Ok(State::Custom);
        }
    }
    let expected = contents()?;
    let mut found = Vec::new();
    for (name, _) in &expected {
        if !fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_file()) {
            return Ok(State::Custom);
        }
        match fs::read_to_string(dir.join(name)) {
            Ok(text) => found.push(text),
            Err(_) => return Ok(State::Custom),
        }
    }
    let marker = dir.join(MARK);
    if fs::symlink_metadata(&marker).is_ok_and(|m| !m.is_file()) {
        return Ok(State::Custom);
    }
    let mark = fs::read_to_string(marker).unwrap_or_default();
    Ok(if found.iter().eq(expected.iter().map(|(_, text)| text)) {
        State::Current
    } else if mark.trim() == fingerprint(found.iter().map(String::as_str)) {
        State::Outdated
    } else {
        State::Custom
    })
}

pub(super) fn install(skills: &Path) -> io::Result<State> {
    let (installed, before) = locate(skills)?;
    if before.ready() {
        return Ok(before);
    }
    let files = contents()?;
    let mark = fingerprint(files.iter().map(|(_, text)| text.as_str())) + "\n";
    let dir = skills.join(NAME);
    fs::create_dir_all(skills)?;
    if installed != dir {
        // Claude loads both folders automatically. Move the recognized copy
        // before refreshing its files so only one set of hooks is active.
        fs::rename(installed, &dir)?;
    }
    // A new folder appears complete. Open sessions reload an existing one, so
    // each of its files is replaced in one step.
    let staged = tempfile::Builder::new()
        .prefix(".melopita-setup-")
        .tempdir_in(skills)?;
    let target = if before == State::Missing {
        staged.path()
    } else {
        &dir
    };
    for (name, text) in files.iter().map(|(n, t)| (*n, t)).chain([(MARK, &mark)]) {
        let path = target.join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        let mut file = tempfile::NamedTempFile::new_in(staged.path())?;
        file.write_all(text.as_bytes())?;
        file.persist(path)?;
    }
    if before == State::Missing {
        fs::rename(staged.path(), &dir)?;
    }
    Ok(before)
}

#[test]
fn legacy_plugin_migrates_once_only_if_unmodified() {
    let temp = tempfile::tempdir().unwrap();
    let skills = temp.path();
    let old = skills.join(LEGACY);
    let new = skills.join(NAME);
    let mut files = contents().unwrap();
    files[0].1 = files[0].1.replace(NAME, LEGACY);
    for (name, text) in &files {
        let path = old.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    fs::write(
        old.join(MARK),
        fingerprint(files.iter().map(|(_, text)| text.as_str())),
    )
    .unwrap();
    assert!(inspect(skills).unwrap() == State::Outdated);
    assert!(old.exists() && !new.exists());

    let register = old.join("hooks/register.ts");
    let original = fs::read(&register).unwrap();
    fs::write(&register, "// customized").unwrap();
    assert!(install(skills).unwrap() == State::Custom);
    assert!(!new.exists());
    assert_eq!(fs::read_to_string(&register).unwrap(), "// customized");

    fs::write(register, original).unwrap();
    assert!(install(skills).unwrap() == State::Outdated);
    assert!(!old.exists());
    assert!(inspect(skills).unwrap() == State::Current);
    assert!(install(skills).unwrap() == State::Current);
    assert_eq!(fs::read_dir(skills).unwrap().count(), 1);
}

#[test]
fn an_unmodified_copy_from_another_release_is_updated() {
    let temp = tempfile::tempdir().unwrap();
    let skills = temp.path();
    assert!(install(skills).unwrap() == State::Missing);
    let dir = skills.join(NAME);
    let register = dir.join("hooks/register.ts");
    let current = fs::read_to_string(&register).unwrap();
    fs::write(&register, "// older release").unwrap();
    assert!(inspect(skills).unwrap() == State::Custom);
    let files: Vec<_> = contents()
        .unwrap()
        .iter()
        .map(|(name, _)| fs::read_to_string(dir.join(name)).unwrap())
        .collect();
    fs::write(
        dir.join(MARK),
        fingerprint(files.iter().map(String::as_str)),
    )
    .unwrap();
    assert!(install(skills).unwrap() == State::Outdated);
    assert_eq!(fs::read_to_string(&register).unwrap(), current);
    assert!(inspect(skills).unwrap() == State::Current);
}
