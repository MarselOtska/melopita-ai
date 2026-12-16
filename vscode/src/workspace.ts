import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";

export function isInside(root: string, file: string): boolean {
    const rel = path.relative(root, file);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Where a file the agent is still writing will be, and the root that owns it. */
export async function futureFile(candidate: string, roots: Iterable<string>) {
    let parent = path.dirname(candidate);
    let physical: string | undefined;
    while (!(physical = await realpath(parent).catch(() => undefined)) && parent !== path.dirname(parent)) parent = path.dirname(parent);
    if (!physical) return;
    const file = await realpath(candidate).catch(() => path.join(physical, path.relative(parent, candidate)));
    const root = [...roots].filter(root => isInside(root, file)).sort((a, b) => b.length - a.length)[0];
    if (root) return { file, root };
}

/** Match the physical file against the current window's canonical local roots. */
export async function workspaceFile(candidate: string, roots: Iterable<string>) {
    const file = await realpath(candidate).catch(() => undefined);
    if (!file) return;
    let owner: string | undefined;
    for (const root of roots) {
        if ((!owner || root.length > owner.length) && isInside(root, file)) owner = root;
    }
    if (!owner || !(await stat(file).catch(() => undefined))?.isFile()) return;
    return { file, root: owner };
}
