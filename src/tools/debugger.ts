import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { allowBuildErrors, filesWithErrors } from './buildErrors';
import { trackCall } from './calls';
import {
    activeSessions,
    addAgentBreakpoints,
    allSessions,
    ALL_EXCEPTIONS,
    cleanUp,
    getExceptions,
    isAgentBreakpoint,
    removeAgentBreakpoints,
    setExceptions,
    startingSessions,
    UNCAUGHT,
    waitUntil,
    type JavaDebugSession,
    type Stop,
} from './debugSessions';
import { describeOutput, describeStop, evaluateAll, locationOf, readStop, request, waitForStop, workspaceFile, type Evaluated, type StoppedAt } from './debugState';
import { withDocuments } from './documents';
import { updateDiagnostics } from './javaBuild';
import { JAVA_TEST_EXTENSION } from './javaExtension';
import { resolveFilePath } from './paths';
import { prepareJavaServer, toolResult } from './refactoring';
import { matchTestNames } from './singleTests';
import { findType, isType, qualifiedName, resolveSymbol } from './symbols';
import { isIdentifier, parseSymbol } from './symbolSpec';
import { discoverNewTests, testPathsInFile } from './testDiscovery';

const DEBUG_EXTENSION = 'vscjava.vscode-java-debug';
/** VS Code's TestRunProfileKind for debugging, as used by its commands. */
const DEBUG_PROFILE = 4;
const STOP_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 1500;
const VERIFY_TIMEOUT_MS = 5000;
const PAUSE_TIMEOUT_MS = 2000;
const REENTER_TIMEOUT_MS = 2000;
const REPLACE_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 60_000;
const MAX_PAUSED_THREADS = 40;

const breakpointInput = z.object({
    filePath: z.string().optional().describe('The .java file (absolute, or relative to the workspace). Requires line, unless symbol is given.'),
    line: z.number().int().min(1).optional().describe('1-based line with code. The program stops before it is executed.'),
    symbol: z
        .string()
        .optional()
        .describe("Instead of a line: a method to stop at when it is entered, such as 'com.acme.Foo#bar' or 'Foo#bar(String)'. Methods of libraries are possible too."),
    condition: z.string().optional().describe("Java expression; stop only if it is true, e.g. 'id == 42 && name != null'."),
    hitCount: z.number().int().min(1).optional().describe('Stop only at the n-th time.'),
    logMessage: z.string().optional().describe("Print this instead of stopping, e.g. 'id is {id}'. The text is returned in output."),
});

type BreakpointInput = z.infer<typeof breakpointInput>;

const evaluateInput = z
    .array(z.string().min(1))
    .max(20)
    .default([])
    .describe("Java expressions to evaluate at the stop, e.g. ['order.getItems().size()', 'this.cache']. Methods are really called, with their side effects.");
const depthInput = z.number().int().min(0).max(5).default(1).describe('How many levels of fields and elements of objects to include in the variables.');
const exceptionsInput = z
    .array(z.string().min(1))
    .describe(
        "Exceptions to stop at when they are thrown: qualified class names, which include subclasses; '*' for all RuntimeExceptions and AssertionErrors; or 'uncaught' for those that nothing catches. " +
            'Exceptions without any code of the workspace on the stack are skipped.',
    );
const sessionInput = z.string().optional().describe('Id of the session, as returned by other tools. Only needed if there are several.');

const describeSession = (s: JavaDebugSession) => ({ id: s.id, name: s.vs.name, ...(s.byAgent ? {} : { startedByUser: true }) });

/** 'java.util.Map.Entry' to 'java.util.Map$Entry', as package names are in lower case. */
export function toBinaryName(name: string): string {
    const [, packageAndTop, nested] = /^((?:[^.\p{Lu}][^.]*\.)*[^.]+)(.*)$/u.exec(name)!;
    return packageAndTop + nested.replace(/\./g, '$');
}

async function toBreakpoint(input: BreakpointInput): Promise<vscode.Breakpoint> {
    const hitCondition = input.hitCount?.toString();
    const at = (uri: vscode.Uri, line: number) =>
        new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line, 0)), true, input.condition, hitCondition, input.logMessage);

    if (!input.symbol) {
        if (!input.filePath || !input.line) {
            throw new Error('A breakpoint needs either filePath and line, or symbol.');
        }
        const uri = vscode.Uri.file(resolveFilePath(input.filePath));
        await vscode.workspace.fs.stat(uri).then(undefined, () => {
            throw new Error(`The file does not exist: ${uri.fsPath}`);
        });
        return at(uri, input.line - 1);
    }
    const { symbol } = input;
    const spec = parseSymbol(symbol);
    if (!spec.member && !input.filePath) {
        throw new Error(`Breakpoints can only be set on methods and lines, not on '${symbol}'.`);
    }
    if (!input.filePath) {
        const type = await findType(spec.type);
        if (type.location.uri.scheme !== 'file') {
            const binaryName = toBinaryName(qualifiedName(type));
            return new vscode.FunctionBreakpoint(`${binaryName}#${spec.member}`, true, input.condition, hitCondition, input.logMessage);
        }
    }
    const { doc, position, declaration } = await resolveSymbol({ symbol, filePath: input.filePath });
    if (!declaration || isType(declaration) || !declaration.name.includes('(')) {
        throw new Error(`Breakpoints can only be set on methods and lines, not on '${symbol}'.`);
    }
    return at(doc.uri, position.line);
}

const toBreakpoints = (inputs: BreakpointInput[]) =>
    withDocuments(async () => {
        await prepareJavaServer(inputs.flatMap(b => (b.filePath ? [resolveFilePath(b.filePath)] : [])));
        const result: vscode.Breakpoint[] = [];
        for (const input of inputs) {
            result.push(await toBreakpoint(input));
        }
        return result;
    });

const isSource = (b: vscode.Breakpoint): b is vscode.SourceBreakpoint => b instanceof vscode.SourceBreakpoint;

function describeBreakpoint(b: vscode.Breakpoint): Record<string, unknown> {
    const where = isSource(b)
        ? { filePath: b.location.uri.fsPath, line: b.location.range.start.line + 1 }
        : { symbol: b instanceof vscode.FunctionBreakpoint ? b.functionName : b.id };
    return {
        ...where,
        ...(b.condition ? { condition: b.condition } : {}),
        ...(b.hitCondition ? { hitCount: b.hitCondition } : {}),
        ...(b.logMessage ? { logMessage: b.logMessage } : {}),
        ...(b.enabled ? {} : { enabled: false }),
        ...(isAgentBreakpoint(b) ? {} : { setByUser: true }),
    };
}

function statusOf(b: vscode.Breakpoint, sessions: JavaDebugSession[]) {
    const [key, line] = isSource(b) ? [b.location.uri.fsPath, b.location.range.start.line + 1] : ['', undefined];
    const name = b instanceof vscode.FunctionBreakpoint ? b.functionName : undefined;
    return sessions.flatMap(s => s.breakpoints.get(key) ?? []).filter(status => (name === undefined ? status.line === line : status.where === name));
}

/** The agent's breakpoints that the debugger could not set. */
function unverified(session: JavaDebugSession): { unverifiedBreakpoints?: object[] } {
    const list = vscode.debug.breakpoints
        .filter(b => isAgentBreakpoint(b))
        .flatMap(b => {
            const status = statusOf(b, [session]);
            return status.length && status.every(s => !s.verified) ? [{ ...describeBreakpoint(b), ...(status[0].message ? { message: status[0].message } : {}) }] : [];
        });
    return list.length ? { unverifiedBreakpoints: list } : {};
}

interface ReportOptions {
    evaluate: string[];
    depth: number;
    frame?: number;
}

async function report(session: JavaDebugSession, at: StoppedAt | undefined, options: ReportOptions): Promise<object> {
    const status = at ? 'stopped' : session.ended ? 'ended' : 'running';
    const state = at ? await describeStop(session, at, options) : {};
    const skipped = session.skippedExceptions;
    session.skippedExceptions = 0;
    return {
        status,
        session: describeSession(session),
        ...state,
        ...describeOutput(session),
        ...(at ? {} : unverified(session)),
        ...(skipped ? { skippedLibraryExceptions: skipped } : {}),
    };
}

interface LaunchConfiguration {
    name: string;
    type?: string;
    request?: string;
    /** Undefined for compound configurations. */
    configuration?: vscode.DebugConfiguration;
    folder?: vscode.WorkspaceFolder;
}

function launchConfigurations(): LaunchConfiguration[] {
    const scopes: Array<vscode.WorkspaceFolder | undefined> = [...(vscode.workspace.workspaceFolders ?? [])];
    return scopes.flatMap(folder => {
        const launch = vscode.workspace.getConfiguration('launch', folder);
        const single = (launch.get<vscode.DebugConfiguration[]>('configurations') ?? []).map(c => ({ name: c.name, type: c.type, request: c.request, configuration: c, folder }));
        const compounds = (launch.get<Array<{ name: string }>>('compounds') ?? []).map(c => ({ name: c.name, type: 'compound', folder }));
        return [...single, ...compounds];
    });
}

const listLaunchConfigurations = () => launchConfigurations().map(({ name, type, request, folder }) => ({ name, type, request, folder: folder?.name }));

interface StartInput {
    filePath?: string;
    testName?: string;
    launchConfig?: string;
    mainClass?: string;
    args?: string[];
    vmArgs?: string[];
    env?: Record<string, string>;
    attach?: { host: string; port: number };
    breakpoints: BreakpointInput[];
    stopOnExceptions?: string[];
    evaluate: string[];
    depth: number;
    endSession: boolean;
    parallel: boolean;
    timeoutSeconds: number;
}

/** Prepares the start. Returns a function that resolves when VS Code is done with starting, or with the test run. */
async function prepareStart(input: StartInput, stop: AbortSignal): Promise<() => Promise<string | undefined>> {
    if (input.filePath) {
        if (!vscode.extensions.getExtension(JAVA_TEST_EXTENSION)) {
            throw new Error(`Debugging tests requires the Test Runner for Java extension (${JAVA_TEST_EXTENSION}).`);
        }
        const file = resolveFilePath(input.filePath);
        if (!file.endsWith('.java')) {
            throw new Error('filePath must be the .java file with the test.');
        }
        await discoverNewTests(file, stop);
        const paths = await testPathsInFile(file);
        if (!paths.length) {
            throw new Error(`There are no tests in ${file}.`);
        }
        let ids = paths.filter(p => !paths.some(other => other.length < p.length && other.every((id, i) => id === p[i])));
        if (input.testName) {
            const last = (p: string[]) => p[p.length - 1];
            const { matched, unknown } = matchTestNames(paths.map(last), [input.testName]);
            if (unknown.length) {
                throw new Error(`There is no test ${input.testName} in ${file}. Tests: ${paths.map(p => last(p).replace(/^.*#/, '')).join(', ')}`);
            }
            ids = paths.filter(p => matched.some(m => last(p).endsWith(`@${m}`)));
        }
        return async () => {
            await vscode.commands.executeCommand('vscode.runTestsById', DEBUG_PROFILE, ...ids.map(p => p.join('\0')));
            return undefined;
        };
    }

    let folder = vscode.workspace.workspaceFolders?.[0];
    let configuration: vscode.DebugConfiguration | string;
    if (input.launchConfig) {
        const all = launchConfigurations();
        const found = all.filter(c => c.name === input.launchConfig);
        if (!found.length) {
            throw new Error(`There is no launch configuration '${input.launchConfig}'. Available: ${all.map(c => c.name).join(', ') || 'none'}`);
        }
        folder = found[0].folder;
        const { configuration: single } = found[0];
        if (single && single.type !== 'java') {
            throw new Error(`The launch configuration '${single.name}' is not for Java but for '${single.type}'.`);
        }
        // Output in a terminal could not be returned.
        configuration = !single ? found[0].name : single.request === 'launch' ? { ...single, console: single.console ?? 'internalConsole' } : single;
    } else if (input.mainClass) {
        const type = await findType(input.mainClass);
        folder = vscode.workspace.getWorkspaceFolder(type.location.uri) ?? folder;
        configuration = {
            type: 'java',
            request: 'launch',
            name: type.name,
            mainClass: qualifiedName(type),
            console: 'internalConsole',
            ...(input.args ? { args: input.args } : {}),
            ...(input.vmArgs ? { vmArgs: input.vmArgs } : {}),
            ...(input.env ? { env: input.env } : {}),
        };
    } else {
        const { host, port } = input.attach!;
        configuration = { type: 'java', request: 'attach', name: `Attach to ${host}:${port}`, hostName: host, port };
    }
    return async () => {
        const started = await vscode.debug.startDebugging(folder, configuration);
        return started ? undefined : 'VS Code could not start the program. It may show an error message to the user.';
    };
}

async function endSessions(sessions: JavaDebugSession[]): Promise<void> {
    await Promise.all(sessions.map(s => vscode.debug.stopDebugging(s.vs)));
    await waitUntil(() => sessions.every(s => s.ended), STOP_TIMEOUT_MS);
}

async function startDebugging(input: StartInput, signal: AbortSignal): Promise<object> {
    if (!vscode.extensions.getExtension(DEBUG_EXTENSION)) {
        throw new Error(`This requires the Debugger for Java extension (${DEBUG_EXTENSION}).`);
    }
    if ([input.filePath, input.launchConfig, input.mainClass, input.attach].filter(Boolean).length !== 1) {
        throw new Error('Pass exactly one of filePath, launchConfig, mainClass and attach.');
    }
    if (!input.parallel) {
        const active = activeSessions();
        const users = active.find(s => !s.byAgent);
        if (users) {
            throw new Error(`The user is debugging '${users.vs.name}'. Pass parallel: true to start another session anyway.`);
        }
        await endSessions(active);
        await cleanUp();
    }

    const deadline = Date.now() + input.timeoutSeconds * 1000;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(input.timeoutSeconds * 1000)]);
    const breakpoints = input.breakpoints.length ? await toBreakpoints(input.breakpoints) : [];
    await prepareJavaServer(input.filePath ? [resolveFilePath(input.filePath)] : []);
    const start = await prepareStart(input, stop);
    if (stop.aborted) {
        throw new Error('The time was not enough to build the workspace. Nothing was started; try again with a higher timeoutSeconds.');
    }

    const before = new Set(allSessions());
    const started = () => allSessions().filter(s => !before.has(s) && s.byAgent);
    try {
        return await startingSessions(async () => {
            // A test without breakpoints is debugged to find out why it fails.
            const exceptions = input.stopOnExceptions ?? (input.breakpoints.length || input.attach ? [] : input.filePath ? ['*'] : [UNCAUGHT]);
            await setExceptions(exceptions);
            addAgentBreakpoints(breakpoints);

            let failure: string | undefined;
            let finished = false;
            await allowBuildErrors(async () => {
                const running = start().then(
                    message => (failure = message),
                    err => (failure = err instanceof Error ? err.message : String(err)),
                );
                void running.finally(() => (finished = true));
                // The setting is only needed until the program starts.
                await waitUntil(() => finished || started().length > 0, deadline - Date.now(), stop);
            });
            const found = await waitForStop(started, () => finished && started().every(s => s.ended), deadline - Date.now(), stop);
            if (signal.aborted) {
                await endSessions(started());
                throw new Error('Cancelled.');
            }
            const session = found?.session ?? started().find(s => !s.ended) ?? started().pop();
            if (!session) {
                throw new Error(
                    failure ??
                        (finished
                            ? 'No Java program was started. VS Code may show an error message to the user.'
                            : `The program did not start within ${input.timeoutSeconds}s. VS Code may be waiting for the user, or running a task before the start.`),
                );
            }
            const state = await report(session, found?.at, input);
            if (input.endSession) {
                await endSessions(started());
                return { ...state, session: undefined, note: 'The session was ended.' };
            }
            return state;
        });
    } finally {
        await cleanUp();
    }
}

function selectSession(id: string | undefined): JavaDebugSession {
    const active = activeSessions();
    if (id !== undefined) {
        const session = active.find(s => s.id === id);
        if (!session) {
            throw new Error(`There is no session ${id}. Active sessions: ${JSON.stringify(active.map(describeSession))}`);
        }
        return session;
    }
    if (!active.length) {
        throw new Error('No Java debug session is active. Start one with start_java_debugging.');
    }
    const stopped = active.filter(s => s.stops.size);
    const candidates = stopped.length ? stopped : active;
    if (candidates.length > 1) {
        throw new Error(`There are several sessions, pass one: ${JSON.stringify(candidates.map(describeSession))}`);
    }
    return candidates[0];
}

function selectStop(session: JavaDebugSession, threadId: number | undefined): Stop {
    const stop = threadId === undefined ? session.lastStop : session.stops.get(threadId);
    if (!stop) {
        throw new Error(threadId === undefined ? "The program is running. Use the action 'pause' to stop it." : `The thread ${threadId} is not stopped.`);
    }
    return stop;
}

const RESUME = {
    continue: { command: 'workbench.action.debug.continue', request: 'continue' },
    stepOver: { command: 'workbench.action.debug.stepOver', request: 'next' },
    stepInto: { command: 'workbench.action.debug.stepInto', request: 'stepIn' },
    stepOut: { command: 'workbench.action.debug.stepOut', request: 'stepOut' },
};

/** Uses the commands of VS Code, so that its view of the session stays correct. */
async function resume(session: JavaDebugSession, action: keyof typeof RESUME, threadId: number): Promise<void> {
    const stop = session.stops.get(threadId);
    const { command, request: name } = RESUME[action];
    void vscode.commands.executeCommand(command, '', { sessionId: session.vs.id, threadId: `thread:${session.vs.id}:${threadId}` }).then(undefined, () => undefined);
    const resumed = await waitUntil(() => session.ended || session.stops.get(threadId) !== stop, RESUME_TIMEOUT_MS);
    if (!resumed) {
        await request(session, name, { threadId });
    }
}

/** Pauses the thread, or the first one that is executing code of the workspace. */
async function pause(session: JavaDebugSession, threadId: number | undefined): Promise<void> {
    const { threads } = await request<{ threads: Array<{ id: number; name: string }> }>(session, 'threads', {});
    const isMain = (t: { name: string }) => /\bmain\b/.test(t.name);
    const candidates = threadId !== undefined ? [threadId] : [...threads.filter(isMain), ...threads.filter(t => !isMain(t))].slice(0, MAX_PAUSED_THREADS).map(t => t.id);
    for (const id of candidates) {
        await request(session, 'pause', { threadId: id });
        const stop = await waitUntil(() => session.stops.get(id), PAUSE_TIMEOUT_MS);
        if (!stop) {
            continue;
        }
        if (threadId !== undefined || (await readStop(session, stop)).own >= 0) {
            return;
        }
        await request(session, 'continue', { threadId: id });
    }
    if (threadId !== undefined) {
        throw new Error(`The thread ${threadId} could not be paused.`);
    }
    throw new Error(`No thread is executing code of the workspace. Pass threadId to pause a certain one. Threads: ${threads.map(t => `${t.id} ${t.name}`).join('; ')}`);
}

/** Stops the program again after `change`, which makes the thread leave methods and enter them again. */
async function reenter(session: JavaDebugSession, stop: Stop, reason: string, change: () => Promise<void>): Promise<void> {
    const before = session.stopCount;
    await change();
    await waitUntil(() => session.ended || session.stopCount > before, REENTER_TIMEOUT_MS);
    const current = session.stops.get(stop.threadId);
    if (current && (current === stop || ['step', 'restartframe'].includes(current.reason))) {
        current.reason = reason;
    }
}

/** Compiles the changed files and replaces the classes in the program. */
async function applyChanges(session: JavaDebugSession, changedFiles: string[]): Promise<{ replacedClasses: string[]; note?: string }> {
    const files = changedFiles.map(f => vscode.Uri.file(resolveFilePath(f)).fsPath);
    await prepareJavaServer([]);
    const note = await updateDiagnostics(files, BUILD_TIMEOUT_MS);
    if (note) {
        throw new Error(`The changes were not applied. ${note}`);
    }
    const broken = filesWithErrors().filter(f => files.includes(f));
    if (broken.length) {
        throw new Error(`The changes were not applied, because there are compile errors in ${broken.join(', ')}. Use get_java_diagnostics to see them.`);
    }

    const stop = session.lastStop;
    // Methods that are being executed are entered again, to run their new code.
    const isExecuting = !!stop && (await readStop(session, stop)).frames.some(f => files.includes(workspaceFile(f) ?? ''));
    let error: string | undefined;
    const replace = async () => {
        const result = await request<{ errorMessage?: string } | undefined>(session, 'redefineClasses', {}, REPLACE_TIMEOUT_MS);
        error = result?.errorMessage;
    };
    await (isExecuting ? reenter(session, stop, 'changesApplied', replace) : replace());
    // With the setting hotCodeReplace 'auto', Debugger for Java may have done it already.
    const replacedClasses = [...new Set(session.replacedClasses.splice(0))];
    const problems = [...new Set([...(error ? [error] : []), ...session.replaceProblems.splice(0)])];
    if (problems.length) {
        throw new Error(
            `The program still runs the old code, at least in part: ${problems.join(' ')} Only changes inside of method bodies can be applied, not new, removed or changed methods, fields and classes. ` +
                'Start the program again with start_java_debugging.',
        );
    }
    return {
        replacedClasses,
        ...(replacedClasses.length ? {} : { note: 'No class was replaced. Classes that the program has not loaded yet are loaded with the changes; otherwise, the changes do not affect the compiled code.' }),
    };
}

async function restartFrame(session: JavaDebugSession, stop: Stop, frame: number | undefined): Promise<void> {
    const at = await readStop(session, stop);
    const index = frame ?? Math.max(at.own, 0);
    const target = at.frames[index];
    if (!target) {
        throw new Error(`There is no frame #${index}.`);
    }
    await reenter(session, stop, 'frameRestarted', async () => {
        await request(session, 'restartFrame', { frameId: target.id });
    });
}

interface ContinueInput {
    action: keyof typeof RESUME | 'pause' | 'runTo' | 'restartFrame' | 'none';
    changedFiles?: string[];
    frame?: number;
    count: number;
    filePath?: string;
    line?: number;
    breakpoints: BreakpointInput[];
    session?: string;
    threadId?: number;
    evaluate: string[];
    depth: number;
    timeoutSeconds: number;
}

async function continueDebugging(input: ContinueInput, signal: AbortSignal): Promise<object> {
    const deadline = Date.now() + input.timeoutSeconds * 1000;
    const session = selectSession(input.session);
    const only = () => [session];
    if (input.action === 'none' && !input.changedFiles?.length) {
        throw new Error("The action 'none' is only useful with changedFiles. Use get_java_debug_state to look at the program.");
    }
    const applied = input.changedFiles?.length ? await applyChanges(session, input.changedFiles) : {};
    if (input.action === 'none' || input.action === 'restartFrame') {
        if (input.action === 'restartFrame') {
            await restartFrame(session, selectStop(session, input.threadId), input.frame);
        }
        const stop = input.threadId === undefined && !session.stops.size ? undefined : selectStop(session, input.threadId);
        return { ...(await report(session, stop && (await readStop(session, stop)), { evaluate: input.evaluate, depth: input.depth })), ...applied };
    }
    if (input.action === 'pause') {
        await pause(session, input.threadId);
        const found = await waitForStop(only, () => session.ended, deadline - Date.now(), signal);
        return { ...(await report(session, found?.at, { evaluate: input.evaluate, depth: input.depth })), ...applied };
    }
    let { threadId } = selectStop(session, input.threadId);
    if (input.breakpoints.length) {
        const breakpoints = await toBreakpoints(input.breakpoints);
        addAgentBreakpoints(breakpoints);
        await verify(breakpoints, [session]);
    }
    let target: vscode.Breakpoint | undefined;
    if (input.action === 'runTo') {
        target = await toBreakpoint({ filePath: input.filePath, line: input.line });
        addAgentBreakpoints([target]);
        await verify([target], [session]);
        const status = statusOf(target, [session]);
        if (status.length && status.every(s => !s.verified && s.message)) {
            removeAgentBreakpoints([target]);
            throw new Error(`The program can't stop at line ${input.line}: ${status[0].message}`);
        }
    }
    const action = input.action === 'runTo' ? 'continue' : input.action;
    const trace: Array<{ location: string; reason?: string; evaluated?: Evaluated }> = [];
    let at: StoppedAt | undefined;
    try {
        for (let i = 1; i <= input.count; i++) {
            await resume(session, action, threadId);
            at = (await waitForStop(only, () => session.ended, deadline - Date.now(), signal))?.at;
            if (!at) {
                break;
            }
            threadId = at.stop.threadId;
            // Something else than the step has stopped the program.
            const interrupted = action !== 'continue' && at.stop.reason !== 'step';
            if (input.count > 1) {
                const evaluated = input.evaluate.length ? await evaluateAll(session, input.evaluate, at.frames[Math.max(at.own, 0)]?.id, input.depth) : undefined;
                trace.push({ location: locationOf(at), ...(at.stop.reason === 'step' ? {} : { reason: at.stop.reason }), ...(evaluated ? { evaluated } : {}) });
            }
            if (interrupted) {
                break;
            }
        }
    } finally {
        if (target) {
            removeAgentBreakpoints([target]);
        }
    }
    // The expressions of the last stop are in the trace already.
    const state = await report(session, at, { evaluate: trace.length && at ? [] : input.evaluate, depth: input.depth });
    await cleanUp();
    return { ...state, ...applied, ...(trace.length ? { trace } : {}) };
}

/** Waits until the debugger has processed the breakpoints. */
const verify = (breakpoints: vscode.Breakpoint[], sessions: JavaDebugSession[]) =>
    waitUntil(() => sessions.every(s => s.ended || breakpoints.every(b => statusOf(b, [s]).length)), VERIFY_TIMEOUT_MS);

interface SetBreakpointsInput {
    add: BreakpointInput[];
    remove: Array<{ filePath?: string; line?: number; symbol?: string }>;
    removeAll: boolean;
    stopOnExceptions?: string[];
}

async function setBreakpoints(input: SetBreakpointsInput): Promise<object> {
    const own = () => vscode.debug.breakpoints.filter(b => isAgentBreakpoint(b));
    const added = input.add.length ? await toBreakpoints(input.add) : [];
    if (input.removeAll) {
        removeAgentBreakpoints(own());
    }
    for (const { filePath, line, symbol } of input.remove) {
        const file = filePath && vscode.Uri.file(resolveFilePath(filePath)).fsPath;
        const method = symbol && !filePath ? await toBreakpoints([{ symbol }]).then(([b]) => b) : undefined;
        const found = own().filter(b => {
            if (method) {
                const [wanted, actual] = [describeBreakpoint(method), describeBreakpoint(b)];
                return wanted.symbol === actual.symbol && wanted.filePath === actual.filePath && wanted.line === actual.line;
            }
            return isSource(b) && b.location.uri.fsPath === file && (line === undefined || b.location.range.start.line === line - 1);
        });
        if (!found.length) {
            throw new Error(`No breakpoint set by you was found for ${JSON.stringify({ filePath, line, symbol })}.`);
        }
        removeAgentBreakpoints(found);
    }
    addAgentBreakpoints(added);
    if (input.stopOnExceptions) {
        await setExceptions(input.stopOnExceptions);
    }
    const sessions = activeSessions();
    if (added.length && sessions.length) {
        await verify(added, sessions);
    }
    return listBreakpoints();
}

function listBreakpoints() {
    const sessions = activeSessions();
    const breakpoints = vscode.debug.breakpoints.map(b => {
        const status = statusOf(b, sessions);
        const [failed] = status.length && status.every(s => !s.verified) ? status : [];
        return { ...describeBreakpoint(b), ...(failed ? { unverified: failed.message ?? 'The class is not loaded yet, or there is no code in this line.' } : {}) };
    });
    const exceptions = getExceptions();
    const all = ALL_EXCEPTIONS.every(e => exceptions.includes(e));
    return { breakpoints, stopOnExceptions: all ? ['*', ...exceptions.filter(e => !ALL_EXCEPTIONS.includes(e))] : exceptions };
}

async function getState(input: { session?: string; threadId?: number; frame?: number; evaluate: string[]; depth: number; threads: boolean }): Promise<object> {
    if (!activeSessions().length) {
        return { status: 'noSession', launchConfigurations: listLaunchConfigurations(), ...listBreakpoints() };
    }
    const session = selectSession(input.session);
    const stop = input.threadId === undefined && !session.stops.size ? undefined : selectStop(session, input.threadId);
    const state = await report(session, stop && (await readStop(session, stop)), input);
    const others = activeSessions().filter(s => s !== session);
    const threads = input.threads
        ? (await request<{ threads: Array<{ id: number; name: string }> }>(session, 'threads', {})).threads.map(t => ({ id: t.id, name: t.name, stopped: session.stops.has(t.id) }))
        : undefined;
    return { ...state, ...(threads ? { threads } : {}), ...(others.length ? { otherSessions: others.map(describeSession) } : {}), ...listBreakpoints() };
}

const running = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export function registerDebuggerTools(server: McpServer): void {
    server.registerTool(
        'start_java_debugging',
        {
            title: 'Debug a Java test or program',
            description:
                'Debugs a Java test, a launch configuration of VS Code, a main class, or an already running program, and waits until it stops at a breakpoint or exception. ' +
                'Returns the stack, the local variables, the values of your expressions and the output in one call. ' +
                'For a failing test, passing just filePath and testName with endSession shows the variables at the place where the exception is thrown. ' +
                'The session is visible to the user in VS Code. Breakpoints you set are removed when it ends. ' +
                "Go on with continue_java_debugging, and end it with stop_java_debugging when you don't need it any more.",
            inputSchema: z.object({
                filePath: z.string().optional().describe('Debug the tests in this .java file (absolute, or relative to the workspace).'),
                testName: z.string().optional().describe("Only this test method of filePath, e.g. 'addsNumbers'."),
                launchConfig: z.string().optional().describe('Name of a launch configuration or compound in launch.json. get_java_debug_state lists them.'),
                mainClass: z.string().refine(c => c.split('.').every(isIdentifier), 'Not a class name').optional().describe("Class with the main method, e.g. 'com.acme.App'."),
                args: z.array(z.string()).optional().describe('Program arguments for mainClass.'),
                vmArgs: z.array(z.string()).optional().describe("JVM options for mainClass, e.g. ['-Dprofile=dev']."),
                env: z.record(z.string(), z.string()).optional().describe('Environment variables for mainClass.'),
                attach: z
                    .object({ host: z.string().default('localhost'), port: z.number().int().min(1).max(65535) })
                    .optional()
                    .describe('Attach to a JVM that was started with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=<port>.'),
                breakpoints: z.array(breakpointInput).max(50).default([]),
                stopOnExceptions: exceptionsInput.optional().describe(
                    "Qualified class names of exceptions to stop at when they are thrown, including subclasses; '*' for all RuntimeExceptions and AssertionErrors; or 'uncaught'. " +
                        "Exceptions without any code of the workspace on the stack are skipped. Without breakpoints, the default is '*' for tests and 'uncaught' for programs.",
                ),
                evaluate: evaluateInput,
                depth: depthInput,
                endSession: z.boolean().default(false).describe('End the session after returning the first stop. Use it if this answers your question.'),
                parallel: z.boolean().default(false).describe('Keep other sessions. By default your previous session is ended, and the tool refuses to start while the user is debugging.'),
                timeoutSeconds: z.number().int().min(1).max(3600).default(120).describe("If the program has not stopped by then, the status is 'running' and the session continues."),
            }),
            annotations: { ...running, openWorldHint: true },
        },
        (input, ctx) => toolResult(() => trackCall(ctx.mcpReq.id, cancelled => startDebugging(input, AbortSignal.any([ctx.mcpReq.signal, cancelled])))),
    );

    server.registerTool(
        'continue_java_debugging',
        {
            title: 'Step or continue a Java program',
            description:
                'Continues or steps a stopped Java program, waits for the next stop and returns the new state like start_java_debugging. ' +
                "Use count to do it several times in one call: 'trace' then has the location and the values of your expressions for each stop, for example for each iteration of a loop. " +
                'With changedFiles, your edits are applied to the running program first, without starting it again.',
            inputSchema: z.object({
                action: z
                    .enum(['continue', 'stepOver', 'stepInto', 'stepOut', 'runTo', 'pause', 'restartFrame', 'none'])
                    .describe("'runTo' continues to filePath and line. 'pause' stops a running program, by default in a thread that is executing code of the workspace. " +
                            "'restartFrame' goes back to the start of the current method, or that of frame, to run it again; changes to fields and other side effects stay. 'none' only applies changedFiles."),
                count: z.number().int().min(1).max(100).default(1).describe('Repeat the action. Ends early if a step is interrupted by a breakpoint or exception.'),
                filePath: z.string().optional().describe("For 'runTo'."),
                line: z.number().int().min(1).optional().describe("1-based line for 'runTo'."),
                changedFiles: z
                    .array(z.string())
                    .max(100)
                    .optional()
                    .describe(
                        'All .java files you have edited since the start: they are compiled and replaced in the program before the action. ' +
                            'Only changes inside of method bodies are possible. If a changed method is being executed, the program goes back to its start.',
                    ),
                frame: z.number().int().min(0).optional().describe("Number of the frame in the stack, for 'restartFrame'. Default is the topmost one with code of the workspace."),
                breakpoints: z.array(breakpointInput).max(50).default([]).describe('Breakpoints to add before continuing.'),
                evaluate: evaluateInput,
                depth: depthInput,
                session: sessionInput,
                threadId: z.number().int().optional().describe('Default is the thread that stopped last.'),
                timeoutSeconds: z.number().int().min(1).max(3600).default(60),
            }),
            annotations: running,
        },
        (input, ctx) => toolResult(() => trackCall(ctx.mcpReq.id, cancelled => continueDebugging(input, AbortSignal.any([ctx.mcpReq.signal, cancelled])))),
    );

    server.registerTool(
        'get_java_debug_state',
        {
            title: 'Inspect a debugged Java program',
            description:
                'Returns where the debugged Java program is stopped, with stack, variables, output, breakpoints and the values of your expressions, without continuing it. ' +
                'Use frame to look at the variables of a caller. Also shows sessions started by the user. Without a session it lists the launch configurations.',
            inputSchema: z.object({
                evaluate: evaluateInput,
                frame: z.number().int().min(0).optional().describe('Number of the frame in the stack. Default is the topmost one with code of the workspace.'),
                depth: depthInput,
                threads: z.boolean().default(false).describe('Include the list of all threads.'),
                session: sessionInput,
                threadId: z.number().int().optional().describe('Default is the thread that stopped last.'),
            }),
            annotations: running,
        },
        input => toolResult(() => getState(input)),
    );

    server.registerTool(
        'set_java_breakpoints',
        {
            title: 'Change Java breakpoints',
            description:
                'Adds and removes breakpoints, in a running session or for the next one, and returns all of them. Breakpoints of the user are listed but never removed. ' +
                'Breakpoints for a new session can be passed directly to start_java_debugging.',
            inputSchema: z.object({
                add: z.array(breakpointInput).max(50).default([]),
                remove: z
                    .array(z.object({ filePath: z.string().optional(), line: z.number().int().min(1).optional(), symbol: z.string().optional() }))
                    .default([])
                    .describe('Breakpoints you have set: by filePath and line, by filePath for all in the file, or by symbol.'),
                removeAll: z.boolean().default(false).describe('Remove all breakpoints you have set before adding new ones.'),
                stopOnExceptions: exceptionsInput.optional().describe('Replaces the exceptions to stop at, in the same format as for start_java_debugging. [] for none.'),
            }),
            annotations: { ...running, idempotentHint: true },
        },
        input => toolResult(() => setBreakpoints(input)),
    );

    server.registerTool(
        'stop_java_debugging',
        {
            title: 'End Java debugging',
            description: 'Ends the debug sessions you have started and removes your breakpoints. Programs that were attached to continue to run.',
            inputSchema: z.object({ session: sessionInput.describe('Id of a single session to end; it can also be one of the user.') }),
            annotations: running,
        },
        ({ session }) =>
            toolResult(async () => {
                const sessions = session ? [selectSession(session)] : activeSessions().filter(s => s.byAgent);
                await endSessions(sessions);
                await cleanUp();
                return { ended: sessions.map(s => ({ ...describeSession(s), ...describeOutput(s) })) };
            }),
    );
}
