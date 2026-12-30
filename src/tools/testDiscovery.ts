import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildChanges } from './javaBuild';

/**
 * Test Runner for Java misses tests in files created on disk while VS Code is running: it asks the Java
 * language server about a new file before the server knows it, and does not ask again. So the files
 * changed since the last run are remembered here, and the tests are refreshed if any are missing.
 */
const changedFiles = new Set<string>();

const POLL_MS = 200;
const TIMEOUT_MS = 10_000;
const UPDATE_TIMEOUT_MS = 6000;
const REPORT_AFTER_MS = 1000;
/** With more changed files, refresh without checking each of them. */
const MAX_CHECKED_FILES = 100;

/** Called for each .java file that was created, changed or deleted. */
export function rememberChange(file: string, deleted: boolean): void {
    if (deleted) {
        changedFiles.delete(file);
    } else {
        changedFiles.add(file);
    }
}

/** VS Code's TestRunProfileKind for normal runs, as used by its commands. */
const RUN_PROFILE = 2;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The ids of the tests that VS Code knows in the file. */
async function testsInTree(file: string): Promise<unknown[]> {
    return (await vscode.commands.executeCommand<unknown[] | undefined>('vscode.testing.getTestsInFile', vscode.Uri.file(file))) ?? [];
}

/**
 * The paths of ids of all tests in the file. Test Runner for Java looks up the methods of a class only when they are
 * needed. Running a test that does not exist makes VS Code expand the class, without starting a run.
 */
export async function testPathsInFile(file: string): Promise<string[][]> {
    const get = async () => (await testsInTree(file)) as string[][];
    const expanded = new Set<string>();
    let paths = await get();
    for (;;) {
        // A class with loaded nested classes can still lack its own methods.
        const collapsed = paths.map(p => p.join('\0')).filter(id => !id.includes('#') && !expanded.has(id));
        if (!collapsed.length) {
            return paths;
        }
        for (const id of collapsed) {
            expanded.add(id);
            await vscode.commands.executeCommand('vscode.runTestsById', RUN_PROFILE, `${id}\0?`);
        }
        paths = await get();
    }
}

interface ServerTest {
    id: string;
    children?: ServerTest[];
}

/** The test classes in the file according to the language server. Undefined if the server does not know the file (yet). */
async function testsOnServer(file: string): Promise<ServerTest[] | undefined> {
    try {
        const types = await vscode.commands.executeCommand<ServerTest[] | undefined>(
            'java.execute.workspaceCommand',
            'vscode.java.test.findTestTypesAndMethods',
            vscode.Uri.file(file).toString(),
        );
        return types ?? [];
    } catch {
        return undefined;
    }
}

/** Whether the file contains tests according to the language server. Undefined if the server does not know the file (yet). */
export async function containsTests(file: string): Promise<boolean | undefined> {
    const types = await testsOnServer(file);
    return types && types.length > 0;
}

/** The ids of the test classes and methods in the file. Unlike `testPathsInFile`, this is right immediately after a change. */
export async function currentTestIds(file: string, stop: AbortSignal): Promise<string[]> {
    const withChildren = (t: ServerTest): string[] => [t.id, ...(t.children ?? []).flatMap(withChildren)];
    const ids = (await testsOnServer(file))?.flatMap(withChildren);
    if (ids?.length) {
        return ids;
    }
    // Either there are no tests (anymore), or the server does not report them. If VS Code still knows some, give it time to notice.
    const deadline = Date.now() + UPDATE_TIMEOUT_MS / 2;
    for (;;) {
        const known = (await testPathsInFile(file)).map(p => p[p.length - 1]);
        if (!known.length || !ids || stop.aborted || Date.now() > deadline) {
            return known;
        }
        await sleep(POLL_MS);
    }
}

/**
 * Waits until VS Code knows the tests with these ids in the file. Returns false if it does not in time.
 *
 * Test Runner for Java updates the tests of a changed file with a delay, and if several files change at once, only those
 * of the last one. Refreshing the tests does not help, because VS Code does not ask again for the methods of a class it
 * knows. Setting the file's modification time to its current value makes the file watcher report the file once more.
 */
export async function waitForTests(file: string, ids: string[], stop: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + UPDATE_TIMEOUT_MS;
    let reportAt = Date.now() + REPORT_AFTER_MS;
    for (;;) {
        const known = (await testPathsInFile(file)).map(p => p[p.length - 1]);
        if (ids.every(id => known.includes(id))) {
            return true;
        }
        if (stop.aborted || Date.now() > deadline) {
            return false;
        }
        if (Date.now() > reportAt) {
            reportAt = Date.now() + UPDATE_TIMEOUT_MS / 2;
            const { atime, mtime } = await fs.stat(file);
            await fs.utimes(file, atime, mtime);
        }
        await sleep(POLL_MS);
    }
}

function isInside(file: string, target: string): boolean {
    const relative = path.relative(target, file);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Makes sure that VS Code knows the tests in `targets` (files or folders; empty for the whole workspace).
 * Returns the changed files whose tests could not be found in time.
 */
export async function discoverNewTests(targets: string[], stop: AbortSignal): Promise<string[]> {
    const files = targets.filter(t => t.endsWith('.java'));
    files.forEach(f => changedFiles.add(f));
    // A run started before a new test class is compiled finds no tests. Errors in other files matter too, see allowBuildErrors.
    await buildChanges(files, stop, true);
    const deadline = Date.now() + TIMEOUT_MS;
    const expired = () => stop.aborted || Date.now() > deadline;

    const candidates = [...changedFiles].filter(f => !targets.length || targets.some(t => isInside(f, t)));
    const checked = candidates.slice(0, MAX_CHECKED_FILES);
    let missing: string[] = [];
    for (const file of checked) {
        if ((await testsInTree(file)).length) {
            continue;
        }
        let hasTests = await containsTests(file);
        while (hasTests === undefined && !expired()) {
            await sleep(POLL_MS);
            hasTests = await containsTests(file);
        }
        // Files unknown to the server are not part of a Java project, or were deleted.
        if (hasTests) {
            missing.push(file);
        }
    }

    if (missing.length || candidates.length > checked.length) {
        await vscode.commands.executeCommand('testing.refreshTests');
        // The refresh runs in the background. Wait until all tests are there and the tree has stopped changing.
        let previous = '';
        for (;;) {
            const tests = await Promise.all(checked.map(testsInTree));
            const current = JSON.stringify(tests);
            missing = missing.filter(f => !tests[checked.indexOf(f)].length);
            if ((!missing.length && current === previous) || expired()) {
                break;
            }
            previous = current;
            await sleep(POLL_MS);
        }
    }
    if (!stop.aborted) {
        candidates.filter(f => !missing.includes(f)).forEach(f => changedFiles.delete(f));
    }
    return missing;
}
