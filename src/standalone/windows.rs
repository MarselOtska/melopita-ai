use super::*;
use crate::{
    compact::executable,
    listener,
    terminal::{PREFIX, write_line},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    env, fs,
    io::{IsTerminal, Write},
    net::TcpStream,
    path::PathBuf,
    process::{Command, ExitCode},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

#[path = "processes.rs"]
mod processes;
#[path = "session.rs"]
mod session;
pub(crate) use session::{done, wait};

pub(crate) fn idle(pid: &str) -> ExitCode {
    if pid
        .parse::<u32>()
        .is_ok_and(|pid| pid != 0 && processes::idle(pid, None))
    {
        println!("idle");
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn agent_info(agent: Agent) -> (&'static str, &'static str, &'static str) {
    match agent {
        Agent::Codex => ("codex", "Codex", "#4285F4"),
        Agent::ClaudeCode => ("claude-code", "Claude Code", "#D97757"),
        Agent::Generic => ("generic", "Agent", "#868686"),
    }
}

pub(crate) fn shell(name: Option<&str>, command: &str) -> io::Result<(&'static str, PathBuf)> {
    let system = PathBuf::from(
        env::var_os("SystemRoot").ok_or_else(|| io::Error::other("missing SystemRoot"))?,
    )
    .join("System32");
    let batch = command
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_matches(['\'', '"'])
        .to_ascii_lowercase();
    let pwsh = executable("pwsh.exe");
    let default = if batch.ends_with(".bat") || batch.ends_with(".cmd") {
        "cmd"
    } else if pwsh.is_some() {
        "pwsh"
    } else {
        "powershell"
    };
    let (name, path) = match name.unwrap_or(default) {
        "cmd" => ("cmd", system.join("cmd.exe")),
        "powershell" => (
            "powershell",
            system.join("WindowsPowerShell/v1.0/powershell.exe"),
        ),
        "pwsh" => (
            "pwsh",
            pwsh.ok_or_else(|| io::Error::other("PowerShell 7 (pwsh.exe) is missing from PATH"))?,
        ),
        _ => return Err(io::Error::other("unknown terminal shell")),
    };
    if !path.is_file() {
        return Err(io::Error::other(format!(
            "shell not found: {}",
            path.display()
        )));
    }
    Ok((name, path))
}

/// The host answers this to a second caller while it runs a command.
const BUSY: &str = "Terminal tab is busy";
const DEFAULT_TABS: usize = 3;
const MAX_TABS: usize = 8;

fn preferences() -> Option<serde_json::Value> {
    let path = env::home_dir()?.join(".melopita/preferences.json");
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).ok(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(json!({})),
        Err(_) => None,
    }
}

/// Tabs each agent may use per project and shell, like the editor setting.
fn tab_limit() -> usize {
    preferences()
        .and_then(|prefs| prefs["agentTerminals"].as_u64())
        .map_or(DEFAULT_TABS, |n| {
            usize::try_from(n).unwrap_or(MAX_TABS).clamp(1, MAX_TABS)
        })
}

fn idle_limit(slot: usize, manual: bool, prefs: Option<&serde_json::Value>) -> Option<Duration> {
    if slot == 0 || manual {
        return None;
    }
    // Never close a tab on a partial or unreadable preferences file.
    let minutes = match prefs?.as_object()?.get("terminalIdleMinutes") {
        None => 5,
        Some(value) => value.as_u64()?.max(3),
    };
    Some(Duration::from_secs(minutes.saturating_mul(60)))
}

/// The registration file of a tab and the Windows Terminal window of its
/// project. The first tab keeps the name earlier versions used.
fn address(root: &Path, agent: Agent, shell: &str, slot: usize) -> io::Result<(PathBuf, String)> {
    let registry = env::home_dir()
        .ok_or_else(|| io::Error::other("missing home directory"))?
        .join(".melopita/terminals");
    let hash_file = listener::entry(&registry, &root.canonicalize()?);
    let hash = hash_file.file_stem().unwrap().to_string_lossy();
    let id = agent_info(agent).0;
    let name = match slot {
        0 => format!("{hash}-{id}-{shell}.json"),
        n => format!("{hash}-{id}-{shell}-{}.json", n + 1),
    };
    Ok((registry.join(name), format!("melopita-{}", &hash[..16])))
}

/// Sends the command to the first free tab of the agent. Commands run one
/// after another reach the first tab and its shell state. When every open tab
/// is busy the next one opens, and beyond the limit the command waits.
pub(crate) fn submit(
    cwd: &Path,
    agent: Agent,
    requested: Option<&str>,
    command: &str,
) -> io::Result<(crate::terminal::Reader, serde_json::Value)> {
    let root = project_root(cwd);
    let (shell, program) = shell(requested, command)?;
    let mut announced = false;
    loop {
        let mut closed = None;
        for slot in 0..tab_limit() {
            let (path, _) = address(root, agent, shell, slot)?;
            let Ok(stream) = listener::connect_at(&path) else {
                closed.get_or_insert(slot);
                continue;
            };
            let answer = crate::terminal::submit(stream, agent, command)?;
            if answer.1["error"] != BUSY {
                return Ok(answer);
            }
        }
        if let Some(slot) = closed {
            let stream = open(root, agent, shell, &program, slot)?;
            let answer = crate::terminal::submit(stream, agent, command)?;
            // Another caller may have taken the new tab first.
            if answer.1["error"] != BUSY {
                return Ok(answer);
            }
        }
        if !announced {
            eprintln!("melopita run: every terminal tab of this agent is busy; waiting for a free tab");
            announced = true;
        }
        thread::sleep(Duration::from_millis(300));
    }
}

fn project_root(cwd: &Path) -> &Path {
    let home = env::home_dir();
    let ancestors = || {
        cwd.ancestors()
            .take_while(|dir| Some(*dir) != home.as_deref())
    };
    ancestors()
        .find(|dir| {
            [".git", ".codex", ".claude", "AGENTS.md"]
                .iter()
                .any(|m| dir.join(m).exists())
        })
        .or_else(|| {
            ancestors().find(|dir| {
                ["Cargo.toml", "package.json"]
                    .iter()
                    .any(|m| dir.join(m).is_file())
            })
        })
        .unwrap_or(cwd)
}

/// Connects to the tab in `slot`, opening it in Windows Terminal when absent.
fn open(
    root: &Path,
    agent: Agent,
    shell: &str,
    program: &Path,
    slot: usize,
) -> io::Result<TcpStream> {
    let (path, window) = address(root, agent, shell, slot)?;
    if let Ok(stream) = listener::connect_at(&path) {
        return Ok(stream);
    }
    fs::create_dir_all(path.parent().unwrap())?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("launch"))?;
    // Windows may spend tens of seconds starting a newly installed executable.
    // No command has been submitted while the client is waiting for registration.
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut launched = false;
    loop {
        if let Ok(stream) = listener::connect_at(&path) {
            return Ok(stream);
        }
        if !launched {
            match lock.try_lock() {
                Ok(()) => {
                    if let Ok(stream) = listener::connect_at(&path) {
                        return Ok(stream);
                    }
                    let wt = executable("wt.exe").ok_or_else(|| {
                        io::Error::other("Windows Terminal (wt.exe) is missing from PATH")
                    })?;
                    let (id, label, color) = agent_info(agent);
                    let shell_label = match shell {
                        "powershell" => "PowerShell 5.1",
                        "pwsh" => "PowerShell 7",
                        _ => "cmd",
                    };
                    let title = match slot {
                        0 => format!("{label} {shell_label}"),
                        n => format!("{label} {shell_label} ({})", n + 1),
                    };
                    let mut child = Command::new(wt)
                        .args(["-w", &window, "new-tab", "-d"])
                        .arg(root)
                        .args([
                            "--title",
                            &title,
                            "--tabColor",
                            color,
                            "--suppressApplicationTitle",
                        ])
                        .arg(env::current_exe()?)
                        .args(["_terminal-host", shell, id])
                        .arg(program)
                        .arg(slot.to_string())
                        .spawn()?;
                    // Some Windows Terminal launchers forward to an existing process and exit immediately.
                    if let Some(status) = child.try_wait()?
                        && !status.success()
                    {
                        return Err(io::Error::other(format!(
                            "Windows Terminal failed to open the tab ({status})"
                        )));
                    }
                    launched = true;
                }
                Err(fs::TryLockError::WouldBlock) => (),
                Err(fs::TryLockError::Error(error)) => return Err(error),
            }
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Windows Terminal did not register the shell within two minutes; the command was not submitted",
            ));
        }
        thread::sleep(Duration::from_millis(80));
    }
}

#[derive(Deserialize)]
struct Request {
    agent: Agent,
    command: String,
}

pub(crate) fn host(shell: &str, agent: &str, program: &str, slot: &str) -> ExitCode {
    let result = slot
        .parse::<usize>()
        .ok()
        .filter(|&slot| slot < MAX_TABS)
        .ok_or_else(|| io::Error::other("invalid terminal tab"))
        .and_then(|slot| serve(shell, agent, Path::new(program), slot));
    if let Err(error) = result {
        eprintln!("Terminal session: {error}");
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

fn serve(shell: &str, id: &str, program: &Path, slot: usize) -> io::Result<()> {
    let agent = match id {
        "codex" => Agent::Codex,
        "claude-code" => Agent::ClaudeCode,
        "generic" => Agent::Generic,
        _ => return Err(io::Error::other("unknown terminal agent")),
    };
    let (path, _) = address(&env::current_dir()?, agent, shell, slot)?;
    let mut session = session::Session::start(shell, program, slot != 0)?;
    let registry = listener::register(path)?;
    let socket = registry.socket.try_clone()?;
    let key = registry.key;
    let busy = Arc::new(AtomicBool::new(false));
    let running = busy.clone();
    let wake = Arc::new(session::Event::wakeup()?);
    let signal = wake.clone();
    // A client that has completed the handshake must still receive its reply
    // if the idle deadline falls between authentication and claiming the tab.
    let admitting = Arc::new(Mutex::new(()));
    let accepting = admitting.clone();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for mut stream in socket.incoming().map_while(Result::ok) {
            let _guard = accepting.lock().unwrap();
            let Ok(frame) = listener::receive(&mut stream, &key) else {
                continue;
            };
            let request = frame
                .strip_prefix(PREFIX)
                .and_then(|b| serde_json::from_slice::<Request>(b).ok());
            let Some(request) = request.filter(|r| {
                r.agent == agent
                    && !r.command.trim().is_empty()
                    && r.command.len() <= 65536
                    && !r.command.contains('\0')
            }) else {
                let _ = write_line(&mut stream, &json!({"error":"Invalid terminal request"}));
                continue;
            };
            if running.swap(true, Ordering::AcqRel) {
                let _ = write_line(&mut stream, &json!({ "error": BUSY }));
                continue;
            }
            if write_line(&mut stream, &json!({"started":true})).is_err() {
                running.store(false, Ordering::Release);
                continue;
            }
            if tx.send((request.command, stream)).is_err() || signal.set().is_err() {
                break;
            }
        }
        drop(tx);
        let _ = signal.set();
    });
    println!(
        "{} · {} · {}",
        agent_info(agent).1,
        shell,
        env::current_dir()?.display()
    );
    let console = io::stdin().is_terminal();
    let mut manual = false;
    let mut idle_since = Instant::now();
    let mut limit = if slot == 0 {
        None
    } else {
        idle_limit(slot, manual, preferences().as_ref())
    };
    loop {
        let timeout = limit.map(|duration| duration.saturating_sub(idle_since.elapsed()));
        let (command, mut stream) = match session.wait_idle(&wake, console, timeout)? {
            session::Ready::Request => {
                let Ok((command, stream)) = rx.recv() else {
                    break;
                };
                println!("> {command}");
                (command, Some(stream))
            }
            session::Ready::Closed => break,
            session::Ready::Timeout => {
                limit = idle_limit(slot, manual, preferences().as_ref());
                if limit.is_none_or(|duration| idle_since.elapsed() < duration) {
                    continue;
                }
                if !session.safe_to_close() {
                    idle_since = Instant::now();
                    continue;
                }
                let _guard = admitting.lock().unwrap();
                if console && key_available() {
                    continue;
                }
                if !busy.swap(true, Ordering::AcqRel) {
                    break;
                }
                // A request owns the tab and will signal us after the acknowledgement.
                limit = None;
                continue;
            }
            session::Ready::Input => {
                if !key_available() {
                    session::discard_notification()?;
                    continue;
                }
                manual = true;
                let guard = admitting.lock().unwrap();
                if busy.swap(true, Ordering::AcqRel) {
                    continue;
                }
                drop(guard);
                print!("> ");
                io::stdout().flush()?;
                let mut line = String::new();
                if io::stdin().read_line(&mut line)? == 0 {
                    break;
                }
                (line, None)
            }
        };
        let (code, closed) = session.execute(&command, stream.as_mut())?;
        // Release before sending completion so a sequential caller can immediately reuse the tab.
        busy.store(false, Ordering::Release);
        if let Some(client) = stream.as_mut() {
            let _ = write_line(client, &json!({"exit":code}));
        }
        println!("\n[exit {code}]");
        if closed {
            break;
        }
        idle_since = Instant::now();
        if slot != 0 && !manual {
            limit = idle_limit(slot, manual, preferences().as_ref());
        } else {
            limit = None;
        }
    }
    Ok(())
}

fn key_available() -> bool {
    unsafe extern "C" {
        fn _kbhit() -> i32;
    }
    // The CRT only peeks at the console input queue, leaving the full line for read_line.
    unsafe { _kbhit() != 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_automatic_extra_tabs_expire() {
        let defaults = json!({});
        assert_eq!(idle_limit(0, false, Some(&defaults)), None);
        assert_eq!(idle_limit(1, true, Some(&defaults)), None);
        assert_eq!(idle_limit(1, false, None), None);
        assert_eq!(
            idle_limit(1, false, Some(&defaults)),
            Some(Duration::from_secs(300))
        );
        let configured = |n| idle_limit(1, false, Some(&json!({"terminalIdleMinutes": n})));
        assert_eq!(configured(json!(null)), None);
        assert_eq!(configured(json!(1)), Some(Duration::from_secs(180)));
        assert_eq!(configured(json!(10)), Some(Duration::from_secs(600)));
    }
}
