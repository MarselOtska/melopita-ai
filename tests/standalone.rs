#![cfg(windows)]

use std::{
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
};

const CLI: &str = env!("CARGO_BIN_EXE_melopita");

struct Host {
    home: tempfile::TempDir,
    process: Child,
    root: PathBuf,
    shell: &'static str,
}

impl Host {
    fn start(shell: &'static str, program: &Path) -> Self {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("terminal workspace");
        fs::create_dir(&root).unwrap();
        let process = Command::new(CLI)
            .env("USERPROFILE", home.path())
            .args(["_terminal-host", shell, "codex"])
            .arg(program)
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut host = Self {
            home,
            process,
            root,
            shell,
        };
        let mut banner = String::new();
        BufReader::new(host.process.stdout.as_mut().unwrap())
            .read_line(&mut banner)
            .unwrap();
        assert!(banner.contains("Codex"), "host did not start: {banner}");
        host
    }

    fn run(&self, command: &str) -> Output {
        // The client has neither RTK nor Windows Terminal on PATH. It must
        // connect to the existing tab and preserve every byte of text output.
        Command::new(CLI)
            .env("USERPROFILE", self.home.path())
            .args(["run", "--agent", "codex", "--shell", self.shell, command])
            .current_dir(&self.root)
            .env("PATH", "")
            .output()
            .unwrap()
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = fs::remove_file(self.root.join("cargo.cmd"));
        let _ = fs::remove_dir(&self.root);
    }
}

#[test]
fn cmd_reuses_state_and_returns_full_output_without_rtk() {
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let mut host = Host::start("cmd", &system.join("cmd.exe"));
    assert!(host.run("set MELOPITA_EXAMPLE=retained").status.success());
    assert!(
        host.run(r#"if exist "%MELOPITA_SESSION_DIR%\waiter" exit /b 1"#)
            .status
            .success()
    );
    fs::write(host.root.join("cargo.cmd"), "@echo off\r\necho output %MELOPITA_EXAMPLE%\r\necho test result: ok. 1 passed; 0 failed\r\nexit /b 7\r\n").unwrap();
    let result = host.run("cargo test");
    assert_eq!(result.status.code(), Some(7));
    assert_eq!(
        result.stdout,
        b"output retained\r\ntest result: ok. 1 passed; 0 failed\r\n"
    );
    assert!(host.run("exit 0").status.success());
    assert!(host.process.wait().unwrap().success());
}

#[test]
fn powershell_reuses_variables_and_reports_native_status() {
    let system = PathBuf::from(env::var_os("SystemRoot").unwrap()).join("System32");
    let mut host = Host::start(
        "powershell",
        &system.join("WindowsPowerShell/v1.0/powershell.exe"),
    );
    let initial = host.run(
        "if ($env:MELOPITA_EXTRA_TAB -or $melopitaWaitHandles -isnot [Threading.WaitHandle[]] \
            -or $melopitaWaitHandles.Length -ne 2) { throw 'unexpected probe' }\n\
         $example = 'caffè'\n\
         function Get-Example { $example }\n\
         $start = $PWD.Path\n\
         Set-Location .. -ErrorAction Stop\n\
         $moved = $PWD.Path\n\
         if ($moved -eq $start) { throw 'directory did not change' }\n\
         [Console]::Write($PID)",
    );
    assert!(initial.status.success(), "{initial:?}");
    let resumed = host.run(
        "if ((Get-Example) -ne 'caffè') { throw 'lost function or variable' }\n\
         if ($PWD.Path -ne $moved) { throw 'lost working directory' }\n\
         [Console]::Write($PID)",
    );
    assert!(resumed.status.success(), "{resumed:?}");
    assert!(!initial.stdout.is_empty());
    assert_eq!(resumed.stdout, initial.stdout, "PowerShell process changed");
    let result = host.run("[Console]::Write($example); cmd.exe /d /c exit 7");
    assert_eq!(result.status.code(), Some(7));
    assert_eq!(result.stdout, "caffè".as_bytes());
    assert_eq!(host.run("[Console]::Write($LASTEXITCODE)").stdout, b"7");
    assert_eq!(
        host.run("cmd.exe /d /c exit 7; Write-Error example")
            .status
            .code(),
        Some(1)
    );
    assert_eq!(host.run("Write-Error example").status.code(), Some(1));
    assert!(host.run("[Environment]::Exit(0)").status.success());
    assert!(host.process.wait().unwrap().success());
}

#[test]
fn parallel_commands_open_further_tabs_and_wait_beyond_the_limit() {
    let cmd = PathBuf::from(env::var_os("SystemRoot").unwrap())
        .join("System32")
        .join("cmd.exe");
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("tabs workspace");
    fs::create_dir_all(home.path().join(".melopita")).unwrap();
    fs::create_dir(&root).unwrap();
    fs::write(
        home.path().join(".melopita/preferences.json"),
        r#"{"agentTerminals":2}"#,
    )
    .unwrap();
    // Closes the tabs even when an assertion fails, so no host outlives the test.
    struct Tabs(Vec<Child>);
    impl Drop for Tabs {
        fn drop(&mut self) {
            for host in &mut self.0 {
                let _ = host.kill();
                let _ = host.wait();
            }
        }
    }
    let mut tabs = Tabs(Vec::new());
    for slot in ["0", "1"] {
        let mut host = Command::new(CLI)
            .env("USERPROFILE", home.path())
            .args(["_terminal-host", "cmd", "codex"])
            .arg(&cmd)
            .arg(slot)
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut banner = Vec::new();
        let read = BufReader::new(host.stdout.as_mut().unwrap()).read_until(b'\n', &mut banner);
        tabs.0.push(host);
        read.unwrap();
        let banner = String::from_utf8_lossy(&banner);
        assert!(
            banner.contains("Codex"),
            "tab {slot} did not start: {banner}"
        );
    }
    // Without Windows Terminal on PATH the client can only use the running tabs.
    let run = |command: &str| {
        Command::new(CLI)
            .env("USERPROFILE", home.path())
            .env("PATH", "")
            .args(["run", "--agent", "codex", "--shell", "cmd", command])
            .current_dir(&root)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let pause = || std::thread::sleep(std::time::Duration::from_millis(700));
    let which = "ping -n 4 127.0.0.1 >nul & if defined MELOPITA_TAB (echo first) else (echo second)";
    assert!(run("set MELOPITA_TAB=first").wait().unwrap().success());
    let first = run(which);
    pause();
    let second = run(which);
    pause();
    let third = run("echo third").wait_with_output().unwrap();
    let (first, second) = (
        first.wait_with_output().unwrap(),
        second.wait_with_output().unwrap(),
    );
    assert_eq!(first.stdout, b"first\r\n");
    assert_eq!(second.stdout, b"second\r\n");
    assert!(third.status.success());
    assert_eq!(third.stdout, b"third\r\n");
    assert!(
        String::from_utf8_lossy(&third.stderr).contains("waiting for a free tab"),
        "{}",
        String::from_utf8_lossy(&third.stderr)
    );
    drop(tabs);
}
