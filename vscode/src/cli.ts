import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Host {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    home: string;
    exists(file: string): boolean;
}

const local: Host = { platform: process.platform, env: process.env, home: os.homedir(), exists: existsSync };

function executable(host: Host) {
    return host.platform === "win32" ? "melopita.exe" : "melopita";
}

/**
 * Where `cargo install` and the extension install the CLI. `melopita init`
 * writes this path into the agents' hooks, so it must not move between
 * extension updates: the bundled copy below does.
 */
export function installedCli(host: Host = local) {
    const custom = host.env.CARGO_HOME;
    const cargo = custom && (host.platform === "win32" || path.isAbsolute(custom))
        ? custom : path.join(host.home, ".cargo");
    return path.join(cargo, "bin", executable(host));
}

export function bundledCli(extensionPath: string, host: Host = local) {
    const file = path.join(extensionPath, "bin", executable(host));
    return host.exists(file) ? file : undefined;
}

/** The CLI the extension runs: the installed one, else the copy bundled with the extension, else PATH. */
export function resolveCli(extensionPath: string, host: Host = local) {
    const installed = installedCli(host);
    if (host.exists(installed)) return installed;
    return bundledCli(extensionPath, host) ?? executable(host);
}

/** Windows has a dedicated installer. macOS and Linux install the bundled binary directly. */
export function bundledInstaller(extensionPath: string, host: Host = local): { kind: "windows" | "unix"; file: string } | undefined {
    if (host.platform !== "win32" && host.platform !== "darwin" && host.platform !== "linux") return;
    const windows = host.platform === "win32";
    const file = path.join(extensionPath, "bin", windows ? "melopita-setup.exe" : "melopita");
    if (host.exists(file)) return { kind: windows ? "windows" : "unix", file };
}
