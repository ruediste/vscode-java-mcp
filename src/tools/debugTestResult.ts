import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { truncateStackTrace } from './junitXml';
import { runSingleTests } from './singleTests';
import { extractOutcomes, type VsCodeTestOutcome } from './testResults';

/**
 * Finds out how a debugged test has ended. The command that starts it returns nothing, but VS Code stores the results
 * of the last runs in the storage of the workspace, next to that of this extension. The failure messages are missing
 * there, so failed tests are run again without the debugger to get them.
 */

let resultsFolder: string | undefined;

export function initTestResults(storageUri: vscode.Uri | undefined): void {
    resultsFolder = storageUri?.scheme === 'file' ? path.join(path.dirname(storageUri.fsPath), 'testResults') : undefined;
}

/** A test run in the debugger. */
export interface DebuggedTests {
    file: string;
    startedAt: number;
    /** Ids of the tests, with their segments joined by NUL. */
    ids: string[];
    /** Resolves when the run has ended. */
    finished: Promise<unknown>;
}

const FINISH_TIMEOUT_MS = 5000;
const STORED_TIMEOUT_MS = 3000;
const RERUN_TIMEOUT_MS = 60_000;
const MAX_RERUN = 5;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function readResult(run: DebuggedTests): Promise<VsCodeTestOutcome[] | undefined> {
    if (!resultsFolder) {
        return undefined;
    }
    const names = (await fs.readdir(resultsFolder).catch(() => [])).filter(n => n.endsWith('.json'));
    for (const name of names) {
        const file = path.join(resultsFolder, name);
        try {
            if ((await fs.stat(file)).mtimeMs < run.startedAt) {
                continue;
            }
            const result = JSON.parse(await fs.readFile(file, 'utf8'));
            const requested: string[] = result.request?.targets?.flatMap((t: { testIds?: string[] }) => t.testIds ?? []) ?? [];
            if (result.completedAt >= run.startedAt && run.ids.every(id => requested.includes(id))) {
                return extractOutcomes(result);
            }
        } catch {
            // It may be written at this moment.
        }
    }
    return undefined;
}

export interface TestResult {
    testResult: 'passed' | 'failed' | 'unknown';
    failures?: Array<{ test: string; message?: string; stackTrace?: string }>;
    note?: string;
}

/** Turns the outcomes into a result; undefined if none of the tests has finished. */
export function summarizeOutcomes(outcomes: VsCodeTestOutcome[]): { failed: string[]; passed: number } {
    const nameOf = (o: VsCodeTestOutcome) => o.id.slice(o.id.lastIndexOf('\0') + 1).replace(/^[^@]*@/, '');
    return {
        failed: outcomes.filter(o => o.status === 'failed' || o.status === 'errored').map(nameOf),
        passed: outcomes.filter(o => o.status === 'passed').length,
    };
}

export async function debuggedTestResult(run: DebuggedTests, exceptionSeen: string | undefined): Promise<TestResult> {
    await Promise.race([run.finished, sleep(FINISH_TIMEOUT_MS)]);
    const deadline = Date.now() + STORED_TIMEOUT_MS;
    let outcomes = await readResult(run);
    while (!outcomes && Date.now() < deadline) {
        await sleep(100);
        outcomes = await readResult(run);
    }
    const { failed, passed } = summarizeOutcomes(outcomes ?? []);
    if (!failed.length) {
        return passed
            ? { testResult: 'passed', note: 'The test passed.' }
            : { testResult: 'unknown', note: 'It is not known whether the test passed. Use run_java_tests to find out.' };
    }
    const failures: TestResult['failures'] = failed.map(test => ({ test }));
    const what = failed.length > 1 ? `${failed.length} tests` : 'The test';
    if (exceptionSeen && failed.length === 1) {
        return { testResult: 'failed', failures, note: `${what} failed. The last exception at which the debugger stopped: ${exceptionSeen}` };
    }
    // Parameters and repetitions can't be run alone.
    const methods = [...new Set(failed.map(f => /#([^(#]+)/.exec(f)?.[1]).filter(m => m !== undefined))].slice(0, MAX_RERUN);
    const again = methods.length
        ? await runSingleTests(run.file, methods, AbortSignal.timeout(RERUN_TIMEOUT_MS)).catch(err => ({ error: err instanceof Error ? err.message : String(err) }))
        : { error: '' };
    if ('error' in again || !again.failures.length) {
        const reason = 'error' in again ? 'Use run_java_tests with testNames to see why.' : 'It passed when it was run again without the debugger.';
        return { testResult: 'failed', failures, note: `${what} failed. ${reason}` };
    }
    return {
        testResult: 'failed',
        failures: again.failures.map(f => ({ test: f.test, message: f.message, stackTrace: truncateStackTrace(f.stackTrace) })),
        note:
            `${what} failed, but the debugger did not stop at ${exceptionSeen ? 'every' : 'the'} cause. The messages come from running it again without the debugger. ` +
            "To stop there, pass the class of the exception in stopOnExceptions ('*' does not include checked exceptions), or set a breakpoint.",
    };
}
