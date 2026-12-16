import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { installedCli } from "./cli";
import type { CodexConnection } from "./codex-client";
import type { HookStatus } from "./agent-hooks";

type Client = Pick<CodexConnection, "request">;
type Hook = {
    key: string; eventName: string; source: string; sourcePath: string; handlerType: string;
    enabled: boolean; trustStatus: string; currentHash: string; matcher?: string | null;
    isManaged: boolean; pluginId?: string | null; command?: string; timeoutSec: number; async?: boolean;
    statusMessage?: string | null; additionalContextLimit?: number | null; environmentId?: string | null;
};
type Listing = { data: { hooks: Hook[]; errors?: unknown[] }[] };
type Edit = { keyPath: "hooks.state" | "features.hooks"; value: unknown; mergeStrategy: "upsert" | "replace" };
type Plan = { status: HookStatus; edit?: Edit };

// Keep in sync with the global hooks installed by src/setup/hooks.rs.
const events = ["sessionStart", "sessionEnd", "subagentStart", "subagentStop", "postToolUse"];
const suffix = " hook --agent codex --editor";
export const codexHome = process.env.CODEX_HOME || path.join(homedir(), ".codex");
const source = path.join(codexHome, "hooks.json");
const manual = "Review Melopita in Codex Settings → Hooks or run /hooks in Codex.";

export function fileKey(file: string) {
    const absolute = path.resolve(file);
    return process.platform === "win32" ? path.toNamespacedPath(absolute).toLowerCase() : absolute;
}

export function melopitaCommand(command: string) {
    if (!command.endsWith(suffix)) return false;
    const program = command.slice(0, -suffix.length);
    const installed = installedCli();
    const exe = process.platform === "win32" ? installed.replaceAll("\\", "/") : installed;
    return program === "melopita" || program === exe || program === '"' + exe + '"' || program === "'" + exe.replaceAll("'", "'\\''") + "'";
}

function ownHook(h: Hook) {
    return h.source === "user" && h.isManaged === false && !h.pluginId && h.handlerType === "command"
        && !!h.sourcePath && fileKey(h.sourcePath) === fileKey(source) && !!h.command && melopitaCommand(h.command)
        && events.includes(h.eventName) && (!h.matcher || h.matcher === "*" || (h.eventName === "postToolUse" && h.matcher === "^apply_patch$"));
}

// Only offer trust for the exact command and matchers Melopita installs. A legacy
// PATH command or a customized definition needs review inside Codex.
function standardHook(h: Hook) {
    const file = installedCli();
    const exe = process.platform === "win32" ? file.replaceAll("\\", "/") : file;
    const program = /^[a-zA-Z0-9/:._-]+$/.test(exe) ? exe : process.platform === "win32"
        ? '"' + exe + '"' : "'" + exe.replaceAll("'", "'\\''") + "'";
    return path.isAbsolute(file) && h.command === program + suffix && h.timeoutSec === 3 && h.async === false
        && h.statusMessage == null && h.additionalContextLimit == null && h.environmentId == null
        && (h.matcher ?? null) === (h.eventName === "postToolUse" ? "^apply_patch$" : null);
}

function actionable(status: HookStatus, hooks: Hook[], edit?: Edit): Plan {
    // Bind the click to what was displayed. Never accept commands or config edits from the webview.
    const revision = createHash("sha256").update(JSON.stringify([status, hooks, edit])).digest("hex");
    return { status: { ...status, revision }, edit };
}

async function plan(client: Client, roots: string[]): Promise<Plan> {
    const cwds = roots.length ? roots : [homedir()];
    if (!existsSync(installedCli())) {
        return { status: { label: "CLI required", detail: "Install the global Melopita CLI to manage hooks." } };
    }
    const setup = (count: number, hooks: Hook[]) => actionable({
        label: "Not configured · " + count + "/" + events.length, action: "Set up Codex",
        detail: "Install missing Melopita hooks and the melopita-ide skill, then review the hooks."
    }, hooks);
    // A fresh CODEX_HOME may not exist yet. The app server needs the directory to start.
    if (!existsSync(codexHome)) return setup(0, []);
    const { data } = await client.request<Listing>("hooks/list", { cwds });
    if (data.length !== cwds.length || data.some(row => row.errors?.length || !Array.isArray(row.hooks))) {
        return { status: { label: "Unable to verify", detail: manual } };
    }
    // The position among unrelated project hooks can vary between roots.
    const lists = data.map(row => row.hooks.filter(ownHook).map(h => ({
        ...h, displayOrder: undefined
    })).sort((a, b) => a.eventName.localeCompare(b.eventName)));
    const hooks = lists[0];
    if (lists.some(list => JSON.stringify(list) !== JSON.stringify(hooks))) {
        return { status: { label: "Varies by folder", detail: manual } };
    }
    const ready = (h: Hook) => h.enabled === true && h.trustStatus === "trusted";
    const count = events.filter(event => hooks.some(h => h.eventName === event && ready(h))).length;
    const total = count + "/" + events.length;
    if (!hooks.length) {
        type Settings = { config: { features?: { hooks?: boolean } } };
        const account = await client.request<Settings>("config/read", {});
        if (account.config.features?.hooks === false) {
            return actionable({ label: "Disabled for account", action: "Enable hooks for this account",
                detail: "Hook support is off for this account. Turning it on also allows other trusted hooks to run." },
                hooks, { keyPath: "features.hooks", value: true, mergeStrategy: "replace" });
        }
        for (const cwd of roots) {
            const { config } = await client.request<Settings>("config/read", { cwd });
            if (config.features?.hooks === false) {
                return { status: { label: "Disabled in project", detail: "Check features.hooks in the project’s Codex settings." } };
            }
        }
    }
    if (count === events.length) return { status: { label: "Enabled · " + total } };
    if (events.some(event => !hooks.some(h => h.eventName === event))) return setup(count, hooks);
    const pending = hooks.filter(h => !ready(h));
    if (hooks.length !== events.length || new Set(hooks.map(h => h.key)).size !== events.length
        || pending.some(h => !h.key || !h.currentHash || typeof h.enabled !== "boolean"
            || !["trusted", "untrusted", "modified"].includes(h.trustStatus) || !standardHook(h))) {
        return { status: { label: "Review required · " + total, detail: manual } };
    }
    const trust = pending.some(h => h.trustStatus !== "trusted");
    const value = Object.fromEntries(pending.map(h => [h.key, h.trustStatus === "trusted"
        ? { enabled: true } : { enabled: true, trusted_hash: h.currentHash }]));
    return actionable({
        label: (trust ? "Review required · " : "Disabled · ") + total,
        action: trust ? "Trust & enable all" : "Enable all",
        detail: "This command runs for " + pending.map(h => h.eventName === "postToolUse"
            ? "PostToolUse (apply_patch)" : h.eventName[0].toUpperCase() + h.eventName.slice(1)).join(", ")
            + " across your projects. Timeout 3 seconds.",
        command: pending[0].command
    }, hooks, { keyPath: "hooks.state", value, mergeStrategy: "upsert" });
}

export async function inspectHooks(client: Client, roots: string[]): Promise<HookStatus> {
    try { return (await plan(client, roots)).status; }
    catch { return { label: "Unable to verify", detail: manual }; }
}

export async function enableHooks(client: Client, roots: string[], revision: string) {
    const { status, edit } = await plan(client, roots);
    if (!status.action || !revision || revision !== status.revision) {
        throw new Error("Codex hooks changed. Review the refreshed list and try again.");
    }
    if (!edit) {
        await promisify(execFile)(installedCli(), ["setup", "--agent", "codex"], { cwd: homedir(), windowsHide: true, timeout: 15000 });
        return;
    }
    const result = await client.request<{ status: string }>("config/batchWrite", { edits: [edit], reloadUserConfig: true });
    if (result.status !== "ok") throw new Error("Codex settings override the hook change. " + manual);
}
