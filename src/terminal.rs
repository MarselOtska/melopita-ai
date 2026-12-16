use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, BufReader, Write},
    net::{Shutdown, TcpStream},
    sync::Mutex,
    time::Duration,
};

pub const PREFIX: &[u8] = b"TERM ";
const START_TIMEOUT: Duration = Duration::from_secs(20);
/// Requests the listener holds at once, running or queued in the editor.
const MAX_JOBS: usize = 64;

pub(crate) fn write_line(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(value)?;
    writer.write_all(&bytes)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

/// Open terminal requests by id. The editor runs each agent's commands in a
/// limited number of tabs and queues the rest, so the bridge only relays.
#[derive(Default)]
pub struct Bridge(Mutex<HashMap<u64, TcpStream>>);

#[derive(Clone, Copy, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Agent {
    Codex,
    ClaudeCode,
    #[default]
    Generic,
}

impl Agent {
    pub(crate) fn detect(explicit: Option<&str>) -> Self {
        match explicit {
            Some("codex") => Self::Codex,
            Some("claude-code") => Self::ClaudeCode,
            _ if env::var_os("CLAUDECODE").is_some()
                || env::var_os("CLAUDE_CODE_SESSION_ID").is_some()
                || env::var_os("CLAUDE_CODE_ENTRYPOINT").is_some() =>
            {
                Self::ClaudeCode
            }
            _ if env::var_os("CODEX_THREAD_ID").is_some() => Self::Codex,
            _ => Self::Generic,
        }
    }

    pub(crate) fn session_ids(self) -> (Option<String>, Option<String>) {
        match self {
            Self::Codex => {
                let thread = env::var("CODEX_THREAD_ID").ok();
                match env::var("CODEX_SESSION_ID") {
                    Ok(session) => (Some(session), thread),
                    Err(_) => (thread, None), // Older clients expose only the thread.
                }
            }
            Self::ClaudeCode => (env::var("CLAUDE_CODE_SESSION_ID").ok(), None),
            Self::Generic => (env::var("MELOPITA_SESSION_ID").ok(), None),
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RunRequest {
    Named {
        agent: Agent,
        command: String,
        session_id: Option<String>,
    },
    Legacy(String),
}

impl Bridge {
    pub fn start(
        &self,
        id: u64,
        frame: &[u8],
        mut stream: TcpStream,
        editor: &mut impl Write,
    ) -> io::Result<()> {
        let (agent, command, session_id) = match serde_json::from_slice(frame) {
            Ok(RunRequest::Named {
                agent,
                command,
                session_id,
            }) => (agent, command, session_id),
            Ok(RunRequest::Legacy(command)) => (Agent::Generic, command, None),
            Err(_) => return write_line(&mut stream, &json!({"error":"Invalid terminal request"})),
        };
        if command.trim().is_empty() || command.len() > 65536 || command.contains('\0') {
            return write_line(&mut stream, &json!({"error":"Invalid terminal command"}));
        }
        let mut jobs = self.0.lock().unwrap();
        // The editor answers every request with an exit status or an error,
        // queued ones included, so each entry is removed in time.
        if jobs.len() >= MAX_JOBS {
            return write_line(&mut stream, &json!({"error":"Too many terminal requests"}));
        }
        jobs.insert(id, stream);
        editor.write_all(PREFIX)?;
        let mut job = json!({"request":id,"command":command,"agent":agent});
        if let Some(session) = session_id.filter(|s| !s.is_empty() && s.len() <= 256) {
            job["session_id"] = Value::String(session);
        }
        write_line(editor, &job)
    }

    // Called only for messages arriving from the extension's private stdin pipe.
    pub fn reply(&self, id: u64, message: &Value) {
        let mut jobs = self.0.lock().unwrap();
        let Some(stream) = jobs.get_mut(&id) else {
            return;
        };
        let finished = !message["error"].is_null() || !message["exit"].is_null();
        if write_line(stream, message).is_err() || finished {
            jobs.remove(&id);
        }
    }
}

fn run_local(shell: Option<&str>, command: &str) -> io::Result<i32> {
    use std::process::Command;
    #[cfg(windows)]
    let status = {
        use std::os::windows::process::CommandExt;
        let (name, path) = crate::standalone::shell(shell, command)?;
        let mut process = Command::new(path);
        if name == "cmd" {
            process
                .args(["/D", "/S", "/C"])
                .raw_arg(format!("\"{command}\""))
                .status()?
        } else {
            // A script file preserves quoting, Unicode and multiline commands on
            // both Windows PowerShell and pwsh, independently of argv size.
            let mut job = tempfile::Builder::new().suffix(".ps1").tempfile()?;
            writeln!(
                job,
                "\u{feff}{command}\nif (!$?) {{\n{}\nexit (Get-MelopitaFailureStatus $LASTEXITCODE $MyInvocation.MyCommand.ScriptBlock)\n}}",
                include_str!("standalone/failure-status.ps1")
            )?;
            let path = job.into_temp_path();
            process
                .args(["-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-File"])
                .arg(&path)
                .status()?
        }
    };
    #[cfg(not(windows))]
    let status = {
        if shell.is_some() {
            return Err(io::Error::other("--shell requires Windows"));
        }
        Command::new(env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()))
            .args(["-c", command])
            .status()?
    };
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Ok(128 + signal);
    }
    Ok(status.code().unwrap_or(1))
}

pub fn run(args: &[&str]) -> io::Result<i32> {
    let (&command, mut options) = args
        .split_last()
        .ok_or_else(|| io::Error::other("missing command"))?;
    if command.trim().is_empty()
        || command.starts_with("--")
        || command.len() > 65536
        || command.contains('\0')
    {
        return Err(io::Error::other(
            "expected one nonempty shell command (up to 64 KiB)",
        ));
    }
    let mut agent = None;
    let mut standalone = false;
    let mut shell = None;
    let mut raw = false;
    while !options.is_empty() {
        match options {
            ["--standalone", rest @ ..] => {
                standalone = true;
                options = rest;
            }
            ["--raw", rest @ ..] => {
                raw = true;
                options = rest;
            }
            ["--agent", name @ ("codex" | "claude-code"), rest @ ..] => {
                agent = Some(*name);
                options = rest;
            }
            ["--shell", name @ ("pwsh" | "powershell" | "cmd"), rest @ ..] => {
                shell = Some(*name);
                standalone = true;
                options = rest;
            }
            _ => return Err(io::Error::other("invalid run options; see melopita run --help")),
        }
    }
    if !crate::watch::Watch::Terminal.enabled()? {
        return run_local(shell, command);
    }
    let agent = Agent::detect(agent);
    let cwd = env::current_dir()?;
    let (mut reader, mut reply) = if standalone {
        crate::standalone::submit(&cwd, agent, shell, command)?
    } else {
        match crate::listener::connect(&cwd) {
            Ok(stream) => submit(stream, agent, command)?,
            #[cfg(windows)]
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                crate::standalone::submit(&cwd, agent, None, command)?
            }
            Err(error) => return Err(error),
        }
    };
    let mut out = crate::compact::Output::new(command, raw);
    loop {
        if let Some(error) = reply["error"].as_str() {
            return Err(io::Error::other(error.to_owned()));
        }
        if let Some(position) = reply["queued"].as_u64() {
            // The editor holds the command until one of the agent's tabs is free.
            eprintln!(
                "melopita run: every terminal tab of this agent is busy; queued at position {position}"
            );
        } else if let Some(data) = reply["output"].as_str() {
            out.chunk(data)?;
        } else if let Some(code) = reply["exit"].as_i64().and_then(|n| i32::try_from(n).ok()) {
            out.finish()?;
            return Ok(code);
        } else if reply["started"] != true {
            return Err(io::Error::other("Invalid terminal response"));
        }
        reply = next_reply(&mut reader)?;
    }
}

pub(crate) type Reader = BufReader<TcpStream>;

/// Sends one command and reads the first answer: started, queued or an error.
pub(crate) fn submit(
    mut stream: TcpStream,
    agent: Agent,
    command: &str,
) -> io::Result<(Reader, Value)> {
    stream.set_read_timeout(Some(START_TIMEOUT))?;
    stream.write_all(PREFIX)?;
    let mut job = json!({"command":command,"agent":agent});
    if agent != Agent::Generic
        && let (Some(session), _) = agent.session_ids()
    {
        job["session_id"] = Value::String(session);
    }
    write_line(&mut stream, &job)?;
    stream.shutdown(Shutdown::Write)?;
    let mut reader = BufReader::new(stream);
    let reply = next_reply(&mut reader)?;
    if reply["started"] == true || reply["queued"].is_u64() {
        // Only the first acknowledgement has a deadline. On macOS a fast
        // command can close the socket before setsockopt, leaving the exit
        // frame readable even though clearing the timeout returns EINVAL.
        if let Err(error) = reader.get_ref().set_read_timeout(None)
            && !(cfg!(target_os = "macos") && error.kind() == io::ErrorKind::InvalidInput)
        {
            return Err(error);
        }
    }
    Ok((reader, reply))
}

fn next_reply(reader: &mut Reader) -> io::Result<Value> {
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Err(io::Error::other(
            "Terminal connection closed without an exit status",
        ));
    }
    Ok(serde_json::from_str(&line)?)
}
