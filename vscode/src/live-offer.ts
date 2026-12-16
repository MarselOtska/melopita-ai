import * as vscode from "vscode";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { enableAgentHooks, HookStatus, inspectAgentHooks, setupHooks, settingsFiles } from "./agent-hooks";
import { bundledInstaller } from "./cli";

const offered = "melopita.liveWritingOffered";
const turnOn = "Turn On";
const [settings] = settingsFiles;
const ownHook = /melopita(\.exe)?['"\\]* hook --agent claude-code/;

// Only for people who already set up Claude Code with a version that had no
// plugin. New users get it from setup, and nobody's choice to skip it is reopened.
async function connectedWithoutPlugin() {
    const skills = path.join(path.dirname(settings), "skills");
    if (["ide-live-use", "melopita-live"].some(name => existsSync(path.join(skills, name)))) return false;
    try {
        const text = await readFile(settings, "utf8");
        return ownHook.test(text) && JSON.parse(text.replace(/^﻿/, "")).disableAllHooks !== true;
    } catch { return false; }
}

export class LiveOffer {
    private checked = false;

    constructor(private context: vscode.ExtensionContext, private updateCli: () => Promise<boolean>) {}

    /** Offers live writing once per user. Resolves to true after turning it on. */
    async show() {
        const state = this.context.globalState;
        // Several windows can be open: only the one in use may ask.
        if (this.checked || state.get(offered) || !vscode.window.state.focused) return false;
        if (!await connectedWithoutPlugin() || this.checked) return false;
        this.checked = true;
        const { action, needsUpdate } = await inspectAgentHooks("claude-code");
        // Without a bundled installer there is no update to run from here.
        if (needsUpdate ? !bundledInstaller(this.context.extensionPath) : action !== setupHooks) return false;
        if (state.get(offered)) return false;
        void state.update(offered, true);
        const choice = await vscode.window.showInformationMessage(
            "Melopita can now show code while Claude Code is writing it, before the file is saved. Turning this on "
            + (needsUpdate ? "updates the Melopita CLI and " : "") + "adds a small plugin and any missing Melopita hooks to Claude Code.",
            turnOn, "Not Now");
        return choice === turnOn && this.enable();
    }

    private async enable() {
        try {
            // The notification can stay open for a while, so look again.
            let status = await inspectAgentHooks("claude-code");
            if (status.needsUpdate) {
                if (!await this.updateCli()) return false;
                status = await inspectAgentHooks("claude-code");
            }
            if (status.action === setupHooks && status.revision) await enableAgentHooks("claude-code", status.revision);
            else if (!ready(status)) throw Error(`Claude Code hooks: ${status.label}. Review them under Agents.`);
        } catch (error) {
            void vscode.window.showErrorMessage(`Melopita could not turn on live writing. ${error instanceof Error ? error.message : error}`);
            return false;
        }
        void vscode.window.showInformationMessage("Live writing is on. Start a new Claude Code session to use it.");
        return true;
    }
}

function ready(status: HookStatus) {
    return !status.action && !status.detail;
}
