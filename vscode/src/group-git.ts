import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
export interface Snapshot { repo: string; name: string; base: string; digest: string }

async function git(cwd: string, ...args: string[]) {
    const result = await execute("git", ["--literal-pathspecs", "-C", cwd, ...args], {
        windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8"
    });
    return result.stdout;
}
function digest(text: string) {
    return createHash("sha256").update(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")).digest("hex");
}
export async function gitSnapshot(file: string, text: string): Promise<Snapshot | undefined> {
    try {
        const repo = (await git(path.dirname(file), "rev-parse", "--show-toplevel")).trimEnd();
        const base = (await git(repo, "rev-parse", "--verify", "HEAD").catch(() => "")).trim();
        return { repo, name: path.relative(repo, file).split(path.sep).join("/"), base, digest: digest(text) };
    } catch { return undefined; }
}

export async function groupCommit(files: Snapshot[], readGit = git): Promise<string | undefined> {
    if (!files.length || files.some(f => f.repo !== files[0].repo)) return;
    const { repo, name, base } = files[0];
    try {
        const commits = await readGit(repo, "log", "-64", "--format=%H", base ? base + "..HEAD" : "HEAD", "--", name);
        for (const sha of commits.trim().split(/\s+/).filter(Boolean)) {
            const changed = (await readGit(repo, "diff-tree", "--root", "-m", "--no-commit-id", "-r", "--name-only", "-z", sha)).split("\0");
            if (files.some(f => !changed.includes(f.name))) continue;
            let matches = true;
            for (const f of files) {
                if (f.base === sha || (f.base && f.base !== base &&
                    !await readGit(repo, "merge-base", "--is-ancestor", f.base, sha).then(() => true, () => false))) { matches = false; break; }
                const blob = await readGit(repo, "cat-file", "blob", sha + ":" + f.name).catch(() => undefined);
                if (blob === undefined || digest(blob) !== f.digest) { matches = false; break; }
            }
            if (matches) return sha;
        }
    } catch { /* No matching local history is available. */ }
}
