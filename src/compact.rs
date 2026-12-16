use std::{
    env,
    io::{self, Write},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
};

const LIMIT: usize = 1024 * 1024;

pub(crate) fn executable(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH")?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
}

fn filter(command: &str) -> Option<&'static str> {
    // A summary for the first stage of a pipeline could hide the actual result.
    if command.contains(['|', '&', ';', '>', '<', '\n', '\r', '`', '$', '(', ')']) {
        return None;
    }
    let mut args = command.split_whitespace();
    match (args.next()?, args.next()) {
        ("cargo", Some("test")) => Some("cargo-test"),
        ("go", Some("test")) => Some("go-test"),
        ("go", Some("build")) => Some("go-build"),
        ("git", Some("status")) => Some("git-status"),
        ("git", Some("diff")) => Some("git-diff"),
        ("git", Some("log")) => Some("git-log"),
        ("pytest", _) => Some("pytest"),
        ("tsc", _) => Some("tsc"),
        ("vitest", _) => Some("vitest"),
        ("mypy", _) => Some("mypy"),
        ("ruff", Some("check")) => Some("ruff-check"),
        ("ruff", Some("format")) => Some("ruff-format"),
        ("prettier", _) => Some("prettier"),
        ("fd", _) => Some("fd"),
        ("rg", _) => Some("rg"),
        _ => None,
    }
}

pub(crate) struct Output {
    tool: Option<(PathBuf, &'static str)>,
    buffer: Vec<u8>,
}

impl Output {
    pub fn new(command: &str, raw: bool) -> Self {
        let tool = if raw {
            None
        } else {
            filter(command).and_then(|name| {
                Some((
                    executable(if cfg!(windows) { "rtk.exe" } else { "rtk" })?,
                    name,
                ))
            })
        };
        Self {
            tool,
            buffer: Vec::new(),
        }
    }

    pub fn chunk(&mut self, data: &str) -> io::Result<()> {
        if self.tool.is_some() && self.buffer.len() + data.len() <= LIMIT {
            self.buffer.extend_from_slice(data.as_bytes());
            return Ok(());
        }
        self.tool = None;
        self.finish()?;
        let mut stdout = io::stdout().lock();
        stdout.write_all(data.as_bytes())?;
        stdout.flush()
    }

    pub fn finish(&mut self) -> io::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        let original = std::mem::take(&mut self.buffer);
        let summary = self.tool.take().and_then(|(tool, name)| {
            let mut child = Command::new(tool)
                .args(["pipe", "--filter", name])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .ok()?;
            let mut input = child.stdin.take()?;
            let result = thread::scope(|scope| {
                let bytes = &original;
                let sender = scope.spawn(move || input.write_all(bytes));
                let output = child.wait_with_output().ok()?;
                sender.join().ok()?.ok()?;
                Some(output)
            })?;
            let mut filtered = result.stdout;
            if !result.status.success() || filtered.is_empty() || filtered.len() >= original.len() {
                return None;
            }
            if original.ends_with(b"\n") && !filtered.ends_with(b"\n") {
                filtered.push(b'\n');
            }
            Some(filtered)
        });
        let mut stdout = io::stdout().lock();
        stdout.write_all(summary.as_deref().unwrap_or(&original))?;
        stdout.flush()
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        // Preserve partial diagnostics if the terminal disconnects mid-command.
        self.tool = None;
        let _ = self.finish();
    }
}
