import { existsSync, watch, watchFile, unwatchFile, FSWatcher } from "node:fs";
import * as path from "node:path";

/** Watch a parent directory so atomic replacements work too. If the file's
 * directory is missing, follow its creation from the nearest existing parent. */
export function watchPath(file: string, changed: () => void, fallbackMs = 1000) {
    const parent = path.dirname(file);
    let watcher: FSWatcher | undefined;
    let recheck: NodeJS.Timeout | undefined;
    let disposed = false;
    function fallback() {
        if (disposed) return;
        watcher?.close();
        watcher = undefined;
        watchFile(file, { persistent: false, interval: fallbackMs }, changed);
    }
    function listen() {
        clearTimeout(recheck);
        let dir = parent;
        while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
        const name = path.relative(dir, file).split(path.sep)[0];
        try {
            const current = watch(dir, { persistent: false }, (_, entry) => {
                if (disposed || watcher !== current) return;
                if (entry && entry !== name && entry !== path.basename(dir)) return;
                if (dir !== parent || entry === path.basename(dir) || !existsSync(parent)) {
                    current.close();
                    listen();
                }
                changed();
            });
            watcher = current;
            // macOS starts watching asynchronously. A directory created in
            // that gap needs a new watcher as well as a state refresh.
            if (process.platform === "darwin") recheck = setTimeout(() => {
                if (watcher !== current || disposed) return;
                if (dir !== parent && existsSync(path.join(dir, name))) {
                    current.close();
                    listen();
                }
                changed();
            }, 1000).unref();
            current.once("error", () => {
                if (!disposed && watcher === current) {
                    fallback();
                    changed();
                }
            });
        } catch { fallback(); }
    }
    listen();
    return { dispose() {
        disposed = true;
        clearTimeout(recheck);
        if (watcher) watcher.close();
        else unwatchFile(file, changed);
    } };
}
