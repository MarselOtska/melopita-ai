import { ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

// Reported to the Codex app server; read from the manifest so it cannot drift.
const { version } = require("../package.json") as { version: string };

// Resolving the Store package starts PowerShell: do it once per session.
let resolved: Promise<string> | undefined;
function executable(): Promise<string> {
    resolved ??= locate();
    return resolved;
}

// GUI launches can omit the shell PATH. Use the same fallbacks as CLI setup.
export async function macCodex(searchPath: string, home: string, canRun = isExecutable) {
    const dirs = searchPath.split(":").filter(dir => path.posix.isAbsolute(dir));
    dirs.push(path.posix.join(home, ".local/bin"), path.posix.join(home, ".cargo/bin"),
        "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin");
    for (const apps of ["/Applications", path.posix.join(home, "Applications")]) {
        dirs.push(path.posix.join(apps, "Codex.app/Contents/Resources"),
            path.posix.join(apps, "ChatGPT.app/Contents/Resources/codex-cli/bin"));
    }
    for (const dir of dirs) {
        const file = path.posix.join(dir, "codex");
        if (await canRun(file)) return file;
    }
    return "codex";
}

async function isExecutable(file: string) {
    try {
        await access(file, constants.X_OK);
        return (await stat(file)).isFile();
    } catch { return false; }
}

async function locate(): Promise<string> {
    if (process.platform === "darwin") return macCodex(process.env.PATH ?? "", os.homedir());
    if (process.platform !== "win32") return "codex";
    // VS Code need not inherit the Windows Store app's private PATH.
    const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
    const { stdout } = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"],
        { windowsHide: true, timeout: 5000 }).catch(() => ({ stdout: "" }));
    return stdout.trim() ? path.join(stdout.trim(), "app/resources/codex.exe") : "codex.exe";
}

class CodexRequestError extends Error {}

export class CodexClient {
    private id = 0;
    private readonly pending = new Map<number, (reply?: { result?: unknown; error?: unknown }) => void>();
    private constructor(private readonly process: ChildProcessWithoutNullStreams) {
        const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
        lines.on("line", line => {
            try {
                const reply = JSON.parse(line);
                this.pending.get(reply.id)?.(reply);
            } catch { /* Ignore non-protocol output. */ }
        });
        process.stderr.resume();
        process.on("error", () => {
            // A missing executable can appear in an app bundle while the editor stays open.
            resolved = undefined;
            this.close();
        });
        process.stdin.on("error", () => this.close());
        process.on("close", () => { for (const finish of this.pending.values()) finish(); });
    }

    static async open() {
        const child = spawn(await executable(), ["app-server", "--stdio"], { cwd: os.homedir(), windowsHide: true });
        const client = new CodexClient(child);
        try {
            await client.request("initialize", { clientInfo: { name: "melopita", version }, capabilities: { experimentalApi: true } });
            child.stdin.write('{"method":"initialized"}\n');
            return client;
        } catch (e) { client.close(); throw e; }
    }

    request<T>(method: string, params: object): Promise<T> {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            const finish = (reply?: { result?: unknown; error?: unknown }) => {
                clearTimeout(timer);
                this.pending.delete(id);
                if (!reply) reject(new Error(`Codex ${method} unavailable`));
                else if (reply.error) reject(new CodexRequestError(`Codex ${method} unavailable`));
                else resolve(reply.result as T);
            };
            const timer = setTimeout(finish, 8000);
            this.pending.set(id, finish);
            this.process.stdin.write(JSON.stringify({ id, method, params }) + "\n");
        });
    }

    close() {
        for (const finish of this.pending.values()) finish();
        this.process.kill();
    }
}

/** Share one lazy stdio connection across previews and the Desktop file watcher. */
export class CodexConnection {
    private opening?: Promise<CodexClient>;
    private idle?: NodeJS.Timeout;
    private active = 0;
    private disposed = false;

    async request<T>(method: string, params: object): Promise<T> {
        if (this.disposed) throw new Error("Codex connection closed");
        clearTimeout(this.idle);
        this.active++;
        const opening = this.opening ??= CodexClient.open();
        try {
            const client = await opening;
            return await client.request<T>(method, params);
        } catch (error) {
            if (!(error instanceof CodexRequestError) && this.opening === opening) this.close();
            throw error;
        } finally {
            this.active--;
            if (!this.active && !this.disposed) this.idle = setTimeout(() => this.close(), 60_000);
        }
    }

    private close() {
        clearTimeout(this.idle);
        void this.opening?.then(client => client.close(), () => {});
        this.opening = undefined;
    }

    dispose() {
        this.disposed = true;
        this.close();
    }
}
