import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { updateOpenDocument } from './documents';
import { JAVA_EXTENSION, JAVA_TEST_EXTENSION, javaServerReady } from './javaExtension';
import { watchNewFolders } from './newFolders';
import { containsTests, rememberChange } from './testDiscovery';

/**
 * Brings the diagnostics up to date after files were changed on disk. This takes three steps, each with a delay:
 * VS Code notices the change, the Java language server gets notified and builds, and the diagnostics are published.
 * Building before the server knows the change must be avoided: the diagnostics can then stay outdated.
 */

/** The last change that VS Code reported, by file. */
const changes = new Map<string, { time: number; deleted: boolean }>();
/** Created files that the language server may not know yet. */
const created = new Set<string>();
/** Processing of changes in folders that VS Code doesn't watch. */
let newFolderChanges: Promise<void> = Promise.resolve();
/** Changes that the language server may have missed, because it was still starting. */
const uncertain = new Set<string>();
/** Notes on files whose changes VS Code did not report. */
let unnoticed: string[] = [];
const activatedAt = Date.now();
/** When the language server was ready. */
let readyAt: number | undefined;
/** Whether there may be changes that are not built yet. */
let dirty = true;

const POLL_MS = 50;
/** Changes that VS Code has not reported after this time are not watched, for example due to files.watcherExclude. */
const WATCHER_TIMEOUT_MS = 3000;
/** Without knowing the changed files, wait this long for VS Code to report changes. */
const WATCHER_DELAY_MS = 700;
/** VS Code collects changes for 250 ms before it notifies the language server. */
const NOTIFY_DELAY_MS = 400;
/** Additional delay for changes in new folders, which reach VS Code with the next events of its file watcher. */
const NEW_FOLDER_DELAY_MS = 200;
const PUBLISH_TIMEOUT_MS = 3000;
/** Files outside of a source folder never become known to the language server. */
const SERVER_KNOWS_TIMEOUT_MS = 3000;
const SERVER_READY_TIMEOUT_MS = 10 * 60_000;
const MAX_CHECKED_FILES = 50;
/** The language server reports that it is ready before it listens to changes of files. */
const STARTUP_MS = 30_000;
/** If the last change was so shortly before a build, the server may not have known it. The next call builds again. */
const RECENT_CHANGE_MS = 5000;
const REDELIVER_DELAY_MS = 700;

/** Result of java.workspace.compile. */
const enum BuildStatus {
    Failed = 0,
    Succeeded = 1,
    WithErrors = 2,
    Cancelled = 3,
}

const BUILD_FILES = /(?:\.java|\/pom\.xml|\.gradle|\.gradle\.kts)$/;

export function initJavaBuild(): vscode.Disposable {
    void javaServerReady(SERVER_READY_TIMEOUT_MS).then(() => (readyAt = Date.now()));
    const onChange = (file: string, deleted: boolean, delay = 0) => {
        changes.set(file, { time: Date.now() + delay, deleted });
        dirty = true;
        if (!deleted && isStarting()) {
            uncertain.add(file);
        }
        if (file.endsWith('.java')) {
            rememberChange(file, deleted);
        }
        if (deleted) {
            created.delete(file);
        }
    };
    const onCreate = (file: string) => {
        if (file.endsWith('.java')) {
            created.add(file);
        }
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/{*.java,pom.xml,*.gradle,*.gradle.kts}');
    watcher.onDidCreate(uri => {
        onChange(uri.fsPath, false);
        onCreate(uri.fsPath);
    });
    watcher.onDidChange(uri => onChange(uri.fsPath, false));
    watcher.onDidDelete(uri => onChange(uri.fsPath, true));

    // If a folder is deleted, there are no events for the files in it.
    const deletions = vscode.workspace.createFileSystemWatcher('**', true, true, false);
    deletions.onDidDelete(uri => {
        if (!path.extname(uri.path)) {
            onChange(uri.fsPath, true);
        }
    });

    const newFolders = watchNewFolders((file, deleted, notify) => {
        if (!BUILD_FILES.test(file)) {
            return;
        }
        newFolderChanges = newFolderChanges.then(async () => {
            // The order matters: if the language server reads the file first, it applies the change of the document twice.
            await updateOpenDocument(file).catch(() => undefined);
            notify();
            if (!deleted && !changes.has(file)) {
                onCreate(file);
            }
            onChange(file, deleted, NEW_FOLDER_DELAY_MS);
        });
    });
    return vscode.Disposable.from(watcher, deletions, newFolders);
}

/** Build files that were created or changed since the extension has started. */
export const changedBuildFiles = () => [...changes].filter(([file, c]) => !c.deleted && !file.endsWith('.java') && BUILD_FILES.test(file)).map(([file]) => file);

/** Call it when the language server has imported projects. It then watches the files anew, and can miss changes as after its start. */
export function projectsReloaded(): void {
    readyAt = Date.now();
    dirty = true;
}

const isStarting = () => readyAt === undefined || Date.now() - readyAt < STARTUP_MS;

/** Makes VS Code report the file as changed, to all extensions and the language server. The timestamps stay the same. */
async function touch(file: string): Promise<void> {
    const { atimeMs, mtimeMs } = await fs.stat(file);
    await fs.utimes(file, atimeMs / 1000, mtimeMs / 1000);
}

/** Reports the files as changed again that VS Code or the language server may have missed. */
async function redeliver(files: string[]): Promise<void> {
    const missed: string[] = [];
    for (const file of files) {
        const modified = await fs.stat(file).then(
            s => s.mtimeMs,
            () => undefined,
        );
        const seen = changes.get(file);
        if (modified !== undefined && modified > activatedAt && (!seen || seen.deleted || seen.time < Math.floor(modified))) {
            missed.push(file);
        }
    }
    const again = [...new Set([...missed, ...uncertain])];
    if (!isStarting()) {
        uncertain.clear();
    }
    if (!again.length) {
        return;
    }
    dirty = true;
    await Promise.all(again.map(f => touch(f).catch(() => undefined)));
    await sleep(REDELIVER_DELAY_MS);
    unnoticed = missed.filter(f => !changes.has(f));
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Whether VS Code has noticed the latest change of the file. The kind matters, as a file can be deleted and created again. */
async function isNoticed(file: string): Promise<boolean> {
    const seen = changes.get(file);
    const modified = await fs.stat(file).then(
        s => s.mtimeMs,
        () => undefined,
    );
    if (modified === undefined) {
        for (let deleted = file; deleted !== path.dirname(deleted); deleted = path.dirname(deleted)) {
            if (changes.get(deleted)?.deleted) {
                return true;
            }
        }
        return false;
    }
    return (!!seen && !seen.deleted && seen.time >= Math.floor(modified)) || Date.now() - modified > WATCHER_TIMEOUT_MS;
}

/** Waits until VS Code and the language server know the changes made on disk. With `others`, not only those in `files`. */
export async function waitForChanges(files: string[], others = !files.length): Promise<void> {
    const delay = others ? sleep(WATCHER_DELAY_MS) : undefined;
    if (files.length) {
        const deadline = Date.now() + WATCHER_TIMEOUT_MS;
        while (Date.now() < deadline && !(await Promise.all(files.map(isNoticed))).every(Boolean)) {
            await sleep(POLL_MS);
        }
    }
    await delay;
    for (;;) {
        await newFolderChanges;
        const wait = Math.max(0, ...[...changes.values()].map(c => c.time)) + NOTIFY_DELAY_MS - Date.now();
        if (wait <= 0) {
            return;
        }
        await sleep(wait);
    }
}

/**
 * Waits until the language server knows the created files. Otherwise it would build without them and report success.
 * The only command that tells is one of Test Runner for Java.
 */
async function waitForCreatedFiles(): Promise<void> {
    if (vscode.extensions.getExtension(JAVA_TEST_EXTENSION)) {
        const deadline = Date.now() + SERVER_KNOWS_TIMEOUT_MS;
        for (const file of [...created].slice(0, MAX_CHECKED_FILES)) {
            while ((await containsTests(file)) === undefined && Date.now() < deadline) {
                await sleep(200);
            }
        }
    }
    created.clear();
}

function hasJavaErrors(): boolean {
    return vscode.languages
        .getDiagnostics()
        .some(([uri, diagnostics]) => uri.path.endsWith('.java') && diagnostics.some(d => d.severity === vscode.DiagnosticSeverity.Error));
}

/** Resolves once no diagnostics change has happened for `quietMs`, or after `maxMs`. */
function waitForQuiet(quietMs: number, maxMs: number): Promise<void> {
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(quietTimer);
            clearTimeout(maxTimer);
            sub.dispose();
            resolve();
        };
        const maxTimer = setTimeout(finish, maxMs);
        let quietTimer = setTimeout(finish, quietMs);
        const sub = vscode.languages.onDidChangeDiagnostics(() => {
            clearTimeout(quietTimer);
            quietTimer = setTimeout(finish, quietMs);
        });
    });
}

/** Resolves to undefined when stopped. */
function unlessStopped<T>(promise: Thenable<T>, stop: AbortSignal): Promise<T | undefined> {
    const stopped = new Promise<undefined>(resolve => {
        if (stop.aborted) {
            resolve(undefined);
        }
        stop.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    return Promise.race([promise, stopped]);
}

async function build(files: string[], stop: AbortSignal, others?: boolean): Promise<BuildStatus | undefined> {
    // While projects are being imported, the build command may never return.
    if (!(await unlessStopped(javaServerReady(SERVER_READY_TIMEOUT_MS), stop))) {
        return stop.aborted ? BuildStatus.Cancelled : undefined;
    }
    await waitForChanges(files, others);
    unnoticed = [];
    await redeliver(files);
    if (!dirty || stop.aborted) {
        return stop.aborted ? BuildStatus.Cancelled : undefined;
    }
    await waitForChanges([], false);
    dirty = Math.max(0, ...[...changes.values()].map(c => c.time)) > Date.now() - RECENT_CHANGE_MS;
    await waitForCreatedFiles();
    const cancellation = new vscode.CancellationTokenSource();
    const cancel = () => cancellation.cancel();
    stop.addEventListener('abort', cancel, { once: true });
    let status: BuildStatus | undefined;
    try {
        status = stop.aborted ? BuildStatus.Cancelled : await unlessStopped(vscode.commands.executeCommand<BuildStatus>('java.workspace.compile', false, cancellation.token), stop);
    } finally {
        stop.removeEventListener('abort', cancel);
        cancellation.dispose();
        status ??= BuildStatus.Cancelled;
        if (status !== BuildStatus.Succeeded && status !== BuildStatus.WithErrors) {
            dirty = true;
        }
    }
    return status;
}

let lastBuild: Promise<unknown> = Promise.resolve();

/**
 * Waits for changes made on disk and builds the workspace incrementally if there are any. `files` are files known
 * to have changed; with `others`, there can be more. Returns undefined if there was nothing to build. Calls run one after the other, so that none
 * returns while a build with its changes is still running.
 */
export function buildChanges(files: string[], stop: AbortSignal, others?: boolean): Promise<BuildStatus | undefined> {
    const result = lastBuild.then(() => build(files, stop, others));
    lastBuild = result.catch(() => undefined);
    return result;
}

const isInWorkspace = (file: string) => !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));

/** Reasons why the diagnostics may be wrong although the build has succeeded. Call it after `updateDiagnostics`. */
export function describeProblems(files: string[]): string | undefined {
    const notes: string[] = [];
    const outside = files.filter(f => !isInWorkspace(f));
    if (outside.length) {
        const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath).join(', ');
        notes.push(`These files are not part of the workspace in VS Code (${folders}), so they are NOT checked: ${outside.join(', ')}.`);
    }
    if (unnoticed.length) {
        notes.push(`VS Code does not report changes of these files, so their diagnostics may be outdated: ${unnoticed.join(', ')}. The setting files.watcherExclude may exclude them.`);
    }
    if (isStarting()) {
        notes.push('The Java language server has started or reloaded its projects a moment ago, so the diagnostics may still be incomplete. Ask again in half a minute to be sure.');
    }
    return notes.join(' ') || undefined;
}

/**
 * Builds the workspace if anything has changed, and waits for the diagnostics. Returns a note if the diagnostics
 * may be incomplete or outdated.
 */
export async function updateDiagnostics(files: string[], timeoutMs: number): Promise<string | undefined> {
    const stop = AbortSignal.timeout(timeoutMs);
    if (!vscode.extensions.getExtension(JAVA_EXTENSION)) {
        await waitForQuiet(500, 5000);
        return `The Java extension (${JAVA_EXTENSION}) is not installed, so there are no compiler diagnostics.`;
    }
    if (!(await javaServerReady(timeoutMs))) {
        return 'The Java language server is still starting. The diagnostics may be incomplete; try again later.';
    }
    const status = await buildChanges(files.filter(isInWorkspace), stop);
    if (status === undefined) {
        return undefined;
    }
    if (status === BuildStatus.Cancelled) {
        return `The build did not finish within ${timeoutMs / 1000}s. The diagnostics may be incomplete or outdated.`;
    }
    if (status === BuildStatus.Failed) {
        return 'The Java language server could not build the workspace. The diagnostics may be incomplete or outdated.';
    }

    // The diagnostics are published shortly after the build. Wait until they agree with its result.
    const publishDeadline = Date.now() + PUBLISH_TIMEOUT_MS;
    await waitForQuiet(200, PUBLISH_TIMEOUT_MS);
    while (hasJavaErrors() !== (status === BuildStatus.WithErrors) && Date.now() < publishDeadline) {
        await sleep(POLL_MS);
    }
    await waitForQuiet(200, PUBLISH_TIMEOUT_MS);
    if (status === BuildStatus.WithErrors && !hasJavaErrors()) {
        return 'The build has errors, but VS Code shows none in Java files. Check the build configuration, for example missing dependencies.';
    }
    return undefined;
}
