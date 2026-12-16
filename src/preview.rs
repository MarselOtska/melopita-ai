use crate::listener;
use serde::Serialize;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, BufWriter, Write},
    path::Path,
};

#[derive(Serialize)]
struct Preview<'a> {
    version: u8,
    agent: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    kind: &'static str,
    reason: &'static str,
    path: &'a Path,
    // Inclusive, one-based. None opens the file without marking lines.
    lines: Option<[usize; 2]>,
    #[serde(flatten)]
    subagent: crate::hook::SubagentFields,
}

fn range(args: &[&str]) -> io::Result<Option<[usize; 2]>> {
    let invalid = || io::Error::other("expected FIRST LAST (positive, inclusive line numbers)");
    match args {
        [] => Ok(None),
        [first, last] => {
            let first = first.parse::<usize>().map_err(|_| invalid())?;
            let last = last.parse::<usize>().map_err(|_| invalid())?;
            if first == 0 || last < first {
                return Err(invalid());
            }
            Ok(Some([first, last]))
        }
        _ => Err(invalid()),
    }
}

pub fn run(read: bool, argument: &str, args: &[&str]) -> io::Result<()> {
    let requested = range(args)?;
    let cwd = env::current_dir()?;
    let file = cwd.join(Path::new(argument));
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular file"));
    }
    let lines = if read {
        let [first, last] = requested.unwrap_or([1, usize::MAX]);
        let input = BufReader::new(fs::File::open(&file)?);
        let mut out = BufWriter::new(io::stdout().lock());
        let mut shown = None;
        for (i, line) in input.lines().enumerate().take(last).skip(first - 1) {
            let number = i + 1;
            writeln!(out, "{number}:{}", line?)?;
            shown = Some([first, number]);
        }
        out.flush()?;
        shown
    } else {
        requested
    };
    let panel_error = if crate::antigravity::selected() {
        crate::antigravity::preview(&file, lines, !read).err()
    } else {
        None
    };
    let editor = if crate::watch::Watch::VsCode.enabled()? {
        listener::connect(&cwd).ok()
    } else {
        None
    };
    if let Some(error) = panel_error
        && (error.kind() != io::ErrorKind::NotFound || editor.is_none())
    {
        return Err(error);
    }
    if let Some(stream) = editor {
        use crate::terminal::Agent;
        let explicit = env::var("MELOPITA_AGENT")
            .ok()
            .filter(|name| crate::hook::valid_agent(name));
        let agent = match explicit.as_deref() {
            Some("codex") => Agent::Codex,
            Some("claude-code") => Agent::ClaudeCode,
            Some(_) => Agent::Generic,
            None => Agent::detect(None),
        };
        let (session_id, thread_id) = agent.session_ids();
        // A Claude Code subagent runs with its parent's session id.
        let verb = if read { "read" } else { "preview" };
        let subagent = match (agent, &session_id) {
            (Agent::ClaudeCode, Some(session)) => {
                crate::claude::running_subagent(&cwd, session, &[verb, argument])
                    .map(Into::into)
                    .unwrap_or_default()
            }
            _ => Default::default(),
        };
        listener::send_frame(
            stream,
            &Preview {
                version: 1,
                agent: match agent {
                    Agent::Codex => "codex",
                    Agent::ClaudeCode => "claude-code",
                    Agent::Generic => explicit.as_deref().unwrap_or("generic"),
                },
                session_id,
                thread_id,
                kind: "preview",
                reason: if read { "read" } else { "beforeEdit" },
                path: &file,
                lines,
                subagent,
            },
        );
    }
    Ok(())
}
