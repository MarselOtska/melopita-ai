use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    time::Duration,
};

const IO_TIMEOUT: Duration = Duration::from_millis(50);
const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;
/// How far back to look for the prompt of the current turn. A prompt carrying
/// a pasted screenshot can take several megabytes on its own.
const TRANSCRIPT_TAIL_BYTES: u64 = 32 * 1024 * 1024;
const TRANSCRIPT_BLOCK_BYTES: u64 = 256 * 1024;
const PROMPT_KEY: &[u8] = br#""promptId":""#;
const MAX_PROMPT_ID_BYTES: usize = 64;

pub(crate) fn valid_agent(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

#[derive(Deserialize)]
struct ToolHook {
    session_id: String,
    turn_id: Option<String>,
    transcript_path: Option<String>,
    cwd: String,
    hook_event_name: String,
    tool_use_id: Option<String>,
    tool_name: Option<String>,
    #[serde(default)]
    tool_input: Value,
    tool_response: Option<Value>,
    error: Option<Value>,
    /// Spawned Codex and Claude Code agents can identify themselves directly.
    agent_id: Option<String>,
    agent_type: Option<String>,
    session_title: Option<String>,
}

#[derive(Serialize)]
struct Event<'a> {
    version: u8,
    agent: Option<&'a str>,
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transcript_path: Option<String>,
    cwd: String,
    tool_use_id: String,
    phase: &'static str,
    action: &'static str,
    tool: String,
    input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
    #[serde(flatten)]
    subagent: SubagentFields,
}

/// Session and subagent starts and stops, so the editor can offer a session to
/// follow before it touches a file. The end of a turn ends its replays too.
#[derive(Serialize)]
struct Lifecycle<'a> {
    version: u8,
    agent: Option<&'a str>,
    kind: &'static str,
    phase: &'static str,
    session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_title: Option<String>,
    #[serde(flatten)]
    subagent: SubagentFields,
}

#[derive(Default, Serialize)]
pub(crate) struct SubagentFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_title: Option<String>,
}

impl From<crate::claude::Subagent> for SubagentFields {
    fn from(agent: crate::claude::Subagent) -> Self {
        Self {
            agent_id: Some(agent.id),
            agent_type: agent.kind,
            agent_title: agent.title,
        }
    }
}

enum Forward<'a> {
    Tool(Event<'a>),
    Lifecycle(Lifecycle<'a>),
}

impl ToolHook {
    fn subagent(&mut self, agent: Option<&str>) -> SubagentFields {
        let Some(id) = self
            .agent_id
            .take()
            .filter(|id| crate::claude::valid_id(id))
        else {
            return SubagentFields::default();
        };
        let kind = self.agent_type.take().map(crate::claude::short);
        // Claude Code records the task description next to the subagent transcript.
        let described = match (agent, self.transcript_path.as_deref()) {
            (Some("claude-code"), Some(path)) => {
                crate::claude::describe(&crate::claude::session_dir(Path::new(path)), &id)
            }
            _ => crate::claude::Subagent::default(),
        };
        SubagentFields {
            agent_id: Some(id),
            agent_type: kind.or(described.kind),
            agent_title: described.title,
        }
    }

    fn normalize(mut self, agent: Option<&str>) -> Option<Forward<'_>> {
        let lifecycle = match self.hook_event_name.as_str() {
            "SessionStart" => Some("sessionStart"),
            "SessionEnd" => Some("sessionEnd"),
            "SubagentStart" => Some("subagentStart"),
            "SubagentStop" => Some("subagentStop"),
            "Stop" => Some("turnEnd"),
            _ => None,
        };
        if let Some(phase) = lifecycle {
            let subagent = self.subagent(agent);
            if phase.starts_with("subagent") && subagent.agent_id.is_none() {
                return None;
            }
            return Some(Forward::Lifecycle(Lifecycle {
                version: 1,
                agent,
                kind: "lifecycle",
                phase,
                session_id: self.session_id,
                turn_id: self.turn_id,
                cwd: self.cwd,
                session_title: self.session_title.map(crate::claude::short),
                subagent,
            }));
        }
        let phase = match self.hook_event_name.as_str() {
            "PreToolUse" => "started",
            "PostToolUse" => "finished",
            "PostToolUseFailure" => "failed",
            _ => return None,
        };
        let tool_name = self.tool_name.take()?;
        let tool_use_id = self.tool_use_id.take()?;
        let action = match tool_name.as_str() {
            "Read" => "read",
            "Edit" | "Write" | "apply_patch" => "edit",
            "Bash" | "PowerShell" => "command",
            _ => "tool",
        };
        let subagent = self.subagent(agent);
        // Claude Code sends no turn id, so the editor would make one group per
        // edit. The transcript ties every row of a turn to the prompt that began it.
        let turn_id = self.turn_id.or_else(|| {
            if action != "edit" {
                return None;
            }
            last_prompt_id(Path::new(self.transcript_path.as_deref()?))
        });
        // The editor reads how the turn ended from the transcript of the thread
        // that made the edit: Codex for attribution, Claude Code to notice an
        // interruption or the end of a session opened in another project.
        let transcript_path = match (agent, &subagent.agent_id) {
            (Some("codex"), None) | (Some("claude-code"), None) => self.transcript_path,
            (Some("claude-code"), Some(id)) => self.transcript_path.and_then(|path| {
                let path = crate::claude::subagent_transcript(Path::new(&path), id);
                path.is_file().then(|| path.to_str().map(str::to_owned))?
            }),
            _ => None,
        };
        Some(Forward::Tool(Event {
            version: 1,
            agent,
            session_id: self.session_id,
            turn_id,
            transcript_path,
            cwd: self.cwd,
            tool_use_id,
            phase,
            action,
            tool: tool_name,
            input: self.tool_input,
            output: self.tool_response,
            error: self.error,
            subagent,
        }))
    }
}

/// The `promptId` of the last transcript row that has one, read backwards in
/// blocks from the end of the file. Each block is followed by the start of the
/// block after it, so that a key split between the two is still found.
fn last_prompt_id(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut end = file.metadata().ok()?.len();
    let floor = end.saturating_sub(TRANSCRIPT_TAIL_BYTES);
    let mut carry = Vec::new();
    while end > floor {
        let start = end.saturating_sub(TRANSCRIPT_BLOCK_BYTES).max(floor);
        let mut block = vec![0; usize::try_from(end - start).ok()?];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(&mut block).ok()?;
        block.extend_from_slice(&carry);
        if let Some(id) = last_prompt_id_in(&block) {
            return Some(id);
        }
        block.truncate(PROMPT_KEY.len() + MAX_PROMPT_ID_BYTES + 1);
        carry = block;
        end = start;
    }
    None
}

/// A quote inside a JSON string is escaped, so the unescaped key can only be a
/// real object key. Only rows of user turns carry it.
fn last_prompt_id_in(bytes: &[u8]) -> Option<String> {
    let mut end = bytes.len();
    while let Some(at) = bytes[..end]
        .windows(PROMPT_KEY.len())
        .rposition(|window| window == PROMPT_KEY)
    {
        let value = &bytes[at + PROMPT_KEY.len()..];
        let id = value
            .iter()
            .take(MAX_PROMPT_ID_BYTES + 1)
            .position(|&byte| byte == b'"')
            .map(|close| &value[..close])
            .filter(|id| {
                !id.is_empty()
                    && id
                        .iter()
                        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
            });
        if let Some(id) = id {
            return String::from_utf8(id.to_vec()).ok();
        }
        end = at;
    }
    None
}

pub fn forward(port: Option<u16>, agent: Option<&str>) {
    let mut bytes = Vec::new();
    if io::stdin()
        .lock()
        .take(MAX_INPUT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > MAX_INPUT_BYTES
    {
        return;
    }
    let Ok(hook) = serde_json::from_slice::<ToolHook>(&bytes) else {
        return;
    };
    let Some(event) = hook.normalize(agent) else {
        return;
    };
    let cwd = match &event {
        Forward::Tool(event) => &event.cwd,
        Forward::Lifecycle(event) => &event.cwd,
    };
    if port.is_none()
        && let Forward::Tool(edit) = &event
        && edit.phase == "finished"
        && edit.error.is_none()
        && edit.output.as_ref().and_then(|v| v["success"].as_bool()) != Some(false)
    {
        let group = format!(
            "{}/{}",
            edit.subagent.agent_id.as_ref().unwrap_or(&edit.session_id),
            edit.turn_id.as_ref().unwrap_or(&edit.tool_use_id)
        );
        if edit.action == "edit" {
            for file in named_files(&edit.tool, &edit.input) {
                crate::antigravity::changed(Path::new(cwd), Path::new(file), &group, None);
            }
        }
    }
    let connections = match port {
        Some(port) => {
            TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), IO_TIMEOUT)
                .into_iter()
                .collect()
        }
        None => {
            // A session started in one project can read and edit files of another,
            // so every editor that owns one of those files receives the event.
            let files = match &event {
                Forward::Tool(event) => named_files(&event.tool, &event.input),
                Forward::Lifecycle(_) => Vec::new(),
            };
            let cwd = Path::new(cwd);
            let dirs = files
                .into_iter()
                .filter_map(|file| cwd.join(file).parent().map(Path::to_path_buf));
            crate::listener::connect_each(std::iter::once(cwd.to_path_buf()).chain(dirs))
        }
    };
    for stream in connections {
        match &event {
            Forward::Tool(event) => crate::listener::send_frame(stream, event),
            Forward::Lifecycle(event) => crate::listener::send_frame(stream, event),
        }
    }
}

/// The files a tool call names, as the agent wrote them: absolute or relative
/// to the session's working directory.
fn named_files<'a>(tool: &str, input: &'a Value) -> Vec<&'a str> {
    match tool {
        "Read" | "Edit" | "Write" => input["file_path"].as_str().into_iter().collect(),
        "apply_patch" => {
            let Some(patch) = input["command"].as_str() else {
                return Vec::new();
            };
            let mut files = Vec::new();
            let mut lines = patch.lines().peekable();
            while let Some(line) = lines.next() {
                if let Some(path) = line
                    .strip_prefix("*** Add File: ")
                    .or_else(|| line.strip_prefix("*** Update File: "))
                {
                    files.push(
                        lines
                            .peek()
                            .and_then(|l| l.strip_prefix("*** Move to: "))
                            .unwrap_or(path)
                            .trim(),
                    );
                }
            }
            files
        }
        _ => Vec::new(),
    }
}
