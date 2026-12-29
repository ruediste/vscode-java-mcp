import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { JUnitCase, parseJUnitXml, truncateStackTrace } from './junitXml';
import { extractOutcomes, isSerializedTestResult, TestStatus, VsCodeTestOutcome } from './testResults';

export const DEFAULT_REPORT_GLOB = '**/{TEST-*.xml,test-results/**/*.xml}';
const MAX_FAILURES_LISTED = 50;

export interface TestFailure {
    test: string;
    status: 'failed' | 'errored';
    file?: string;
    line?: number;
    message?: string;
    stackTrace?: string;
}

export interface TestRunSummary {
    status: 'completed' | 'timeout' | 'noTests' | 'triggered';
    resultSource: 'vscode' | 'junit-xml' | 'none';
    scope: string;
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
    timeoutSeconds: number;
    reportGlob: string;
}

class Timeout {
    readonly timedOut = true;
}

function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T | Timeout> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Timeout()), ms);
        p.then(
            v => {
                clearTimeout(timer);
                resolve(v);
            },
            e => {
                clearTimeout(timer);
                reject(e);
            },
        );
    });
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

function emptySummary(scope: string, startMs: number): TestRunSummary {
    return { status: 'completed', resultSource: 'none', scope, durationMs: Date.now() - startMs, total: 0, passed: 0, failed: 0, errored: 0, skipped: 0, notRun: 0, failures: [] };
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

/** Starts the run through VS Code's Test Runner and returns the serialized results when VS Code provides them. */
async function triggerRun(input: RunTestsInput): Promise<{ label: string; results: unknown[]; usedRunAll: boolean } | { error: string }> {
    if (input.filePath) {
        const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
        const target = path.isAbsolute(input.filePath) ? input.filePath : path.join(folders[0] ?? '', input.filePath);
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
        results.push(await vscode.commands.executeCommand('testing.run.uri', folder.uri));
    }
    if (results.some(isSerializedTestResult)) {
        return { label: 'all', results, usedRunAll: false };
    }
    // Fallback: the generic command awaits the run but returns no result.
    await vscode.commands.executeCommand('testing.runAll');
    return { label: 'all', results: [], usedRunAll: true };
}

export async function runJavaTests(input: RunTestsInput): Promise<TestRunSummary> {
    const startMs = Date.now();
    const scopeLabel = input.filePath ? `path:${input.filePath}` : input.scope;
    const run = await withTimeout(triggerRun(input), input.timeoutSeconds * 1000);

    if (run instanceof Timeout) {
        const summary = emptySummary(scopeLabel, startMs);
        summary.status = 'timeout';
        summary.note = `The test run did not finish within ${input.timeoutSeconds}s. It keeps running in VS Code; call again with a larger timeoutSeconds or check the Test Results view.`;
        return summary;
    }
    if ('error' in run) {
        const summary = emptySummary(scopeLabel, startMs);
        summary.status = 'noTests';
        summary.note = run.error;
        return summary;
    }

    const summary = emptySummary(run.label, startMs);
    const outcomes = run.results.flatMap(extractOutcomes);
    const reports = await findFreshReports(input.reportGlob, startMs);
    if (reports.files.length) {
        summary.reports = reports.files;
    }

    if (outcomes.length) {
        summarizeVsCodeOutcomes(outcomes, reports.cases, summary);
        if (summary.failures.some(f => !f.message)) {
            summary.note =
                'VS Code returns test states but not failure messages. Open the failing test in VS Code (Test Results view) for details, or run the build tool (mvn test / gradle test) to get JUnit XML messages.';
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
        summary.note = 'VS Code found no tests to run for this scope.';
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
                'Failure messages and stack traces are included when fresh JUnit XML reports (Maven Surefire / Gradle) are available.',
            inputSchema: z.object({
                scope: z.enum(['all', 'activeFile']).default('all').describe("'all' runs every test in the workspace; 'activeFile' runs the tests in the editor the user has open."),
                filePath: z.string().optional().describe('Run only the tests in this file or folder (absolute, or relative to the workspace). Overrides scope.'),
                timeoutSeconds: z.number().int().min(1).max(3600).default(120),
                reportGlob: z.string().default(DEFAULT_REPORT_GLOB).describe('Glob for JUnit XML reports to read failure details from.'),
            }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async input => {
            const summary = await runJavaTests(input);
            return {
                content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
                structuredContent: summary as unknown as Record<string, unknown>,
            };
        },
    );
}
