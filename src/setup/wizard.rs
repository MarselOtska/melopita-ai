use super::{
    Mode,
    discovery::{AGENTS, Agent, IDE},
    report_agents,
};
use crate::ui;
use console::{Key, Term};
use std::{
    io::{self, IsTerminal, Write},
    path::Path,
    process::ExitCode,
};

pub fn run(all: bool) -> ExitCode {
    ui::title("Guided setup");
    match choose(all) {
        Ok(agents) if !agents.is_empty() => report_agents(&agents, Mode::Install),
        Ok(_) => {
            ui::note("Setup skipped.");
            ExitCode::SUCCESS
        }
        Err(e) if e.kind() == io::ErrorKind::Interrupted => {
            ui::note("Setup cancelled.");
            ExitCode::SUCCESS
        }
        Err(e) => {
            ui::error(&e.to_string());
            ExitCode::FAILURE
        }
    }
}

fn choose(all: bool) -> io::Result<Vec<&'static str>> {
    if !all && !(io::stdin().is_terminal() && io::stdout().is_terminal()) {
        return Err(io::Error::other(
            "Open a terminal for guided setup, or use melopita init --all for all detected agents.",
        ));
    }
    ui::section("Agent discovery");
    let mut agents: Vec<_> = AGENTS
        .into_iter()
        .map(|agent| (agent, agent.discover()))
        .collect();
    for (agent, found) in &agents {
        let label = found
            .as_ref()
            .map(|p| format!("Found   {}", p.display()))
            .unwrap_or_else(|| "Not found".into());
        ui::row(agent.name, &label, found.is_some());
    }
    ui::section("Editor discovery");
    IDE.report_installation(IDE.name);
    if !all {
        for (agent, found) in &mut agents {
            if found.is_some() {
                continue;
            }
            loop {
                anstream::print!(
                    "\n  {} executable or bin folder (Enter to skip): ",
                    agent.name
                );
                io::stdout().flush()?;
                let mut line = String::new();
                if io::stdin().read_line(&mut line)? == 0 {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                let input = line.trim();
                if input.is_empty() {
                    break;
                }
                let path = Path::new(input.trim_matches('"').trim_matches('\''));
                if let Some(exe) = agent.at(path) {
                    ui::row(agent.name, &format!("Found   {}", exe.display()), true);
                    *found = Some(exe);
                    break;
                }
                ui::note("  Executable not found there. Try its full path or press Enter to skip.");
            }
        }
    }
    let found: Vec<_> = agents
        .into_iter()
        .filter_map(|(agent, path)| path.map(|_| agent))
        .collect();
    if found.is_empty() {
        ui::note("  No supported agents found.");
        return Ok(Vec::new());
    }
    if all {
        return Ok(found.iter().map(|a| a.id).collect());
    }
    select(&found, &Term::stdout())
}

fn select(agents: &[Agent], term: &Term) -> io::Result<Vec<&'static str>> {
    ui::section("Choose agents");
    ui::note("  ↑/↓ move   Space toggle   Enter confirm   Esc cancel");
    let mut selected = vec![true; agents.len()];
    let mut cursor = 0;
    let rows = agents.len() + 1;
    loop {
        for (index, label) in std::iter::once("All detected agents")
            .chain(agents.iter().map(|a| a.name))
            .enumerate()
        {
            let checked = if index == 0 {
                selected.iter().all(|&s| s)
            } else {
                selected[index - 1]
            };
            let dot = if checked { "●" } else { "○" };
            if index == cursor {
                anstream::println!("  \x1b[1;36m› {dot}  {label}\x1b[0m");
            } else {
                anstream::println!("    {dot}  {label}");
            }
        }
        io::stdout().flush()?;
        match term.read_key()? {
            Key::ArrowUp => cursor = (cursor + rows - 1) % rows,
            Key::ArrowDown => cursor = (cursor + 1) % rows,
            Key::Char(' ') if cursor == 0 => {
                let all = selected.iter().all(|&s| s);
                selected.fill(!all);
            }
            Key::Char(' ') => selected[cursor - 1] = !selected[cursor - 1],
            Key::Enter => {
                return Ok(agents
                    .iter()
                    .zip(selected)
                    .filter_map(|(agent, enabled)| enabled.then_some(agent.id))
                    .collect());
            }
            Key::Escape | Key::CtrlC => return Err(io::ErrorKind::Interrupted.into()),
            _ => {}
        }
        term.clear_last_lines(rows)?;
    }
}
