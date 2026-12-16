import { existsSync } from "node:fs";
import { watchPath } from "./watch-path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";

/** Observe the same per-user markers that `melopita watch` updates. */
export function watchVsCodeSetting(onChange: (enabled: boolean) => void, home = homedir()) {
    return watchSetting("vscode", onChange, home);
}

export function watchSetting(target: "terminal" | "vscode", onChange: (enabled: boolean) => void, home = homedir()) {
    const dir = path.join(home, ".melopita");
    const name = target + "-watch.off";
    const marker = path.join(dir, name);
    let previous: boolean | undefined;
    function refresh() {
        const enabled = !existsSync(marker);
        if (previous !== enabled) {
            previous = enabled;
            onChange(enabled);
        }
    }
    const watcher = watchPath(marker, refresh, 250);
    refresh();
    function set(cli: string, enabled: boolean) {
        return new Promise<void>((resolve, reject) => {
            execFile(cli, ["watch", target, enabled ? "on" : "off"], { windowsHide: true, timeout: 5000 },
                (error, _stdout, stderr) => {
                    refresh();
                    if (error) reject(new Error(stderr.trim() || error.message));
                    else if (previous !== enabled) reject(new Error("The watch setting did not change."));
                    else resolve();
                });
        });
    }
    return { set, dispose: watcher.dispose };
}
