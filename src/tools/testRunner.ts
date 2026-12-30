import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { JUnitCase, parseJUnitXml, truncateStackTrace } from './junitXml';
import { allowBuildErrors, filesWithErrors } from './buildErrors';
import { trackCall } from './calls';
import { extractOutcomes, isSerializedTestResult, TestStatus, VsCodeTestOutcome } from './testResults';
import { JAVA_TEST_EXTENSION } from './javaExtension';
import { resolveFilePath } from './paths';
import { canRunTestFiles, runTestFiles, SingleTestsResult } from './singleTests';
import { withTagFilter } from './tagFilter';
import { discoverNewTests } from './testDiscovery';

export const DEFAULT_REPORT_GLOB = '**/{TEST-*.xml,test-results/**/*.xml}';
const MAX_FAILURES_LISTED = 50;
/** How long to wait for a cancelled run to end. */
const CANCEL_GRACE_MS = 15_000;

export interface TestFailure {
    test: string;
    status: 'failed' | 'errored';
    file?: string;
    line?: number;
    message?: string;
    stackTrace?: string;
}

export interface TestRunSummary {
    status: 'completed' | 'timeout' | 'cancelled' | 'noTests' | 'triggered';
    resultSource: 'vscode' | 'junit-xml' | 'none';
    scope: string;
    tags?: string[];
    durationMs: number;
    total: number;
    passed: number;
    failed: number;
    errored: number;
    skipped: number;
    notRun: number;
    failures: TestFailure[];
    failuresTruncated?: boolean;
    reports?: string[];
    note?: string;
}

export interface RunTestsInput {
    scope: 'all' | 'activeFile';
    filePath?: string;
    /** Test files to run together. Cannot be combined with filePath. */
    filePaths?: string[];
    /** Test methods in filePath or filePaths. */
    testNames?: string[];
    /** JUnit 5+ tags; a leading '!' excludes the tag. */
    tags?: string[];
    timeoutSeconds: number;
    reportGlob: string;
}

/**
 * Cancels the test runs in VS Code and waits for `run` to end. VS Code offers no way to address a run
 * before it has finished, so this cancels all of them. Repeated, because a run that VS Code is still
 * preparing cannot be cancelled yet. Returns false if the run did not end in time.
 */
async function cancelRuns(run: Promise<unknown>): Promise<boolean> {
    let ended = false;
    const end = run.then(
        () => void (ended = true),
        () => void (ended = true),
    );
    const deadline = Date.now() + CANCEL_GRACE_MS;
    while (!ended && Date.now() < deadline) {
        await vscode.commands.executeCommand('testing.cancelRun');
        await Promise.race([end, new Promise(r => setTimeout(r, 500))]);
    }
    return ended;
}

/** Waits for a run that is being cancelled. Returns false if it did not end in time. */
function endsInTime(run: Promise<unknown>): Promise<boolean> {
    const end = run.then(
        () => true,
        () => true,
    );
    return Promise.race([end, new Promise<boolean>(r => setTimeout(() => r(false), CANCEL_GRACE_MS))]);
}

async function findFreshReports(glob: string, sinceMs: number): Promise<{ files: string[]; cases: JUnitCase[] }> {
    const uris = await vscode.workspace.findFiles(glob, '**/node_modules/**', 2000);
    const files: string[] = [];
    const cases: JUnitCase[] = [];
    for (const uri of uris) {
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            // 1 s slack for file systems with coarse mtime resolution
            if (stat.mtime < sinceMs - 1000) {
                continue;
            }
            const xml = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
            const parsed = parseJUnitXml(xml);
            if (parsed.length) {
                files.push(uri.fsPath);
                cases.push(...parsed);
            }
        } catch {
            // unreadable or not a JUnit report: ignore
        }
    }
    return { files, cases };
}

function stripParens(name: string): string {
    return name.replace(/\(.*\)$/, '');
}

/** Finds the JUnit XML case corresponding to a VS Code test item, if any. */
function matchCase(outcome: VsCodeTestOutcome, cases: JUnitCase[]): JUnitCase | undefined {
    const method = stripParens(outcome.labelPath[outcome.labelPath.length - 1] ?? '');
    const cls = outcome.labelPath[outcome.labelPath.length - 2] ?? '';
    return cases.find(
        c => stripParens(c.name) === method && (c.className === cls || c.className.endsWith('.' + cls) || outcome.id.includes(c.className)),
    );
}

function emptySummary(scope: string, startMs: number, tags?: string[]): TestRunSummary {
    return { status: 'completed', resultSource: 'none', scope, ...(tags?.length ? { tags } : {}), durationMs: Date.now() - startMs, total: 0, passed: 0, failed: 0, errored: 0, skipped: 0, notRun: 0, failures: [] };
}

function count(summary: TestRunSummary, status: TestStatus): void {
    summary.total++;
    summary[status]++;
}

function limitFailures(summary: TestRunSummary): void {
    if (summary.failures.length > MAX_FAILURES_LISTED) {
        summary.failures = summary.failures.slice(0, MAX_FAILURES_LISTED);
        summary.failuresTruncated = true;
    }
}

export function summarizeVsCodeOutcomes(outcomes: VsCodeTestOutcome[], cases: JUnitCase[], summary: TestRunSummary): void {
    summary.resultSource = 'vscode';
    for (const o of outcomes) {
        count(summary, o.status);
        if (o.status === 'failed' || o.status === 'errored') {
            const c = matchCase(o, cases);
            summary.failures.push({
                test: o.labelPath.join(' › '),
                status: o.status,
                file: o.file,
                line: o.line,
                message: c?.message,
                stackTrace: truncateStackTrace(c?.stackTrace),
            });
        }
    }
    limitFailures(summary);
}

export function summarizeJUnitCases(cases: JUnitCase[], summary: TestRunSummary): void {
    summary.resultSource = 'junit-xml';
    for (const c of cases) {
        count(summary, c.status);
        if (c.status === 'failed' || c.status === 'errored') {
            summary.failures.push({
                test: `${c.className}#${c.name}`,
                status: c.status,
                message: c.message,
                stackTrace: truncateStackTrace(c.stackTrace),
            });
        }
    }
    limitFailures(summary);
}

type TriggerResult = { label: string; results: unknown[]; usedRunAll: boolean; undiscovered?: string[]; errors?: string[]; single?: SingleTestsResult } | { error: string };

/** Whether the run uses `runTestFiles`, which can be cancelled on its own. */
const usesTool = (input: RunTestsInput) => !!input.testNames?.length || (!!input.filePaths && canRunTestFiles());

/** The absolute paths of `filePaths`, without duplicates. */
const resolveFilePaths = (input: RunTestsInput) => [...new Set((input.filePaths ?? []).map(resolveFilePath).map(f => path.normalize(f)))];

async function checkInput(input: RunTestsInput): Promise<string | undefined> {
    if (input.filePath && input.filePaths) {
        return 'Pass either filePath or filePaths, not both.';
    }
    if (input.testNames?.length && !input.filePaths && !input.filePath?.endsWith('.java')) {
        return 'testNames requires filePath or filePaths to be the .java files with the tests.';
    }
    const files = resolveFilePaths(input);
    const notJava = files.filter(f => !f.endsWith('.java'));
    if (notJava.length) {
        return `filePaths must be .java files: ${notJava.join(', ')}. To run a folder, pass it in filePath.`;
    }
    const exists = await Promise.all(
        files.map(f =>
            vscode.workspace.fs.stat(vscode.Uri.file(f)).then(
                () => true,
                () => false,
            ),
        ),
    );
    const missing = files.filter((_, i) => !exists[i]);
    return missing.length ? `No such file: ${missing.join(', ')}. No tests were run.` : undefined;
}

let activeRuns = 0;
let filteredRunActive = false;

/**
 * Like triggerRun, but applies `input.tags`. The filter is a setting shared by all runs, so a filtered
 * run must not overlap with any other. Settles when the run ends, even if the caller stopped waiting earlier.
 */
async function triggerFilteredRun(input: RunTestsInput, stop: AbortSignal): Promise<TriggerResult> {
    const tags = input.tags ?? [];
    const invalid = await checkInput(input);
    if (invalid) {
        return { error: invalid };
    }
    if (filteredRunActive || (tags.length && activeRuns)) {
        return { error: 'Another test run is still in progress and cannot be combined with a tag filter. Try again when it has finished.' };
    }
    const javaTests = vscode.extensions.getExtension(JAVA_TEST_EXTENSION);
    if (tags.length && !javaTests) {
        return { error: `Filtering by tag requires the Test Runner for Java extension (${JAVA_TEST_EXTENSION}).` };
    }
    activeRuns++;
    filteredRunActive = tags.length > 0;
    try {
        const active = input.scope === 'activeFile' ? vscode.window.activeTextEditor?.document.uri : undefined;
        const targets = input.filePaths
            ? resolveFilePaths(input).map(f => vscode.Uri.file(f))
            : input.filePath
              ? [vscode.Uri.file(resolveFilePath(input.filePath))]
              : active
                ? [active]
                : [];
        const undiscovered = javaTests ? await discoverNewTests(targets.map(t => t.fsPath), stop) : [];
        const folders = [...new Set(targets.flatMap(t => vscode.workspace.getWorkspaceFolder(t) ?? []))];
        const run = () => allowBuildErrors(() => triggerRun(input, stop));
        const errors = filesWithErrors();
        const result = tags.length ? await withTagFilter(folders.length ? folders : (vscode.workspace.workspaceFolders ?? []), tags, run) : await run();
        return 'error' in result ? result : { ...result, undiscovered, errors };
    } finally {
        activeRuns--;
        filteredRunActive = false;
    }
}

/** Starts the run through VS Code's Test Runner and returns the serialized results when VS Code provides them. */
async function triggerRun(input: RunTestsInput, stop: AbortSignal): Promise<TriggerResult> {
    if (stop.aborted) {
        return { label: input.scope, results: [], usedRunAll: false };
    }
    if (usesTool(input)) {
        const files = input.filePaths ? resolveFilePaths(input) : [resolveFilePath(input.filePath!)];
        const names = input.testNames?.length ? input.testNames : undefined;
        const single = await runTestFiles(files, names, stop);
        const label = () => (names && !('error' in single) ? `tests:${single.tests.join(', ')}` : `files:${files.join(', ')}`);
        return 'error' in single ? single : { label: label(), results: [], usedRunAll: false, single };
    }
    if (input.filePaths) {
        // Older versions of VS Code: one run per file.
        const files = resolveFilePaths(input);
        const results: unknown[] = [];
        for (const file of files) {
            if (stop.aborted) {
                break;
            }
            results.push(await vscode.commands.executeCommand('testing.run.uri', vscode.Uri.file(file)));
        }
        return { label: `files:${files.join(', ')}`, results, usedRunAll: false };
    }
    if (input.filePath) {
        const target = resolveFilePath(input.filePath);
        return { label: `path:${target}`, results: [await vscode.commands.executeCommand('testing.run.uri', vscode.Uri.file(target))], usedRunAll: false };
    }
    if (input.scope === 'activeFile') {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return { error: 'No active editor in VS Code. Pass filePath instead.' };
        }
        return { label: `activeFile:${editor.document.uri.fsPath}`, results: [await vscode.commands.executeCommand('testing.runCurrentFile')], usedRunAll: false };
    }
    const results: unknown[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (stop.aborted) {
            break;
        }
        results.push(await vscode.commands.executeCommand('testing.run.uri', folder.uri));
    }
    if (stop.aborted || results.some(isSerializedTestResult)) {
        return { label: 'all', results, usedRunAll: false };
    }
    // Fallback: the generic command awaits the run but returns no result.
    await vscode.commands.executeCommand('testing.runAll');
    return { label: 'all', results: [], usedRunAll: true };
}

/** Runs the tests. When the timeout expires or `signal` is aborted, the run is cancelled and the results so far are returned. */
export async function runJavaTests(input: RunTestsInput, signal: AbortSignal): Promise<TestRunSummary> {
    const startMs = Date.now();
    const scopeLabel = input.filePaths ? `files:${input.filePaths.join(', ')}` : input.filePath ? `path:${input.filePath}` : input.scope;
    const timeout = AbortSignal.timeout(input.timeoutSeconds * 1000);
    const stop = AbortSignal.any([signal, timeout]);

    const running = triggerFilteredRun(input, stop);
    const stopped = await Promise.race([
        running.then(() => false),
        new Promise<true>(resolve => (stop.aborted ? resolve(true) : stop.addEventListener('abort', () => resolve(true), { once: true }))),
    ]);
    const stopStatus = signal.aborted ? 'cancelled' : 'timeout';
    const stopReason = signal.aborted ? 'The test run was cancelled.' : `The test run did not finish within ${input.timeoutSeconds}s and was cancelled.`;

    // `stop` already cancels a run by the tool. Cancelling all runs would stop those of the user too.
    if (stopped && !(await (usesTool(input) ? endsInTime(running) : cancelRuns(running)))) {
        const summary = emptySummary(scopeLabel, startMs, input.tags);
        summary.status = stopStatus;
        summary.note = `${stopReason} It has not ended yet; check the Test Results view in VS Code.`;
        return summary;
    }
    const run = await running;
    if ('error' in run) {
        const summary = emptySummary(scopeLabel, startMs, input.tags);
        summary.status = 'noTests';
        summary.note = run.error;
        return summary;
    }

    const summary = emptySummary(run.label, startMs, input.tags);
    const outcomes = run.results.flatMap(extractOutcomes);
    const reports = await findFreshReports(input.reportGlob, startMs);
    if (reports.files.length) {
        summary.reports = reports.files;
    }

    if (run.single) {
        const { tests, passed, failures } = run.single;
        summary.resultSource = 'vscode';
        summary.passed = passed;
        summary.failed = failures.length;
        summary.total = Math.max(tests.length, passed + failures.length);
        summary.notRun = summary.total - passed - failures.length;
        summary.failures = failures.map(f => ({ ...f, stackTrace: truncateStackTrace(f.stackTrace) }));
        limitFailures(summary);
        if (summary.notRun) {
            summary.note = 'Disabled tests, and those excluded by tags, are counted as notRun.';
        }
    } else if (outcomes.length) {
        summarizeVsCodeOutcomes(outcomes, reports.cases, summary);
        if (summary.failures.some(f => !f.message)) {
            summary.note =
                'VS Code returned no failure messages for this run. To get them, run the failing tests again with filePaths, or with filePath and testNames.';
        }
    } else if (reports.cases.length) {
        summarizeJUnitCases(reports.cases, summary);
    } else if (run.usedRunAll) {
        summary.status = 'triggered';
        summary.note =
            "Tests were run with VS Code's Test Runner ('testing.runAll'), but VS Code returned no results and no fresh JUnit XML reports were found. " +
            'If no tests were discovered, make sure the Java and Test Runner for Java extensions are installed and the project has finished loading.';
    } else {
        summary.status = 'noTests';
        summary.note = input.tags?.length ? 'No test in this scope matches the tags.' : 'VS Code found no tests to run for this scope.';
    }
    if (run.undiscovered?.length) {
        summary.note = `VS Code has not discovered the tests in these files, so they did not run: ${run.undiscovered.join(', ')}. ${summary.note ?? ''}`.trim();
    }
    if (run.errors?.length) {
        const listed = run.errors.slice(0, 5).join(', ') + (run.errors.length > 5 ? ', ...' : '');
        summary.note = `The tests ran although there are compile errors, which can make them fail: ${listed}. ${summary.note ?? ''}`.trim();
    }
    if (stopped) {
        summary.status = stopStatus;
        summary.note = `${stopReason} The results are incomplete.`;
    }
    summary.durationMs = Date.now() - startMs;
    return summary;
}

export function registerTestRunnerTool(server: McpServer): void {
    server.registerTool(
        'run_java_tests',
        {
            title: 'Run Java tests',
            description:
                "Runs Java tests through VS Code's Test Runner (Test Runner for Java) and returns a pass/fail summary with the failing tests and their locations. " +
                'To run several test classes, pass all of them in filePaths in one call instead of calling the tool repeatedly: they share one JVM. ' +
                'Failure messages and stack traces are included when running with filePaths or testNames, or when fresh JUnit XML reports (Maven Surefire / Gradle) are available.',
            inputSchema: z.object({
                scope: z.enum(['all', 'activeFile']).default('all').describe("'all' runs every test in the workspace; 'activeFile' runs the tests in the editor the user has open."),
                filePath: z.string().optional().describe('Run only the tests in this file or folder (absolute, or relative to the workspace). Overrides scope.'),
                filePaths: z
                    .array(z.string().min(1))
                    .min(1)
                    .optional()
                    .describe('Run the tests in these .java files together (absolute, or relative to the workspace). Use instead of filePath. timeoutSeconds applies to all of them together.'),
                testNames: z
                    .array(z.string().min(1))
                    .optional()
                    .describe("Run only these test methods, e.g. ['addsNumbers']. Requires filePath or filePaths to be the .java files that contain them; with several files, runs the methods with these names in any of them."),
                tags: z
                    .array(z.string().regex(/^\s*!?\s*[^\s!]/, 'must be a tag name, optionally prefixed with !'))
                    .optional()
                    .describe("Run only JUnit 5+ tests with at least one of these tags (@Tag). Prefix a tag with '!' to exclude it, e.g. ['fast', '!db']. Combines with scope, filePath and filePaths."),
                timeoutSeconds: z.number().int().min(1).max(3600).default(120).describe('The run is cancelled after this time and the results so far are returned.'),
                reportGlob: z.string().default(DEFAULT_REPORT_GLOB).describe('Glob for JUnit XML reports to read failure details from.'),
            }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (input, ctx) => {
            // ctx.mcpReq.signal aborts when the client drops the connection.
            const summary = await trackCall(ctx.mcpReq.id, cancelled => runJavaTests(input, AbortSignal.any([ctx.mcpReq.signal, cancelled])));
            return {
                content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
                structuredContent: summary as unknown as Record<string, unknown>,
            };
        },
    );
}
