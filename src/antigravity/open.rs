use std::{
    fmt::Write as _,
    io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// Open only a file selected from the project's recorded changes.
pub(super) fn file(editor: &str, path: &Path) -> io::Result<()> {
    open_uri(&file_uri(editor, path)?)
}

/// Dispatch a group together so the editor can open a tab for each document.
/// A desktop with only a URI handler still supports the individual open action.
pub(super) fn files(editor: &str, paths: &[PathBuf]) -> usize {
    if paths.is_empty() {
        return 0;
    }
    if let Ok(mut command) = group_command(editor) {
        #[cfg(windows)]
        for path in paths {
            if let Some(raw) = path.to_str() {
                command.arg(windows_editor_path(raw));
            } else {
                command.arg(path);
            }
        }
        #[cfg(not(windows))]
        command.args(paths);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        if command.spawn().is_ok() {
            return 0;
        }
        #[cfg(not(windows))]
        if command.status().is_ok_and(|status| status.success()) {
            return 0;
        }
    }
    paths
        .iter()
        .filter(|path| file(editor, path).is_err())
        .count()
}

#[cfg(windows)]
fn group_command(editor: &str) -> io::Result<Command> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    #[link(name = "shlwapi")]
    unsafe extern "system" {
        fn AssocQueryStringW(
            flags: u32,
            kind: u32,
            association: *const u16,
            verb: *const u16,
            output: *mut u16,
            length: *mut u32,
        ) -> i32;
    }
    let scheme: Vec<_> = editor.encode_utf16().chain(Some(0)).collect();
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    // ASSOCF_IS_PROTOCOL + ASSOCSTR_EXECUTABLE resolves the same installation
    // as the single-file URL handler, even when its CLI is absent from PATH.
    let result = unsafe {
        AssocQueryStringW(
            0x1000,
            2,
            scheme.as_ptr(),
            std::ptr::null(),
            buffer.as_mut_ptr(),
            &mut length,
        )
    };
    if result != 0 || length < 2 {
        return Err(io::Error::other("editor executable unavailable"));
    }
    Ok(Command::new(OsString::from_wide(
        &buffer[..length as usize - 1],
    )))
}

#[cfg(target_os = "macos")]
fn group_command(editor: &str) -> io::Result<Command> {
    let mut command = Command::new("open");
    command.args([
        "-a",
        if editor == "vscode" {
            "Visual Studio Code"
        } else {
            "Antigravity IDE"
        },
    ]);
    Ok(command)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn group_command(editor: &str) -> io::Result<Command> {
    Ok(Command::new(if editor == "vscode" {
        "code"
    } else {
        "antigravity-ide"
    }))
}

fn file_uri(editor: &str, path: &Path) -> io::Result<String> {
    let scheme = match editor {
        "vscode" => "vscode",
        "antigravity-ide" => "antigravity-ide",
        _ => return Err(io::Error::other("unknown editor")),
    };
    let raw = path
        .to_str()
        .ok_or_else(|| io::Error::other("invalid file name"))?;
    #[cfg(windows)]
    let normalized = windows_editor_path(raw).replace('\\', "/");
    #[cfg(windows)]
    let raw = normalized.as_str();
    let mut uri = format!("{scheme}://file");
    if !raw.starts_with('/') {
        uri.push('/');
    }
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || b"/:-._~".contains(&b) {
            uri.push(b as char);
        } else {
            write!(uri, "%{b:02X}").unwrap();
        }
    }
    Ok(uri)
}

#[cfg(windows)]
fn windows_editor_path(raw: &str) -> String {
    if let Some(tail) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{tail}")
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(raw).to_owned()
    }
}

#[cfg(windows)]
fn open_uri(uri: &str) -> io::Result<()> {
    use std::ptr::null;
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            window: isize,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> isize;
    }
    let text: Vec<_> = uri.encode_utf16().chain(Some(0)).collect();
    // The string stays alive until ShellExecuteW returns. Null uses the default verb.
    let result = unsafe { ShellExecuteW(0, null(), text.as_ptr(), null(), null(), 1) };
    if result <= 32 {
        Err(io::Error::other("could not open editor"))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn open_uri(uri: &str) -> io::Result<()> {
    use std::process::{Command, Stdio};
    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let status = Command::new(program)
        .arg(uri)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("could not open editor"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn editor_arguments_accept_canonical_drive_and_network_paths() {
        assert_eq!(windows_editor_path(r"\\?\C:\a b.txt"), r"C:\a b.txt");
        assert_eq!(
            windows_editor_path(r"\\?\UNC\server\share\a #.txt"),
            r"\\server\share\a #.txt"
        );
    }

    #[test]
    fn editor_actions_encode_the_same_file_for_distinct_handlers() {
        let file = Path::new("/project/a #1% ☾.rs");
        for editor in ["antigravity-ide", "vscode"] {
            assert_eq!(
                file_uri(editor, file).unwrap(),
                format!("{editor}://file/project/a%20%231%25%20%E2%98%BE.rs")
            );
        }
        assert!(file_uri("other", file).is_err());
    }
}
