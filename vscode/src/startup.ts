import * as vscode from "vscode";

type Frame = readonly [icon: string, ms: number];

// The bee wakes up once, then looks left, right and blinks until startup ends.
// Each frame names a glyph from media/melopita.woff (see scripts/build-bee-font.py).
export const wakeFrames: readonly Frame[] = [
    ["blink", 400], ["blink-half", 70], ["sleepy", 260], ["blink-half", 70], ["blink", 160],
    ["blink-half", 60], ["open", 380]
];
export const lookFrames: readonly Frame[] = [
    ["left-half", 60], ["left", 480], ["left-half", 60], ["open", 140], ["right-half", 60], ["right", 480],
    ["right-half", 60], ["open", 320], ["blink-half", 50], ["blink", 80], ["blink-half", 50], ["open", 300]
];

export class BeeStatus implements vscode.Disposable {
    private readonly item = vscode.window.createStatusBarItem("melopita.follow", vscode.StatusBarAlignment.Right);
    private timer?: NodeJS.Timeout;
    private disposed = false;
    private label?: string;
    private notice?: string;
    private frames = wakeFrames;
    private frame = 0;
    // VS Code is still painting the window when "*" activation runs, so a
    // startup that settles at once would hide the bee before anyone sees it.
    private played = false;

    constructor() {
        this.item.name = "Melopita";
        this.item.command = "melopita.toggleControls";
        this.item.accessibilityInformation = { label: "Melopita is starting" };
        if (vscode.workspace.getConfiguration("workbench").get("reduceMotion") === "on") this.played = true;
        else this.schedule();
        this.paint();
        this.item.show();
    }

    ready(name: string) {
        const label = `Melopita (${name})`;
        if (this.disposed || this.label === label) return;
        this.label = label;
        this.paint();
    }

    // Mark the item while something in the panel needs the user's attention.
    notify(notice?: string) {
        if (this.disposed || this.notice === notice) return;
        this.notice = notice;
        this.item.tooltip = notice;
        this.paint();
    }

    private schedule() {
        this.timer = setTimeout(() => this.advance(), this.frames[this.frame][1]);
    }

    private advance() {
        this.timer = undefined;
        if (this.disposed) return;
        if (++this.frame === this.frames.length) {
            // Settle only between loops, on the open-eyed frame.
            this.played ||= this.frames === lookFrames;
            this.frames = lookFrames;
            this.frame = 0;
            if (this.played && this.label) return this.paint();
        }
        this.schedule();
        this.paint();
    }

    private paint() {
        const settled = this.label !== undefined && this.played && !this.timer;
        if (settled) this.item.accessibilityInformation = { label: [this.label, this.notice].filter(Boolean).join(". ") };
        const text = settled ? `$(melopita-bee) ${this.label}${this.notice ? " $(bell-dot)" : ""}`
            : this.timer ? `$(melopita-${this.frames[this.frame][0]})` : "$(melopita-bee)";
        if (this.item.text !== text) this.item.text = text;
    }

    dispose() {
        this.disposed = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.item.dispose();
    }
}

// Paint the status item before loading the replay, map and terminal modules.
export async function activate(context: vscode.ExtensionContext) {
    const status = new BeeStatus();
    context.subscriptions.push(status);
    try {
        await new Promise(resolve => setTimeout(resolve, 0));
        const extension = await import("./extension");
        extension.activate(context, status);
    } catch (error) {
        status.dispose();
        throw error;
    }
}
