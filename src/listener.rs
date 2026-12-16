use getrandom::fill;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_millis(250);
const MAX_FRAME: u64 = 16 * 1024 * 1024;
const SELECTION: &[u8] = b"{\"kind\":\"selectionRequest\"}\n";
const EDITOR_TIMEOUT: Duration = Duration::from_secs(4);
type Mac256 = Hmac<Sha256>;

#[derive(Deserialize, Serialize)]
struct Endpoint {
    port: u16,
    key: [u8; 32],
}

fn registry() -> io::Result<PathBuf> {
    Ok(env::home_dir()
        .ok_or_else(|| io::Error::other("missing home directory"))?
        .join(".melopita")
        .join("listeners"))
}

pub(crate) fn entry(dir: &Path, root: &Path) -> PathBuf {
    let name = root.as_os_str().as_encoded_bytes();
    dir.join(format!("{:x}.json", Sha256::digest(name)))
}

fn random() -> io::Result<[u8; 32]> {
    let mut bytes = [0; 32];
    fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(bytes)
}

fn signature(key: &[u8; 32], role: u8, challenge: &[u8; 32]) -> Mac256 {
    let mut mac = Mac256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(&[role]);
    mac.update(challenge);
    mac
}

fn verify(stream: &mut TcpStream, mac: Mac256) -> io::Result<()> {
    let mut proof = [0; 32];
    stream.read_exact(&mut proof)?;
    mac.verify_slice(&proof)
        .map_err(|_| io::Error::other("incorrect listener credentials"))
}

fn timeouts(stream: &TcpStream) -> io::Result<()> {
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))
}

fn handshake(stream: &mut TcpStream, key: &[u8; 32]) -> io::Result<()> {
    timeouts(stream)?;
    let nonce = random()?;
    stream.write_all(&nonce)?;
    verify(stream, signature(key, b'S', &nonce))?;
    let mut challenge = [0; 32];
    stream.read_exact(&mut challenge)?;
    stream.write_all(&signature(key, b'C', &challenge).finalize().into_bytes())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Editor {
    VsCode,
    Antigravity,
}

impl Editor {
    fn endpoint(self, root: &Path) -> io::Result<PathBuf> {
        let dir = registry()?;
        Ok(match self {
            Self::VsCode => entry(&dir, root),
            Self::Antigravity => entry(&dir.join("antigravity-ide"), root),
        })
    }

    pub fn connect(self, root: &Path) -> io::Result<TcpStream> {
        connect_at(&self.endpoint(root)?)
    }
}

pub fn connect(cwd: &Path) -> io::Result<TcpStream> {
    for root in cwd.canonicalize()?.ancestors() {
        for editor in [Editor::VsCode, Editor::Antigravity] {
            if let Ok(stream) = editor.connect(root) {
                return Ok(stream);
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "no workspace listener",
    ))
}

/// One connection to each listener that owns any of `dirs`, chosen for every
/// directory as `connect` would choose it. A directory that does not exist yet
/// belongs to the workspace of its nearest existing ancestor.
pub fn connect_each(dirs: impl IntoIterator<Item = PathBuf>) -> Vec<TcpStream> {
    let mut chosen = std::collections::HashSet::new();
    let mut streams = Vec::new();
    for dir in dirs {
        let Some(dir) = dir.ancestors().find_map(|d| d.canonicalize().ok()) else {
            continue;
        };
        'dir: for root in dir.ancestors() {
            for editor in [Editor::VsCode, Editor::Antigravity] {
                let Ok(path) = editor.endpoint(root) else {
                    continue;
                };
                if chosen.contains(&path) {
                    break 'dir;
                }
                if let Ok(stream) = connect_at(&path) {
                    chosen.insert(path);
                    streams.push(stream);
                    break 'dir;
                }
            }
        }
    }
    streams
}

pub(crate) fn connect_at(path: &Path) -> io::Result<TcpStream> {
    let endpoint: Endpoint = serde_json::from_slice(&fs::read(path)?)?;
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, endpoint.port));
    let mut stream = TcpStream::connect_timeout(&address, TIMEOUT)?;
    handshake(&mut stream, &endpoint.key)?;
    Ok(stream)
}

pub(crate) struct Registered {
    pub socket: TcpListener,
    pub key: [u8; 32],
    path: PathBuf,
    _lock: fs::File,
}

impl Drop for Registered {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(crate) fn receive(stream: &mut TcpStream, key: &[u8; 32]) -> io::Result<Vec<u8>> {
    timeouts(stream)?;
    let mut challenge = [0; 32];
    stream.read_exact(&mut challenge)?;
    stream.write_all(&signature(key, b'S', &challenge).finalize().into_bytes())?;
    let nonce = random()?;
    stream.write_all(&nonce)?;
    verify(stream, signature(key, b'C', &nonce))?;
    let mut frame = Vec::new();
    stream.take(MAX_FRAME + 1).read_to_end(&mut frame)?;
    if frame.len() as u64 > MAX_FRAME
        || frame.last() != Some(&b'\n')
        || frame[..frame.len() - 1].contains(&b'\n')
    {
        return Err(io::Error::other("invalid event frame"));
    }
    Ok(frame)
}

pub fn send_frame(mut stream: TcpStream, event: &impl Serialize) {
    if stream
        .set_write_timeout(Some(Duration::from_millis(50)))
        .is_err()
    {
        return;
    }
    if let Ok(mut frame) = serde_json::to_vec(event) {
        frame.push(b'\n');
        let _ = stream.write_all(&frame);
    }
}

pub(crate) fn register(path: PathBuf) -> io::Result<Registered> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("missing listener directory"))?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("lock"))?;
    lock.try_lock().map_err(|e| {
        io::Error::other(format!(
            "workspace listener already active or unavailable ({e})"
        ))
    })?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let address = listener.local_addr()?;
    let endpoint = Endpoint {
        port: address.port(),
        key: random()?,
    };
    fs::write(&path, serde_json::to_vec(&endpoint)?)?;
    Ok(Registered {
        socket: listener,
        key: endpoint.key,
        path,
        _lock: lock,
    })
}

pub fn run() -> io::Result<()> {
    let root = env::current_dir()?.canonicalize()?;
    let editor = if env::var("MELOPITA_LISTENER_IDE").as_deref() == Ok("antigravity-ide") {
        Editor::Antigravity
    } else {
        Editor::VsCode
    };
    let server = register(editor.endpoint(&root)?)?;
    let mut gemini = crate::antigravity::gemini::EditorSnapshots::new(root);
    let address = server.socket.local_addr()?;
    let stopping = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&stopping);
    let (send, replies) = mpsc::channel();
    let terminal = Arc::new(crate::terminal::Bridge::default());
    let terminal_replies = Arc::clone(&terminal);
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let Ok(reply) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if let Some(id) = reply["terminal"].as_u64() {
                terminal_replies.reply(id, &reply);
            } else if reply["request"].is_u64() && send.send(reply).is_err() {
                break;
            }
        }
        stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(address);
    });
    {
        let mut output = io::stdout().lock();
        output.write_all(b"{\"ready\":true}\n")?;
        output.flush()?;
        let mut request = 0u64;
        for connection in server.socket.incoming() {
            let mut stream = connection?;
            if stopping.load(Ordering::Acquire) {
                break;
            }
            if let Ok(frame) = receive(&mut stream, &server.key) {
                if let Some(event) = frame.strip_prefix(crate::antigravity::gemini::PREFIX) {
                    if let Ok(replay) = gemini.receive(event) {
                        if let Some(replay) = replay {
                            serde_json::to_writer(&mut output, &replay)?;
                            output.write_all(b"\n")?;
                            output.flush()?;
                        }
                        let _ = stream.write_all(b"ok\n");
                    }
                    continue;
                }
                if let Some(command) = frame.strip_prefix(crate::terminal::PREFIX) {
                    request += 1;
                    // A client that closed its socket must not stop the workspace listener.
                    let _ = terminal.start(request, command, stream, &mut output);
                    continue;
                }
                if frame == SELECTION {
                    request += 1;
                    writeln!(
                        output,
                        "{{\"kind\":\"selectionRequest\",\"request\":{request}}}"
                    )?;
                    output.flush()?;
                    let deadline = std::time::Instant::now() + EDITOR_TIMEOUT;
                    while let Ok(reply) = replies
                        .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                    {
                        if reply["request"].as_u64() == Some(request) {
                            let bytes = serde_json::to_vec(&reply["result"])?;
                            let _ = stream.write_all(&bytes);
                            break;
                        }
                    }
                    continue;
                }
                output.write_all(&frame)?;
                output.flush()?;
            }
        }
        Ok(())
    }
}

pub fn selection() -> io::Result<()> {
    let mut stream = connect(&env::current_dir()?)?;
    stream.set_read_timeout(Some(EDITOR_TIMEOUT + Duration::from_secs(1)))?;
    stream.write_all(SELECTION)?;
    stream.shutdown(Shutdown::Write)?;
    let mut bytes = Vec::new();
    stream.take(MAX_FRAME).read_to_end(&mut bytes)?;
    let reply: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::other("VS Code did not return a selection"))?;
    if let Some(error) = reply["error"].as_str() {
        return Err(io::Error::other(error.to_owned()));
    }
    if !reply["path"].is_string() || !reply["ranges"].is_array() {
        return Err(io::Error::other("invalid selection response"));
    }
    println!("{reply}");
    Ok(())
}
