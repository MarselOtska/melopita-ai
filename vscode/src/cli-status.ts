import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { bundledCli, bundledInstaller, installedCli, resolveCli } from "./cli";
import { validProvider } from "./follow";

const exec = promisify(execFile);
const options = { windowsHide: true, timeout: 5000, maxBuffer: 4096 };

type Build = { channel: string; name?: string; id?: string };
type Version = { version: string; build?: string };

function packageInfo(): { build: string; id?: string; legacyTestHash?: string } {
    try { return JSON.parse(readFileSync(path.join(__dirname, "build-info.json"), "utf8")); }
    catch { return { build: "source" }; } // Running tsc directly, outside npm.
}

// Keep the identity of the loaded extension even if a VSIX replaces it on disk.
const info = packageInfo();
function identify(build?: string, id?: string): Build {
    if (!build) return { channel: "Unmarked", id };
    if (build === "release") return { channel: "Release", id };
    if (build === "source") return { channel: "Source", id };
    return { channel: "Test", name: build === "test" ? undefined : build, id };
}
export const extensionBuild = identify(info.build, info.id);

const semver = /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/;
async function version(file: string): Promise<Version | undefined> {
    try {
        const { stdout } = await exec(file, ["--version", "--json"], options);
        const reply = JSON.parse(stdout);
        const base = typeof reply.version === "string" && semver.exec(reply.version)?.[1];
        if (base && typeof reply.build === "string") return { version: base, build: reply.build };
    } catch { /* Older CLIs only support --version. */ }
    const result = await exec(file, ["--version"], options).catch(() => undefined);
    const text = result?.stdout.trim();
    const base = text?.startsWith("melopita ") && semver.exec(text.slice("melopita ".length))?.[1];
    if (base) return { version: base };
}

async function probeBinary(file: string, readVersion: typeof version) {
    const data = await readVersion(file);
    if (!data) return;
    // A PATH lookup may resolve outside the extension process's cwd.
    const hash = path.isAbsolute(file) ? await readFile(file)
        .then(bytes => createHash("sha256").update(bytes).digest("hex"), () => undefined) : undefined;
    const legacy = hash && hash === info.legacyTestHash ? "test" : undefined;
    return { version: data.version, build: identify(data.build || legacy, hash?.slice(0, 8)), hash };
}

// Focusing the editor and restoring the panel can request the same two
// executables concurrently. Share successful probes until either file changes.
const binaries = new Map<string, { stamp: string; reader: typeof version; result: ReturnType<typeof probeBinary> }>();

async function inspectBinary(file: string, reader: typeof version) {
    if (!path.isAbsolute(file)) return probeBinary(file, reader);
    const meta = await stat(file, { bigint: true }).catch(() => undefined);
    if (!meta) {
        binaries.delete(file);
        return probeBinary(file, reader);
    }
    // Include inode and change time for atomic installs and same-size rebuilds.
    const stamp = [meta.dev, meta.ino, meta.size, meta.mtimeNs, meta.ctimeNs].join("/");
    const cached = binaries.get(file);
    if (cached?.stamp === stamp && cached.reader === reader) return cached.result;
    const result = probeBinary(file, reader);
    binaries.set(file, { stamp, reader, result });
    let binary;
    try {
        binary = await result;
        return binary;
    } finally {
        if (!binary?.hash && binaries.get(file)?.result === result) binaries.delete(file);
    }
}

function compareVersions(a: string, b: string) {
    const [left, ...preA] = a.split("-");
    const [right, ...preB] = b.split("-");
    const core = left.localeCompare(right, "en", { numeric: true });
    if (core) return core;
    if (!preA.length || !preB.length) return preB.length - preA.length;
    return preA.join("-").localeCompare(preB.join("-"), "en", { numeric: true });
}

export type CliStatus = {
    label: string;
    build?: Build;
    bundled?: { version: string; build: Build };
    detail: string;
    action?: "Install CLI Globally" | "Update CLI" | "Reinstall CLI";
    canReinstall?: boolean;
};

export async function inspectCli(extensionPath: string, readVersion = version): Promise<CliStatus> {
    const current = resolveCli(extensionPath);
    const bundled = bundledCli(extensionPath);
    const installer = bundledInstaller(extensionPath);
    const global = current === installedCli();
    const [selected, other] = await Promise.all([
        inspectBinary(current, readVersion), bundled && current !== bundled ? inspectBinary(bundled, readVersion) : undefined
    ]);
    const active = selected?.version, available = other?.version;
    const build = selected?.build;
    if (current === bundled) {
        return {
            label: active ? "Bundled v" + active : "Unavailable", build,
            detail: active ? "Global CLI not installed." : "Could not run the bundled CLI.",
            action: active && installer ? "Install CLI Globally" : undefined
        };
    }
    const label = (global ? "Global" : "PATH") + (active ? " v" + active : " unavailable");
    if (!bundled) return { label, build, detail: active ? "No bundled CLI to compare." : "Install melopita with Cargo, then check again." };
    if (!other || !available) return { label, build, detail: "Could not verify the bundled CLI." };
    const same = selected?.hash && selected.hash === other.hash;
    const status = { label, build, bundled: same && active === available ? undefined : { version: available, build: other.build } };
    if (!active) return { ...status, detail: "Could not run the global CLI.", action: installer ? "Reinstall CLI" : undefined };
    const order = compareVersions(active, available);
    if (order < 0) return { ...status, detail: "Update available · v" + available, action: installer ? "Update CLI" : undefined };
    const match = same ? "Up to date" : selected.hash && other.hash ? "Same version, different builds." : "Same version.";
    return { ...status, detail: order === 0 ? match : "Newer than bundled v" + available,
        canReinstall: order === 0 && !!installer };
}

export async function discoverAgents(extensionPath: string) {
    // Older global installations can still run the listener without supporting discovery.
    const file = bundledCli(extensionPath) ?? resolveCli(extensionPath);
    try {
        const { stdout } = await exec(file, ["agents", "--json"], options);
        // Older CLIs don't say which agents come from a desktop app.
        const { agents, desktop = [] }: Record<string, unknown> = JSON.parse(stdout);
        if (!Array.isArray(agents) || !agents.every(validProvider) || !Array.isArray(desktop)) return;
        // The two Gemini apps share a follow target but have different hook files.
        return new Map<string, "cli" | "desktop">(agents.map(id => [id, desktop.includes(id) ? "desktop" : "cli"]));
    } catch { return undefined; }
}
