use std::{
    env,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy)]
pub(super) struct Agent {
    pub id: &'static str,
    pub name: &'static str,
    binary: &'static str,
}

pub(super) const DESKTOP: Agent = Agent {
    id: "antigravity",
    name: "Antigravity Desktop",
    binary: "antigravity",
};
pub(super) const IDE: Agent = Agent {
    id: "antigravity-ide",
    name: "Antigravity IDE",
    binary: "antigravity-ide",
};
// Gemini CLI uses a different hook format from Antigravity Desktop.
pub(super) const GEMINI: Agent = Agent {
    id: "gemini",
    name: "Gemini CLI",
    binary: "gemini",
};
pub(super) const AGENTS: [Agent; 3] = [
    Agent {
        id: "claude-code",
        name: "Claude Code",
        binary: "claude",
    },
    Agent {
        id: "codex",
        name: "Codex",
        binary: "codex",
    },
    DESKTOP,
];

#[cfg(target_os = "macos")]
const CLAUDE_APP: &str = "claude.app/Contents/MacOS";

#[cfg(target_os = "macos")]
fn subdirectories(path: &Path) -> impl Iterator<Item = PathBuf> + use<> {
    std::fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
}

/// Whether an executable ships inside a macOS app instead of a separate CLI.
pub(super) fn in_desktop_app(path: &Path) -> bool {
    cfg!(target_os = "macos")
        && path
            .ancestors()
            .any(|dir| dir.extension().is_some_and(|ext| ext == "app"))
}

impl Agent {
    pub fn report_installation(self, row_label: &str) {
        let found = self.discover();
        let label = found.as_ref().map(|p| format!("Found   {}", p.display()));
        crate::ui::row(
            row_label,
            label.as_deref().unwrap_or("Not found"),
            found.is_some(),
        );
    }

    pub fn at(self, path: &Path) -> Option<PathBuf> {
        #[cfg(windows)]
        let extensions = [".exe", ".cmd", ".bat", ".ps1"];
        #[cfg(not(windows))]
        let extensions = [""];
        let directory = path.is_dir();
        extensions.iter().find_map(|ext| {
            let name = format!("{}{ext}", self.binary);
            let candidate = if directory {
                path.join(name)
            } else {
                let filename = path.file_name()?.to_str()?;
                if !(if cfg!(windows) {
                    filename.eq_ignore_ascii_case(&name)
                } else {
                    filename == name
                }) {
                    return None;
                }
                path.to_owned()
            };
            let meta = candidate.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            if self.id == DESKTOP.id {
                // Older editor installs also shipped a launcher named antigravity.
                let dir = candidate.parent()?;
                let install = if dir.ends_with("bin") {
                    dir.parent().unwrap_or(dir)
                } else {
                    dir
                };
                if install.join("resources/app/product.json").is_file() {
                    return None;
                }
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            Some(candidate)
        })
    }

    pub fn discover(self) -> Option<PathBuf> {
        let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|p| p.is_absolute())
            .collect();
        if let Some(home) = env::home_dir() {
            dirs.extend([home.join(".local/bin"), home.join(".cargo/bin")]);
        }
        if self.id == DESKTOP.id || self.id == IDE.id {
            #[cfg(windows)]
            for base in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
                if let Some(path) = env::var_os(base) {
                    let mut path = PathBuf::from(path);
                    if base == "LOCALAPPDATA" {
                        path.push("Programs");
                    }
                    if self.id == DESKTOP.id {
                        dirs.push(path.join("antigravity"));
                    } else {
                        let exe = path.join("Antigravity IDE/Antigravity IDE.exe");
                        if exe.is_file() {
                            return Some(exe);
                        }
                        dirs.push(path.join("Antigravity IDE/bin"));
                    }
                }
            }
            #[cfg(target_os = "macos")]
            for apps in std::iter::once(PathBuf::from("/Applications"))
                .chain(env::home_dir().map(|p| p.join("Applications")))
            {
                let app = if self.id == IDE.id {
                    "Antigravity IDE"
                } else {
                    "Antigravity"
                };
                let exe = apps.join(format!("{app}.app/Contents/MacOS/{app}"));
                if self.id == DESKTOP.id
                    && apps
                        .join("Antigravity.app/Contents/Resources/app/product.json")
                        .is_file()
                {
                    continue;
                }
                if exe.is_file() {
                    return Some(exe);
                }
                dirs.push(apps.join(if self.id == IDE.id {
                    "Antigravity IDE.app/Contents/Resources/app/bin"
                } else {
                    "Antigravity.app/Contents/MacOS"
                }));
            }
        }
        #[cfg(windows)]
        if let Some(roaming) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(roaming).join("npm"));
        }
        #[cfg(unix)]
        dirs.extend(["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"].map(PathBuf::from));
        #[cfg(target_os = "macos")]
        if self.id == "codex" {
            for apps in std::iter::once(PathBuf::from("/Applications"))
                .chain(env::home_dir().map(|p| p.join("Applications")))
            {
                dirs.push(apps.join("Codex.app/Contents/Resources"));
                dirs.push(apps.join("ChatGPT.app/Contents/Resources/codex-cli/bin"));
            }
        }
        // Claude Desktop downloads its own Claude Code and leaves PATH unchanged.
        // The app also works without it, so look for the executable itself.
        #[cfg(target_os = "macos")]
        if self.id == "claude-code"
            && let Some(home) = env::home_dir()
        {
            let versions = home.join("Library/Application Support/Claude/claude-code");
            for version in subdirectories(&versions) {
                dirs.push(version.join(CLAUDE_APP));
                // Current releases add a folder for each build of a version.
                dirs.extend(subdirectories(&version).map(|build| build.join(CLAUDE_APP)));
            }
        }
        if let Some(path) = dirs.iter().find_map(|dir| self.at(dir)) {
            return Some(path);
        }
        #[cfg(windows)]
        if self.id == "codex" {
            // Same packaged CLI used by the VS Code integration. Its private bin
            // directory is usually absent from a standalone terminal's PATH.
            let ps = PathBuf::from(env::var_os("SystemRoot")?)
                .join("System32/WindowsPowerShell/v1.0/powershell.exe");
            let output = std::process::Command::new(ps).args(["-NoProfile", "-NonInteractive", "-Command",
                "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"])
                .output().ok()?;
            let location = std::str::from_utf8(&output.stdout).ok()?.trim();
            if output.status.success() && Path::new(location).is_absolute() {
                return self.at(&Path::new(location).join("app/resources"));
            }
        }
        None
    }
}
