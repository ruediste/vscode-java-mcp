/**
 * Interprets the value returned by VS Code's `testing.run.uri` /
 * `testing.runCurrentFile` commands. Inside the workbench these return an
 * `ITestResult`; crossing the extension-host RPC boundary it is serialized via
 * its `toJSON()` into `ISerializedTestResults` (states, no messages).
 * This is not a documented API, so everything here is parsed defensively.
 */

// Mirrors vscode/src/vs/workbench/contrib/testing/common/testTypes.ts TestResultState.
const enum TestResultState {
    Unset = 0,
    Queued = 1,
    Running = 2,
    Passed = 3,
    Failed = 4,
    Skipped = 5,
    Errored = 6,
}

/** VS Code joins the segments of a test id with a NUL character. */
const TEST_ID_SEPARATOR = '\0';

export type TestStatus = 'passed' | 'failed' | 'errored' | 'skipped' | 'notRun';

export interface VsCodeTestOutcome {
    id: string;
    /** Labels from the controller root down to the test, e.g. ['demo', 'com.example', 'FooTest', 'testBar()']. */
    labelPath: string[];
    status: TestStatus;
    file?: string;
    /** 1-based line of the test declaration. */
    line?: number;
    durationMs?: number;
}

interface SerializedItem {
    item?: { extId?: unknown; label?: unknown; uri?: { scheme?: string; path?: string; fsPath?: string } | null; range?: { startLineNumber?: number } | null };
    tasks?: Array<{ state?: unknown; duration?: unknown }>;
}

export function isSerializedTestResult(value: unknown): value is { items: SerializedItem[] } {
    return !!value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items);
}

function statusFromTasks(tasks: SerializedItem['tasks']): TestStatus {
    const states = (tasks ?? []).map(t => Number(t.state));
    if (states.includes(TestResultState.Errored)) {
        return 'errored';
    }
    if (states.includes(TestResultState.Failed)) {
        return 'failed';
    }
    if (states.includes(TestResultState.Passed)) {
        return 'passed';
    }
    if (states.includes(TestResultState.Skipped)) {
        return 'skipped';
    }
    return 'notRun';
}

function uriToPath(uri: NonNullable<SerializedItem['item']>['uri']): string | undefined {
    if (!uri || (uri.scheme && uri.scheme !== 'file')) {
        return undefined;
    }
    if (uri.fsPath) {
        return uri.fsPath;
    }
    if (!uri.path) {
        return undefined;
    }
    // Windows: '/c:/foo' → 'c:/foo'
    return /^\/[a-zA-Z]:/.test(uri.path) ? uri.path.slice(1) : uri.path;
}

/** Extracts leaf test outcomes (tests without child tests) from a serialized test result. */
export function extractOutcomes(result: unknown): VsCodeTestOutcome[] {
    if (!isSerializedTestResult(result)) {
        return [];
    }
    const items = result.items.filter(i => typeof i?.item?.extId === 'string');
    const labels = new Map<string, string>();
    for (const i of items) {
        labels.set(i.item!.extId as string, String(i.item!.label ?? ''));
    }
    const ids = [...labels.keys()];
    const outcomes: VsCodeTestOutcome[] = [];
    for (const i of items) {
        const id = i.item!.extId as string;
        const isParent = ids.some(other => other.startsWith(id + TEST_ID_SEPARATOR));
        if (isParent) {
            continue;
        }
        const segments = id.split(TEST_ID_SEPARATOR);
        const labelPath: string[] = [];
        for (let n = 2; n <= segments.length; n++) {
            const label = labels.get(segments.slice(0, n).join(TEST_ID_SEPARATOR));
            if (label) {
                labelPath.push(label);
            }
        }
        const startLine = i.item!.range?.startLineNumber;
        const durations = (i.tasks ?? []).map(t => Number(t.duration)).filter(d => Number.isFinite(d));
        outcomes.push({
            id,
            labelPath: labelPath.length ? labelPath : [String(i.item!.label ?? id)],
            status: statusFromTasks(i.tasks),
            file: uriToPath(i.item!.uri),
            // Monaco IRange line numbers are already 1-based.
            line: typeof startLine === 'number' ? startLine : undefined,
            durationMs: durations.length ? durations.reduce((a, b) => a + b, 0) : undefined,
        });
    }
    return outcomes;
}
