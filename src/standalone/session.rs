use crate::terminal::write_line;
use serde_json::json;
use std::{
    env, fs,
    io::{self, Read, Write},
    net::TcpStream,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, ExitCode, Stdio},
    time::Duration,
};

/// A named auto-reset event that wakes the idle shell when a job is ready.
/// Waiting on it costs no CPU, unlike checking for a flag file.
pub(super) struct Event(*mut std::ffi::c_void);

// SAFETY: an event handle may be used and closed from any thread.
unsafe impl Send for Event {}
// SAFETY: kernel events support concurrent signaling and waits. The last
// owner closes the handle only after both threads have stopped using it.
unsafe impl Sync for Event {}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateEventW(
        attributes: *const std::ffi::c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> *mut std::ffi::c_void;
    fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> *mut std::ffi::c_void;
    fn SetEvent(event: *mut std::ffi::c_void) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
    fn WaitForMultipleObjects(
        count: u32,
        handles: *const *mut std::ffi::c_void,
        all: i32,
        ms: u32,
    ) -> u32;
    fn ReadConsoleInputW(
        input: *mut std::ffi::c_void,
        record: *mut [u32; 5],
        count: u32,
        read: *mut u32,
    ) -> i32;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
}

const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 0x102;
const ERROR_ALREADY_EXISTS: i32 = 183;

fn event_name(nonce: &str) -> Vec<u16> {
    format!(r"Local\melopita-{nonce}")
        .encode_utf16()
        .chain([0])
        .collect()
}

impl Event {
    pub(super) fn wakeup() -> io::Result<Self> {
        // SAFETY: unnamed auto-reset event, initially unsignaled.
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, std::ptr::null()) };
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }

    fn create(nonce: &str) -> io::Result<Self> {
        let name = event_name(nonce);
        // SAFETY: the name is NUL-terminated and outlives the call.
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let event = Self(handle);
        if io::Error::last_os_error().raw_os_error() == Some(ERROR_ALREADY_EXISTS) {
            return Err(io::Error::other("terminal session event already exists"));
        }
        Ok(event)
    }

    fn open(nonce: &str) -> io::Result<Self> {
        let name = event_name(nonce);
        // SAFETY: the name is NUL-terminated and outlives the call.
        let handle = unsafe { OpenEventW(SYNCHRONIZE, 0, name.as_ptr()) };
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }

    pub(super) fn set(&self) -> io::Result<()> {
        // SAFETY: the handle is valid until drop.
        if unsafe { SetEvent(self.0) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

impl Drop for Event {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and closed once.
        unsafe { CloseHandle(self.0) };
    }
}

struct Files {
    dir: PathBuf,
    nonce: String,
}

impl Files {
    fn create() -> io::Result<Self> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
        let nonce = format!("{:032x}", u128::from_be_bytes(bytes));
        let dir = env::temp_dir().join(format!("melopita-{nonce}"));
        fs::create_dir(&dir)?;
        Ok(Self { dir, nonce })
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        for file in [
            "start.cmd",
            "start.ps1",
            "job.cmd",
            "job.ps1",
            "probe",
            "waiter",
        ] {
            let _ = fs::remove_file(self.dir.join(file));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

pub(crate) fn wait() -> ExitCode {
    let (Some(pid), Ok(nonce)) = (
        env::var("MELOPITA_HOST_PID").ok().and_then(|s| s.parse().ok()),
        env::var("MELOPITA_FRAME_ID"),
    ) else {
        return ExitCode::FAILURE;
    };
    let Ok(go) = Event::open(&nonce) else {
        return ExitCode::FAILURE;
    };
    // SAFETY: only request permission to wait for the host to exit.
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return ExitCode::FAILURE;
    }
    // SAFETY: OpenProcess returned a new handle owned by this process.
    let host = unsafe { OwnedHandle::from_raw_handle(handle) };
    if env::var_os("MELOPITA_EXTRA_TAB").is_some()
        && let Some(dir) = env::var_os("MELOPITA_SESSION_DIR")
    {
        // Only this particular child is expected while cmd is idle.
        let _ = fs::write(
            PathBuf::from(dir).join("waiter"),
            std::process::id().to_string(),
        );
    }
    let handles = [go.0, host.as_raw_handle()];
    // SAFETY: both handles outlive the wait. Only a job signal denotes success.
    if unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, u32::MAX) } == WAIT_OBJECT_0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

pub(crate) fn done(code: &str) -> ExitCode {
    let (Ok(id), Ok(code)) = (env::var("MELOPITA_FRAME_ID"), code.parse::<i32>()) else {
        return ExitCode::FAILURE;
    };
    print!("\x1e{id}:{code}\x1f");
    if io::stdout().flush().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

pub(super) struct Session {
    child: Child,
    reader: io::PipeReader,
    prefix: Vec<u8>,
    cmd: bool,
    go: Event,
    probe: Option<Event>,
    files: Files,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(super) enum Ready {
    Request,
    Closed,
    Input,
    Timeout,
}

impl Session {
    pub fn start(shell: &str, program: &Path, extra: bool) -> io::Result<Self> {
        let files = Files::create()?;
        let go = Event::create(&files.nonce)?;
        let cmd = shell == "cmd";
        let probe = if extra && !cmd {
            Event::create(&format!("{}-probe", files.nonce)).ok()
        } else {
            None
        };
        let mut child = Command::new(program);
        // Only extra tabs can expire. Never inherit another tab's probe flag.
        if extra && (cmd || probe.is_some()) {
            child.env("MELOPITA_EXTRA_TAB", "1");
        } else {
            child.env_remove("MELOPITA_EXTRA_TAB");
        }
        if cmd {
            fs::write(
                files.dir.join("start.cmd"),
                include_str!("start.cmd")
                    .lines()
                    .collect::<Vec<_>>()
                    .join("\r\n")
                    + "\r\n",
            )?;
            child
                .args(["/d", "/q", "/s", "/c"])
                .raw_arg(r#"""%MELOPITA_SESSION_DIR%\start.cmd"""#);
        } else {
            let path = files.dir.join("start.ps1");
            fs::write(
                &path,
                concat!(
                    "\u{feff}",
                    include_str!("failure-status.ps1"),
                    "\n",
                    include_str!("start.ps1")
                ),
            )?;
            child
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "RemoteSigned",
                    "-File",
                ])
                .arg(path);
        }
        let (reader, writer) = io::pipe()?;
        let child = child
            .env("MELOPITA_SESSION_DIR", &files.dir)
            .env("MELOPITA_HOST_PID", std::process::id().to_string())
            .env("MELOPITA_FRAME_ID", &files.nonce)
            .env("MELOPITA_HOST_BINARY", env::current_exe()?)
            .stdin(Stdio::inherit())
            .stdout(writer.try_clone()?)
            .stderr(writer)
            .spawn()?;
        let prefix = format!("\x1e{}:", files.nonce).into_bytes();
        let mut session = Self {
            child,
            reader,
            prefix,
            cmd,
            go,
            probe,
            files,
        };
        let (_, closed) = session.read_result(None)?;
        if closed {
            return Err(io::Error::other("shell exited before it was ready"));
        }
        Ok(session)
    }

    pub(super) fn safe_to_close(&self) -> bool {
        let pid = self.child.id();
        if self.cmd {
            return fs::read_to_string(self.files.dir.join("waiter"))
                .ok()
                .and_then(|s| s.parse().ok())
                .is_some_and(|waiter| super::processes::idle(pid, Some(waiter)));
        }
        // Thread jobs run inside PowerShell. Require a fresh acknowledgement
        // from the same runspace, then check the process tree before closing.
        let Some(probe) = &self.probe else {
            return false;
        };
        let mut bytes = [0; 16];
        if getrandom::fill(&mut bytes).is_err() {
            return false;
        }
        let token = format!("{:032x}", u128::from_be_bytes(bytes));
        let Ok(reply) = Event::create(&token) else {
            return false;
        };
        if fs::write(self.files.dir.join("probe"), token).is_err() || probe.set().is_err() {
            return false;
        }
        // SAFETY: the unique response event outlives this bounded wait.
        let status = unsafe { WaitForMultipleObjects(1, &reply.0, 0, 1500) };
        status == WAIT_OBJECT_0 && super::processes::idle(pid, None)
    }

    pub(super) fn wait_idle(
        &self,
        wake: &Event,
        console: bool,
        timeout: Option<Duration>,
    ) -> io::Result<Ready> {
        let stdin = io::stdin();
        let handles = [wake.0, self.child.as_raw_handle(), stdin.as_raw_handle()];
        let count = if console { 3 } else { 2 };
        let ms = timeout.map_or(u32::MAX, |t| {
            t.as_millis().min(u128::from(u32::MAX - 1)) as u32
        });
        // SAFETY: the session, wake event and console stay alive for the entire wait.
        match unsafe { WaitForMultipleObjects(count, handles.as_ptr(), 0, ms) } {
            WAIT_OBJECT_0 => Ok(Ready::Request),
            1 => Ok(Ready::Closed),
            2 => Ok(Ready::Input),
            WAIT_TIMEOUT => Ok(Ready::Timeout),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub fn execute(
        &mut self,
        command: &str,
        stream: Option<&mut TcpStream>,
    ) -> io::Result<(i32, bool)> {
        let (name, script) = if self.cmd {
            (
                "job.cmd",
                command.replace("\r\n", "\n").replace('\n', "\r\n") + "\r\n",
            )
        } else {
            // Capture status inside the submitted script, before Out-Default or the prompt resets it.
            (
                "job.ps1",
                format!(
                    "\u{feff}{command}\n$global:melopitaJobStatus = if ($?) {{ 0 }} else {{ Get-MelopitaFailureStatus $LASTEXITCODE $MyInvocation.MyCommand.ScriptBlock }}\n"
                ),
            )
        };
        let job = self.files.dir.join(name);
        fs::write(&job, script)?;
        self.go.set()?;
        let result = self.read_result(stream);
        let _ = fs::remove_file(job);
        result
    }

    fn read_result(&mut self, mut stream: Option<&mut TcpStream>) -> io::Result<(i32, bool)> {
        let mut pending = Vec::new();
        let mut block = [0; 8192];
        let mut console = io::stdout().lock();
        loop {
            let count = self.reader.read(&mut block)?;
            pending.extend_from_slice(&block[..count]);
            let marker = pending
                .windows(self.prefix.len())
                .position(|s| s == self.prefix);
            let safe = marker.unwrap_or_else(|| {
                if count == 0 {
                    return pending.len();
                }
                // A frame or UTF-8 character may be split across two pipe reads.
                let tail = pending
                    .iter()
                    .rposition(|&b| b == 30)
                    .filter(|&i| self.prefix.starts_with(&pending[i..]))
                    .unwrap_or(pending.len());
                match std::str::from_utf8(&pending[..tail]) {
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    _ => tail,
                }
            });
            if safe > 0 {
                let bytes = &pending[..safe];
                console.write_all(bytes)?;
                console.flush()?;
                if let Some(client) = stream.as_mut()
                    && write_line(client, &json!({"output":String::from_utf8_lossy(bytes)}))
                        .is_err()
                {
                    stream = None;
                }
                pending.drain(..safe);
            }
            if marker.is_some()
                && let Some(end) = pending.iter().position(|&b| b == 31)
            {
                let code = std::str::from_utf8(&pending[self.prefix.len()..end])
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .ok_or_else(|| io::Error::other("invalid shell exit status"))?;
                return Ok((code, false));
            }
            if count == 0 {
                return Ok((self.child.wait()?.code().unwrap_or(1), true));
            }
        }
    }
}

/// Focus, resize and key-up records also signal the console handle. Only
/// discard one such record when _kbhit found no key for the line editor.
pub(super) fn discard_notification() -> io::Result<()> {
    let mut record = [0u32; 5];
    let mut read = 0;
    // SAFETY: INPUT_RECORD is a WORD, padding and a 16-byte DWORD-aligned union.
    if unsafe { ReadConsoleInputW(io::stdin().as_raw_handle(), &mut record, 1, &mut read) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_probe_requires_an_idle_runspace_and_no_children() {
        let program = PathBuf::from(env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let mut shell = Session::start("powershell", &program, true).unwrap();
        let run = |shell: &mut Session, command| {
            assert_eq!(shell.execute(command, None).unwrap(), (0, false));
        };
        run(
            &mut shell,
            "if ($melopitaWaitHandles -isnot [Threading.WaitHandle[]] \
                -or $melopitaWaitHandles.Length -ne 3) { throw 'invalid probe handles' }",
        );
        // Let Windows PowerShell initialize its job providers before timing
        // the first idle probe. A cold Get-Job can exceed the probe deadline.
        run(
            &mut shell,
            "$null = Microsoft.PowerShell.Core\\Get-Job -ErrorAction Stop",
        );
        assert!(shell.safe_to_close());
        run(&mut shell, "$keep=789; $task=Start-Job { Start-Sleep 30 }");
        assert!(!shell.safe_to_close());
        run(&mut shell, "$task | Stop-Job; $task | Remove-Job");
        run(
            &mut shell,
            "$child=Start-Process powershell.exe '-NoProfile -Command Start-Sleep 30' -PassThru -WindowStyle Hidden",
        );
        assert!(!shell.safe_to_close());
        run(&mut shell, "$child.Kill(); $child.WaitForExit()");
        assert!(shell.safe_to_close());
        run(&mut shell, "if ($keep -ne 789) { throw 'lost state' }");
        shell.probe = None;
        assert!(!shell.safe_to_close());
    }
}
