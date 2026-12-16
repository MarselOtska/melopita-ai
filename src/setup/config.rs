use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

pub(super) fn update(
    path: &Path,
    merge: impl FnOnce(&mut Value) -> io::Result<bool>,
) -> io::Result<bool> {
    // Keep symlinked dotfiles linked to their original configuration.
    let target = match fs::symlink_metadata(path) {
        Ok(_) => fs::canonicalize(path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => path.to_owned(),
        Err(e) => return Err(e),
    };
    let parent = target.parent().unwrap();
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(parent.join(".melopita-setup.lock"))?;
    lock.lock()?;
    let original = read_optional(&target)?;
    let mut config = parse(original.as_deref())?;
    if !merge(&mut config)? {
        return Ok(false);
    }
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut file, &config)?;
    writeln!(file)?;
    if original.is_some() {
        file.as_file()
            .set_permissions(fs::metadata(&target)?.permissions())?;
    }
    file.as_file().sync_all()?;
    if read_optional(&target)? != original {
        return Err(io::Error::other(
            "configuration changed during setup; retry",
        ));
    }
    file.persist(&target)?;
    Ok(true)
}

pub(super) fn parse(bytes: Option<&[u8]>) -> io::Result<Value> {
    match bytes {
        Some(bytes) => Ok(serde_json::from_slice(
            bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
        )?),
        None => Ok(json!({})),
    }
}

pub(super) fn read(path: &Path) -> io::Result<Value> {
    parse(read_optional(path)?.as_deref())
}

pub(super) fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
