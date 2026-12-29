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

/** Whether the file contains tests according to the language server. Undefined if the server does not know the file (yet). */
export async function containsTests(file: string): Promise<boolean | undefined> {
    try {
        const types = await vscode.commands.executeCommand<unknown[] | undefined>(
            'java.execute.workspaceCommand',
            'vscode.java.test.findTestTypesAndMethods',
            vscode.Uri.file(file).toString(),
        );
        return !!types?.length;
    } catch {
        return undefined;
    }
}

function isInside(file: string, target: string): boolean {
    const relative = path.relative(target, file);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Makes sure that VS Code knows the tests in `target` (a file or folder; undefined for the whole workspace).
 * Returns the changed files whose tests could not be found in time.
 */
export async function discoverNewTests(target: string | undefined, stop: AbortSignal): Promise<string[]> {
    if (target?.endsWith('.java')) {
        changedFiles.add(target);
    }
    // A run started before a new test class is compiled finds no tests. Errors in other files matter too, see allowBuildErrors.
    await buildChanges(target?.endsWith('.java') ? [target] : [], stop, true);
    const deadline = Date.now() + TIMEOUT_MS;
    const expired = () => stop.aborted || Date.now() > deadline;

    const candidates = [...changedFiles].filter(f => !target || isInside(f, target));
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
