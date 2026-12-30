import * as vscode from 'vscode';
import { currentTestIds, testPathsInFile, waitForTests } from './testDiscovery';
import type { TestFailure } from './testRunner';

/**
 * Runs single test methods, or several files at once. VS Code's commands either run one file or folder or return no
 * result, so this uses the `runTests` tool that VS Code provides for language models, and parses its text output.
 */
const TOOL = 'runTests';

export interface SingleTestsResult {
    /** The test methods that ran, e.g. 'com.example.FooTest#bar()'. */
    tests: string[];
    passed: number;
    failures: TestFailure[];
}

/** The test methods among these ids, which look like 'project@com.example.FooTest#bar()'. */
function testMethods(ids: string[]): { test: string; method: string }[] {
    return ids.flatMap(id => {
        const m = /@([^@#]*)#([^#(]+)(\([^#]*)?$/.exec(id);
        return m ? [{ test: `${m[1]}#${m[2]}${m[3] ?? ''}`, method: m[2] }] : [];
    });
}

/** The class part of a test id, including the project: a class name can occur in several projects. */
const classOfTest = (id: string) => id.replace(/#.*$/s, '');

/** Finds the tests with exactly these method names. */
export function matchTestNames(ids: string[], names: string[]): { matched: string[]; unknown: string[] } {
    const methods = testMethods(ids);
    const wanted = names.map(n => n.trim().replace(/\(.*$/, '').replace(/^.*[#.]/, ''));
    return {
        matched: methods.filter(m => wanted.includes(m.method)).map(m => m.test),
        unknown: names.filter((_, i) => !methods.some(m => m.method === wanted[i])),
    };
}

function decode(html: string): string {
    return html
        .replace(/<br\s*\/?>/g, '\n')
        .replace(/\[([^\]]*)\]\(command:[^\s()]*(?:\([^\s()]*\)[^\s()]*)*\)/g, '$1')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1')
        .trim();
}

/** Parses the output of VS Code's runTests tool. It lacks the files, so `fileOf` looks them up by test id. Undefined if it contains no result. */
export function parseToolOutput(text: string, fileOf: (testId: string) => string | undefined): Omit<SingleTestsResult, 'tests'> | undefined {
    const summary = /<summary passed=(\d+) failed=(\d+)/.exec(text);
    if (!summary) {
        return undefined;
    }
    const failures = [...text.matchAll(/<testFailure name="([^"]*)"[^>]*>([\s\S]*?)<\/testFailure>/g)].map(([, name, body]): TestFailure => {
        const details = decode(/<message>([\s\S]*?)<\/message>/.exec(body)?.[1] ?? '');
        const stackStart = details.search(/\n\s*at /);
        const id = decode(name);
        const file = fileOf(id);
        const fileName = file?.replace(/^.*[\\/]/, '');
        const line = fileName && details.split(`${fileName}:`)[1]?.match(/^\d+/)?.[0];
        return {
            test: id.replace(/^.*@/, ''),
            status: 'failed',
            file,
            line: line ? Number(line) : undefined,
            message: (stackStart < 0 ? details : details.slice(0, stackStart)) || undefined,
            stackTrace: stackStart < 0 ? undefined : details.slice(stackStart + 1),
        };
    });
    return { passed: Number(summary[1]), failures };
}

/** Whether this version of VS Code has the tool that `runTestFiles` needs. */
export const canRunTestFiles = () => vscode.lm.tools.some(t => t.name === TOOL);

/** Runs the test methods with these names in the files, or all tests in the files, as one test run. */
export async function runTestFiles(files: string[], names: string[] | undefined, stop: AbortSignal): Promise<SingleTestsResult | { error: string }> {
    if (!canRunTestFiles()) {
        return { error: 'This version of VS Code cannot run single tests. Omit testNames to run the whole file.' };
    }
    const ids: string[] = [];
    const fileOfClass = new Map<string, string>();
    const empty: string[] = [];
    for (const file of files) {
        const inFile = await currentTestIds(file, stop);
        if (names && inFile.length) {
            const requested = inFile.filter(id => matchTestNames([id], names).matched.length);
            if (!(await waitForTests(file, requested, stop)) && !stop.aborted) {
                return { error: `VS Code has not noticed the latest changes in ${file} yet. No tests were run; try again, or omit testNames.` };
            }
            // VS Code also knows inherited tests.
            const known = (await testPathsInFile(file)).map(path => path[path.length - 1]);
            inFile.push(...known.filter(id => !inFile.includes(id)));
        }
        inFile.forEach(id => fileOfClass.set(classOfTest(id), file));
        ids.push(...inFile);
        if (!inFile.length) {
            empty.push(file);
        }
    }
    if (empty.length) {
        return { error: `VS Code found no tests in ${empty.join(', ')}. No tests were run.` };
    }
    const { matched, unknown } = names ? matchTestNames(ids, names) : { matched: testMethods(ids).map(m => m.test), unknown: [] };
    if (unknown.length) {
        return { error: `No such test method in ${files.join(', ')}: ${unknown.join(', ')}` };
    }
    const nothingRan = { tests: matched, passed: 0, failures: [] };
    if (stop.aborted) {
        return nothingRan;
    }
    const cancellation = new vscode.CancellationTokenSource();
    const cancel = () => cancellation.cancel();
    stop.addEventListener('abort', cancel, { once: true });
    try {
        // The tool matches substrings of the labels, which look like 'bar()'.
        const testNames = names && [...new Set(matched.map(t => t.replace(/^.*#/, '').replace(/\(.*$/, '(')))];
        const input = { files, ...(testNames ? { testNames } : {}) };
        const result = await vscode.lm.invokeTool(TOOL, { input, toolInvocationToken: undefined }, cancellation.token);
        const text = result.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('\n');
        const parsed = parseToolOutput(text, id => (files.length === 1 ? files[0] : fileOfClass.get(classOfTest(id))));
        if (parsed) {
            return { tests: matched, ...parsed };
        }
        return stop.aborted ? nothingRan : { error: `VS Code did not run the tests: ${text}` };
    } catch (err) {
        if (stop.aborted) {
            return nothingRan;
        }
        throw err;
    } finally {
        stop.removeEventListener('abort', cancel);
        cancellation.dispose();
    }
}
