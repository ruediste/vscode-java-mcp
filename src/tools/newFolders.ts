import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

/**
 * Works around a gap in the file watcher of VS Code on Linux: if nested folders are created at once, as for a new
 * package, it only notices the outermost one. Changes in the others are never reported, neither to extensions nor to
 * the Java language server. This watches such folders and reports the changes.
 */

const IGNORED = new Set(['node_modules', 'target', 'build', 'bin', 'out', 'dist']);
const MAX_WATCHED = 1000;

export const isIgnored = (file: string) => file.split(path.sep).some(name => IGNORED.has(name) || name.startsWith('.'));

/**
 * `onChange` gets the files that are created, changed or deleted in new nested folders. `notify` makes the Java
 * language server look for changes in the folder. It touches the outermost folder without changing its timestamps.
 */
export function watchNewFolders(onChange: (file: string, deleted: boolean, notify: () => void) => void): vscode.Disposable {
    if (process.platform !== 'linux') {
        return new vscode.Disposable(() => undefined);
    }
    const watched = new Map<string, fs.FSWatcher>();

    const stop = (folder: string) => {
        for (const [watchedFolder, watcher] of watched) {
            if (watchedFolder === folder || watchedFolder.startsWith(folder + path.sep)) {
                watcher.close();
                watched.delete(watchedFolder);
            }
        }
    };

    const touch = (folder: string) => {
        try {
            const { atimeMs, mtimeMs } = fs.statSync(folder);
            fs.utimesSync(folder, atimeMs / 1000, mtimeMs / 1000);
        } catch {
            // The folder is gone, which VS Code notices.
        }
    };

    const report = (file: string, top: string, deleted: boolean) => {
        onChange(file, deleted, () => touch(top));
    };

    /** Watches the folder first and then reads it, so that nothing is missed in between. */
    const watchFolder = (folder: string, top: string) => {
        if (watched.has(folder) || watched.size >= MAX_WATCHED) {
            return;
        }
        try {
            const watcher = fs.watch(folder, (_event, name) => {
                if (name) {
                    onEvent(path.join(folder, name), top);
                }
            });
            watcher.on('error', () => stop(folder));
            watched.set(folder, watcher);
        } catch {
            return;
        }
        scan(folder, top, true);
    };

    const scan = (folder: string, top: string, reportFiles: boolean) => {
        let entries: fs.Dirent[] = [];
        try {
            entries = fs.readdirSync(folder, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const child = path.join(folder, entry.name);
            if (entry.isDirectory() && !isIgnored(entry.name)) {
                watchFolder(child, top);
            } else if (entry.isFile() && reportFiles) {
                report(child, top, false);
            }
        }
    };

    const onEvent = (file: string, top: string) => {
        let stat: fs.Stats | undefined;
        try {
            stat = fs.statSync(file);
        } catch {
            // deleted
        }
        if (stat?.isDirectory()) {
            if (!isIgnored(path.basename(file))) {
                watchFolder(file, top);
            }
        } else {
            stop(file);
            report(file, top, !stat);
        }
    };

    const folders = vscode.workspace.createFileSystemWatcher('**', false, true, false);
    folders.onDidCreate(async uri => {
        const relative = vscode.workspace.asRelativePath(uri, false);
        if (uri.scheme !== 'file' || isIgnored(relative)) {
            return;
        }
        const stat = await fs.promises.stat(uri.fsPath).catch(() => undefined);
        // The folder itself is known to VS Code; only the ones below may be unknown.
        if (stat?.isDirectory() && !watched.has(uri.fsPath)) {
            scan(uri.fsPath, uri.fsPath, false);
        }
    });
    folders.onDidDelete(uri => stop(uri.fsPath));
    return vscode.Disposable.from(folders, new vscode.Disposable(() => [...watched.values()].forEach(w => w.close())));
}
