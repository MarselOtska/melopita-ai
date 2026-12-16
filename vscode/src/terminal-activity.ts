import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Match both children and processes still on the same controlling terminal
 * after their immediate parent exited. Detached processes have no such tty. */
export function unixIdle(pid: number, output: string) {
    const rows = output.trim().split("\n").map(line => line.trim().split(/\s+/));
    if (rows.some(row => row.length !== 3 || !/^\d+$/.test(row[0]) || !/^\d+$/.test(row[1]))) return false;
    const shell = rows.find(row => Number(row[0]) === pid);
    if (!shell || shell[2].includes("?") || shell[2] === "-") return false;
    return !rows.some(row => Number(row[1]) === pid || (row !== shell && row[2] === shell[2]));
}

// PowerShell thread jobs are invisible to ps and the Windows process snapshot.
// Ask the existing runspace without sending keystrokes or adding to history.
export function jobDirectory() {
    try { return mkdtempSync(path.join(tmpdir(), "melopita-jobs-")); }
    catch { return undefined; }
}

export function removeJobDirectory(dir?: string) {
    if (dir) try { rmdirSync(dir); } catch { /* a pending check cleans up its own files */ }
}

function jobsIdle(dir: string): Promise<boolean> {
    const id = randomUUID();
    const request = path.join(dir, "check-" + id);
    const reply = path.join(dir, "idle-" + id);
    return new Promise(resolve => {
        const watcher = watch(dir, () => { if (existsSync(reply)) finish(true); });
        const timeout = setTimeout(() => finish(false), 2500);
        function finish(idle: boolean) {
            clearTimeout(timeout);
            watcher.close();
            for (const file of [request, reply]) try { unlinkSync(file); } catch { /* already moved */ }
            resolve(idle);
        }
        watcher.once("error", () => finish(false));
        try { writeFileSync(request, "", { flag: "wx" }); }
        catch { finish(false); }
    });
}

export async function safeToClose(processId: Thenable<number | undefined>, cli: string,
    powerShell: boolean, directory?: string): Promise<boolean> {
    let deadline: NodeJS.Timeout | undefined;
    try {
        const pid = await Promise.race([processId, new Promise<undefined>(resolve => {
            deadline = setTimeout(() => resolve(undefined), 3000);
        })]);
        if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
        if (powerShell && (!directory || !await jobsIdle(directory))) return false;
        const options = { timeout: 5000, windowsHide: true };
        if (process.platform === "win32") {
            const { stdout, stderr } = await run(cli, ["_terminal-idle", String(pid)], options);
            return !stderr && stdout.trim() === "idle";
        }
        const { stdout, stderr } = await run("/bin/ps", ["-ax", "-o", "pid=,ppid=,tty="], options);
        return !stderr && unixIdle(pid, stdout);
    } catch {
        return false;
    } finally { clearTimeout(deadline); }
}
