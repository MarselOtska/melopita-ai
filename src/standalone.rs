use crate::terminal::Agent;
use std::{io, path::Path};
#[cfg(not(windows))]
use {crate::terminal::Reader, serde_json::Value};

#[cfg(not(windows))]
pub fn submit(_: &Path, _: Agent, _: Option<&str>, _: &str) -> io::Result<(Reader, Value)> {
    Err(io::Error::other("standalone tabs require Windows Terminal"))
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::{done, host, idle, shell, submit, wait};
