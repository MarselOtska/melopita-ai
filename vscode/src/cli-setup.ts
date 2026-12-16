import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { bundledInstaller, installedCli, resolveCli } from "./cli";
import { addToShellPath, installUnixCli, shellProfile } from "./unix";

function updateTerminalPath(context: vscode.ExtensionContext) {
    const env = context.environmentVariableCollection;
    const cli = resolveCli(context.extensionPath);
    const bin = path.dirname(cli);
    // Never add "." for a PATH-only lookup or split a directory into multiple entries.
    if (!path.isAbsolute(cli) || bin.includes(path.delimiter)) {
        env.delete("PATH");
        return;
    }
    env.description = "Makes the melopita CLI available in integrated terminals.";
    // Preserve the user's command priority. Updating the same key replaces the old VSIX path.
    env.append("PATH", path.delimiter + bin);
}

function runSetup(cli: string) {
    vscode.window.createTerminal({ name: "Melopita setup", shellPath: cli, shellArgs: ["init"] }).show();
}

async function externalTerminal(installed: string) {
    const bin = path.dirname(installed);
    if (process.env.PATH?.split(":").includes(bin)) {
        void vscode.window.showInformationMessage("Melopita installed. Run melopita --version in a new terminal.");
        return;
    }
    const profile = shellProfile(bin);
    const message = `Melopita installed. To use melopita in external terminals, add ${bin} to PATH.`;
    if (!profile) {
        void vscode.window.showInformationMessage(message);
        return;
    }
    const label = "Add to " + path.basename(profile);
    if (await vscode.window.showInformationMessage(`${message} Append a PATH entry to ${profile}?`, label) !== label) return;
    try {
        await addToShellPath(profile, bin);
        void vscode.window.showInformationMessage("Open a new terminal and run melopita --version.");
    } catch (error) {
        void vscode.window.showErrorMessage(`Melopita installed, but could not update ${profile}: ${error}`);
    }
}

/** Registers the CLI commands. Returns the installation alone, for callers that already have consent. */
export function registerCli(context: vscode.ExtensionContext, onInstalled?: () => Promise<void>) {
    updateTerminalPath(context);
    const installer = bundledInstaller(context.extensionPath);
    const installed = installedCli();
    void vscode.commands.executeCommand("setContext", "melopita.hasInstaller", !!installer);

    async function replaceCli() {
        if (!installer) return false;
        try {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: "Melopita: installing the CLI…" },
                () => installer.kind === "unix" ? installUnixCli(installer.file, installed)
                    : new Promise<void>((resolve, reject) => execFile(installer.file, ["/quiet"], { windowsHide: true, timeout: 60_000 },
                        (error, _stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve())));
            if (!existsSync(installed)) throw new Error(installed + " was not found.");
        } catch (error) {
            void vscode.window.showErrorMessage(`Melopita could not install the CLI: ${error instanceof Error ? error.message : error}`);
            return false;
        }
        updateTerminalPath(context);
        await onInstalled?.();
        return true;
    }

    async function install(setup: boolean) {
        if (!installer || !await replaceCli()) return;
        if (installer.kind === "unix") void externalTerminal(installed);
        else void vscode.window.showInformationMessage("Melopita installed. Open a new external terminal and run melopita --version.");
        if (setup) runSetup(installed);
    }

    const installLabel = "Install CLI Globally";
    const setupLabel = "Install & Set Up Agents";
    async function confirmInstall(setup: boolean) {
        if (!installer) return;
        const label = setup ? setupLabel : installLabel;
        const detail = installer.kind === "unix"
            ? `This will install or replace ${installed}. Your shell profile will stay unchanged unless you choose to update it.`
            : `This will install or replace ${installed} and add its folder to your user PATH.`;
        const choice = await vscode.window.showInformationMessage(
            setup ? "Melopita needs a stable CLI location for agent hooks." : "Install the Melopita CLI for your account?",
            { modal: true, detail }, label);
        if (choice === label) await install(setup);
    }

    context.subscriptions.push(
        vscode.commands.registerCommand("melopita.installCli", () => confirmInstall(false)),
        vscode.commands.registerCommand("melopita.setup", () => {
            if (installer && !existsSync(installed)) return confirmInstall(true);
            runSetup(resolveCli(context.extensionPath));
        })
    );

    const offered = "melopita.globalCliOffered";
    if (installer && !existsSync(installed) && !context.globalState.get(offered)) {
        void context.globalState.update(offered, true);
        void vscode.window.showInformationMessage(
            installer.kind === "unix"
                ? `Melopita is ready in VS Code. Install the CLI at ${installed} to use agent hooks and external terminals.`
                : "Run melopita --version in a new integrated terminal. To use melopita outside the editor, install it for your Windows account and add it to your user PATH.",
            installLabel, setupLabel, "Not Now"
        ).then(choice => {
            if (choice === installLabel || choice === setupLabel) return install(choice === setupLabel);
        });
    }
    return replaceCli;
}
