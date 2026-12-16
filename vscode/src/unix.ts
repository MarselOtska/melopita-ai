import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

// VS Code can report command output and exit codes for Bash and zsh.
// Minimal Alpine images often have only BusyBox sh.
export function unixShell(platform = process.platform, exists = existsSync) {
    if (platform === "darwin") return "/bin/zsh";
    if (platform === "linux") {
        return ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/usr/bin/zsh", "/usr/bin/pwsh", "/usr/local/bin/pwsh"]
            .find(file => exists(file));
    }
}

// zsh draws a reverse-video end-of-line marker and padding before the
// prompt. VS Code includes that redraw in the command's last output chunk.
export function stripZshMarker(chunk: string) {
    return chunk.replace(/\x1b\[1m\x1b\[7m[%#]\x1b\[27m\x1b\[1m\x1b\[0m *\r \r$/, "");
}

// Keep the old CLI usable by listeners and hooks until the new copy runs.
export async function installUnixCli(source: string, destination: string) {
    const bin = path.dirname(destination);
    if (!path.isAbsolute(bin)) throw new Error("The CLI installation path must be absolute.");
    await mkdir(bin, { recursive: true });
    const temp = await mkdtemp(path.join(bin, ".melopita-"));
    try {
        const staged = path.join(temp, "melopita");
        await copyFile(source, staged);
        await chmod(staged, 0o755);
        const { stdout } = await promisify(execFile)(staged, ["--version"], { timeout: 5000 });
        if (!/^melopita \d+\./.test(stdout)) throw new Error("The bundled CLI failed its version check.");
        await rename(staged, destination);
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}

// The extension and agent hooks use absolute paths. Only external shells
// need this optional, separately confirmed change.
export function shellProfile(bin: string, env = process.env, platform = process.platform) {
    if (env.PATH?.split(":").includes(bin) || /[:\r\n]/.test(bin)) return;
    const shell = path.basename(env.SHELL || "");
    const home = env.HOME || homedir();
    if (platform === "linux" && shell === "bash" && path.isAbsolute(home)) return path.join(home, ".bashrc");
    const dir = env.ZDOTDIR || home;
    if (shell === "zsh" && path.isAbsolute(dir)) return path.join(dir, platform === "linux" ? ".zshrc" : ".zprofile");
}

export async function addToShellPath(profile: string, bin: string) {
    const line = "export PATH=\"$PATH\":'" + bin.replaceAll("'", "'\\''") + "'";
    const current = await readFile(profile, "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
    });
    if (!current.split("\n").includes(line)) {
        await appendFile(profile, "\n# Melopita\n" + line + "\n", { mode: 0o600 });
    }
}
