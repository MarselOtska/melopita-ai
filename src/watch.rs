use crate::ui;
use std::{env, fs, io, path::PathBuf};

#[derive(Clone, Copy)]
pub enum Watch {
    Terminal,
    VsCode,
}

impl Watch {
    fn marker(self) -> io::Result<PathBuf> {
        let home = env::home_dir().ok_or_else(|| io::Error::other("missing home directory"))?;
        Ok(home.join(".melopita").join(match self {
            Self::Terminal => "terminal-watch.off",
            Self::VsCode => "vscode-watch.off",
        }))
    }

    pub fn enabled(self) -> io::Result<bool> {
        Ok(!self.marker()?.try_exists()?)
    }

    pub fn set(self, enabled: bool) -> io::Result<()> {
        let marker = self.marker()?;
        if enabled {
            match fs::remove_file(marker) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            }
        } else {
            fs::create_dir_all(marker.parent().unwrap())?;
            match fs::File::create_new(marker) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
                result => result.map(drop),
            }
        }
    }

    pub fn report(self) -> io::Result<()> {
        let label = match self {
            Self::Terminal => "Terminal watch",
            Self::VsCode => "VS Code watch",
        };
        let enabled = self.enabled()?;
        ui::row(label, if enabled { "On" } else { "Off" }, enabled);
        Ok(())
    }
}
