import * as vscode from 'vscode';
import type { TestFailure } from './testRunner';

/**
 * Runs single test methods. VS Code's commands either run a whole file or return no result, so this uses
 * the `runTests` tool that VS Code provides for language models, and parses its text output.
 */
const TOOL = 'runTests';

export interface SingleTestsResult {
    /** The test methods that ran, e.g. 'com.example.FooTest#bar()'. */
    tests: string[];
    passed: number;
    failures: TestFailure[];
}

/** Finds the tests in the file with exactly these method names. Ids look like 'project@com.example.FooTest#bar()'. */
export function matchTestNames(ids: string[], names: string[]): { matched: string[]; unknown: string[] } {
    const methods = ids.flatMap(id => {
        const m = /@([^@#]*)#([^#(]+)(\([^#]*)?$/.exec(id);
        return m ? [{ test: `${m[1]}#${m[2]}${m[3] ?? ''}`, method: m[2] }] : [];
    });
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

/** Parses the output of VS Code's runTests tool. Undefined if it contains no result. */
export function parseToolOutput(text: string, file: string): Omit<SingleTestsResult, 'tests'> | undefined {
    const summary = /<summary passed=(\d+) failed=(\d+)/.exec(text);
    if (!summary) {
        return undefined;
    }
    const failures = [...text.matchAll(/<testFailure name="([^"]*)"[^>]*>([\s\S]*?)<\/testFailure>/g)].map(([, name, body]): TestFailure => {
        const details = decode(/<message>([\s\S]*?)<\/message>/.exec(body)?.[1] ?? '');
        const stackStart = details.search(/\n\s*at /);
        const fileName = file.replace(/^.*[\\/]/, '');
        const line = details.split(`${fileName}:`)[1]?.match(/^\d+/)?.[0];
        return {
            test: decode(name).replace(/^.*@/, ''),
            status: 'failed',
            file,
            line: line ? Number(line) : undefined,
            message: (stackStart < 0 ? details : details.slice(0, stackStart)) || undefined,
            stackTrace: stackStart < 0 ? undefined : details.slice(stackStart + 1),
        };
    });
    return { passed: Number(summary[1]), failures };
}

export async function runSingleTests(file: string, names: string[], stop: AbortSignal): Promise<SingleTestsResult | { error: string }> {
    if (!vscode.lm.tools.some(t => t.name === TOOL)) {
        return { error: 'This version of VS Code cannot run single tests. Omit testNames to run the whole file.' };
    }
    const items = await vscode.commands.executeCommand<string[][]>('vscode.testing.getTestsInFile', vscode.Uri.file(file));
    const { matched, unknown } = matchTestNames(items.map(path => path[path.length - 1]), names);
    if (unknown.length) {
        return { error: `No such test method in ${file}: ${unknown.join(', ')}` };
    }
    const cancellation = new vscode.CancellationTokenSource();
    const cancel = () => cancellation.cancel();
    stop.addEventListener('abort', cancel, { once: true });
    try {
        // The tool matches substrings of the labels, which look like 'bar()'.
        const testNames = [...new Set(matched.map(t => t.replace(/^.*#/, '').replace(/\(.*$/, '(')))];
        const result = await vscode.lm.invokeTool(TOOL, { input: { files: [file], testNames }, toolInvocationToken: undefined }, cancellation.token);
        const text = result.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('\n');
        const parsed = parseToolOutput(text, file);
        return parsed ? { tests: matched, ...parsed } : { error: `VS Code did not run the tests: ${text}` };
    } catch (err) {
        if (stop.aborted) {
            return { tests: matched, passed: 0, failures: [] };
        }
        throw err;
    } finally {
        stop.removeEventListener('abort', cancel);
        cancellation.dispose();
    }
}
