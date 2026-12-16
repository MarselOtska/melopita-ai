import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { Provider } from "./follow";

const exec = promisify(execFile);
export interface LocalClient {
    agent: Provider;
    kind: "CLI" | "Desktop";
    running?: boolean;
}

async function exists(file: string, executable = false) {
    try { await access(file, executable ? constants.X_OK : constants.F_OK); return true; }
    catch { return false; }
}

async function hasCli(agent: Provider) {
    const name = agent === "codex" ? "codex" : "claude";
    const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".ps1", ".bat"] : [""];
    const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin")];
    for (const dir of dirs) {
        const absolute = dir.replace(/^"(.*)"$/, "$1");
        if (!path.isAbsolute(absolute)) continue;
        if ((await Promise.all(suffixes.map(ext => exists(path.join(absolute, name + ext), true)))).some(Boolean)) return true;
    }
    return false;
}

async function nativeClients(): Promise<LocalClient[]> {
    if (process.platform === "win32") {
        const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
        const script = path.join(__dirname, "../shell/local-clients.ps1");
        const { stdout } = await exec(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, timeout: 5000 });
        return [...new Set(stdout.trim().split(/\r?\n/))].flatMap(line => {
            const match = /^(OpenAI\.Codex|Claude|Antigravity) (Desktop|CLI) (open|installed)$/.exec(line);
            return match ? [{ agent: match[1] === "Claude" ? "claude-code" : match[1] === "Antigravity" ? "gemini" : "codex",
                kind: match[2] === "CLI" ? "CLI" : "Desktop", running: match[3] === "open" }] : [];
        });
    }
    if (process.platform !== "darwin") return [];
    const clients: LocalClient[] = [];
    for (const [agent, bundle] of [["codex", "Codex.app"], ["claude-code", "Claude.app"], ["gemini", "Antigravity.app"]] as const) {
        for (const dir of ["/Applications", path.join(os.homedir(), "Applications")]) {
            if (await exists(path.join(dir, bundle))) { clients.push({ agent, kind: "Desktop" }); break; }
        }
    }
    return clients;
}

export async function localClients() {
    const [native, codex, claude] = await Promise.all([
        nativeClients().catch(() => []), hasCli("codex"), hasCli("claude-code")
    ]);
    const clients: LocalClient[] = [...native];
    for (const [agent, installed] of [["codex", codex], ["claude-code", claude]] as const) {
        if (installed && !clients.some(c => c.kind === "CLI" && c.agent === agent)) clients.push({ agent, kind: "CLI" });
    }
    return clients;
}
