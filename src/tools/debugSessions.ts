import * as vscode from 'vscode';
import type { DebuggedTests } from './debugTestResult';
import { JAVA_EXTENSION } from './javaExtension';

/**
 * Keeps track of the Java debug sessions by listening to the messages between VS Code and the debug adapter. The
 * sessions are normal VS Code sessions: the user sees them, and can step and set breakpoints too.
 */

export interface Stop {
    threadId: number;
    /** 'breakpoint', 'step', 'exception', 'pause', ... */
    reason: string;
}

export interface BreakpointStatus {
    /** File, or the name of the method for breakpoints in libraries. */
    where: string;
    /** Line that was asked for; the debugger can move the breakpoint. */
    line?: number;
    id?: number;
    verified: boolean;
    message?: string;
}

const MAX_OUTPUT = 100_000;

export class JavaDebugSession {
    /** Stopped threads; the latest is the last one. */
    readonly stops = new Map<number, Stop>();
    /** By file or, for breakpoints in libraries, under ''. */
    readonly breakpoints = new Map<string, BreakpointStatus[]>();
    ended = false;
    /** Exceptions that were skipped because no code of the workspace was involved. */
    skippedExceptions = 0;
    /** Number of times that the program has reported a stop. */
    stopCount = 0;
    /** Classes that were replaced in the running program, and problems with it, since they were last reported. */
    replacedClasses: string[] = [];
    replaceProblems: string[] = [];
    /** The thread that was shown to the agent last. */
    currentThread?: number;
    /** Why the program could not be started. */
    startError?: string;
    /** Process of a program that was started by the debugger. */
    processId?: number;
    /** An expression that did not finish in time. The debugger answers almost nothing until it does. */
    hanging?: string;
    /** Set if the session runs tests. */
    tests?: DebuggedTests;
    /** The last exception that was reported to the agent. */
    lastException?: string;
    private output = '';

    constructor(
        /** Short id for agents. */
        readonly id: string,
        readonly vs: vscode.DebugSession,
        readonly byAgent: boolean,
    ) {}

    addOutput(text: string): void {
        this.output += text;
        if (this.output.length > MAX_OUTPUT) {
            this.output = this.output.slice(-MAX_OUTPUT);
        }
    }

    /** The output since the last call. */
    takeOutput(): string {
        const result = this.output;
        this.output = '';
        return result;
    }

    /** The thread to work with if the agent does not name one. */
    get lastStop(): Stop | undefined {
        return this.stops.get(this.currentThread ?? -1) ?? [...this.stops.values()].pop();
    }
}

interface DapMessage {
    type: string;
    seq: number;
    event?: string;
    command?: string;
    request_seq?: number;
    success?: boolean;
    message?: string;
    arguments?: any;
    body?: any;
}

const sessions: JavaDebugSession[] = [];
const changed = new vscode.EventEmitter<void>();
const MAX_ENDED_SESSIONS = 5;
let nextId = 1;

/** Classes of the exceptions to stop at in sessions of the agent. */
let exceptionTypes: string[] = [];
/** While set, sessions that start belong to the agent. */
let starting = 0;
let settingsChanged = false;
const agentBreakpoints = new Set<vscode.Breakpoint>();

export const activeSessions = () => sessions.filter(s => !s.ended);
export const allSessions = () => [...sessions];

/** Runs `start`; the sessions that start meanwhile are treated as the agent's. */
export async function startingSessions<T>(start: () => Promise<T>): Promise<T> {
    starting++;
    try {
        return await start();
    } finally {
        starting--;
    }
}

/** Resolves when anything about the sessions changes, or after `ms`. */
export function nextChange(ms: number): Promise<void> {
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer);
            sub.dispose();
            resolve();
        };
        const timer = setTimeout(finish, ms);
        const sub = changed.event(finish);
    });
}

/** Waits until the condition is met. Returns undefined after `ms` or when stopped. */
export async function waitUntil<T>(condition: () => T | undefined | false, ms: number, stop?: AbortSignal): Promise<T | undefined> {
    const deadline = Date.now() + ms;
    for (;;) {
        const result = condition();
        if (result) {
            return result;
        }
        const left = deadline - Date.now();
        if (left <= 0 || stop?.aborted) {
            return undefined;
        }
        await nextChange(Math.min(left, 500));
    }
}

const resolveClassFilters = (...filters: string[]) =>
    vscode.commands.executeCommand<string[] | undefined>('java.execute.workspaceCommand', 'vscode.java.resolveClassFilters', ...filters);

/**
 * The debugger can stop at certain exception classes only by its settings, which are shared by all sessions. They are
 * set like Debugger for Java does it, which sends them when the user changes them.
 */
async function sendDebugSettings(types?: string[]): Promise<void> {
    const config = vscode.workspace.getConfiguration('java.debug');
    const settings = config.get<any>('settings') ?? {};
    const { stepping = {}, exceptionBreakpoint = {}, jdwp = {} } = settings;
    const resolve = async (filters: string[] | undefined) => (filters?.some(f => f.startsWith('$')) ? ((await resolveClassFilters(...filters)) ?? []) : (filters ?? []));
    const levels: Record<string, string> = { error: 'SEVERE', warn: 'WARNING', info: 'INFO' };
    const java = vscode.extensions.getExtension(JAVA_EXTENSION)?.exports as { javaRequirement?: { java_home?: string; tooling_jre?: string } } | undefined;
    const value = {
        ...settings,
        logLevel: levels[config.get<string>('logLevel') ?? ''] ?? 'FINE',
        javaHome: java?.javaRequirement?.java_home ?? java?.javaRequirement?.tooling_jre,
        stepFilters: { ...stepping, skipClasses: await resolve(stepping.skipClasses) },
        exceptionFilters: {
            exceptionTypes: types ?? exceptionBreakpoint.exceptionTypes ?? [],
            allowClasses: types ? [] : (exceptionBreakpoint.allowClasses ?? []),
            skipClasses: types ? [] : await resolve(exceptionBreakpoint.skipClasses),
        },
        // Finding the lines in decompiled classes can take ten seconds at the first stop.
        ...(types ? { debugSupportOnDecompiledSource: 'off' } : {}),
        exceptionFiltersUpdated: true,
        limitOfVariablesPerJdwpRequest: Math.max(jdwp.limitOfVariablesPerJdwpRequest ?? 100, 1),
        jdwpRequestTimeout: Math.max(jdwp.requestTimeout ?? 3000, 100),
        asyncJDWP: jdwp.async,
    };
    await vscode.commands.executeCommand('java.execute.workspaceCommand', 'vscode.java.updateDebugSettings', JSON.stringify(value));
}

export const ALL_EXCEPTIONS = ['java.lang.RuntimeException', 'java.lang.Error'];
export const UNCAUGHT = 'uncaught';

const exceptionFilters = () => (exceptionTypes.includes(UNCAUGHT) ? ['uncaught'] : exceptionTypes.length ? ['caught', 'uncaught'] : []);

/** Sets at which exceptions the sessions of the agent stop: class names, '*' or 'uncaught'. */
export async function setExceptions(types: string[]): Promise<void> {
    exceptionTypes = types.flatMap(t => (t === '*' ? ALL_EXCEPTIONS : [t]));
    for (const session of activeSessions().filter(s => s.byAgent)) {
        await applyExceptionTypes();
        await session.vs.customRequest('setExceptionBreakpoints', { filters: exceptionFilters() });
    }
}

export const getExceptions = () => exceptionTypes;

async function applyExceptionTypes(): Promise<void> {
    settingsChanged = true;
    await sendDebugSettings(exceptionTypes.filter(t => t !== UNCAUGHT));
}

export function addAgentBreakpoints(breakpoints: vscode.Breakpoint[]): void {
    // A new breakpoint replaces the one in the same place.
    const key = (b: vscode.Breakpoint) =>
        b instanceof vscode.SourceBreakpoint ? `${b.location.uri} ${b.location.range.start.line}` : b instanceof vscode.FunctionBreakpoint ? b.functionName : b.id;
    const keys = breakpoints.map(key);
    removeAgentBreakpoints([...agentBreakpoints].filter(b => keys.includes(key(b))));
    breakpoints.forEach(b => agentBreakpoints.add(b));
    vscode.debug.addBreakpoints(breakpoints);
}

export function removeAgentBreakpoints(breakpoints: readonly vscode.Breakpoint[] = [...agentBreakpoints]): void {
    breakpoints.forEach(b => agentBreakpoints.delete(b));
    vscode.debug.removeBreakpoints(breakpoints);
}

export const hasAgentBreakpoints = () => agentBreakpoints.size > 0;

export const isAgentBreakpoint = (b: vscode.Breakpoint) => [...agentBreakpoints].some(a => a.id === b.id);

/** Restores the state that the user had, once all sessions of the agent have ended. */
export async function cleanUp(): Promise<void> {
    if (starting || activeSessions().some(s => s.byAgent)) {
        return;
    }
    removeAgentBreakpoints();
    exceptionTypes = [];
    if (settingsChanged) {
        settingsChanged = false;
        await sendDebugSettings();
    }
}

function createTracker(session: JavaDebugSession, stepFilter: string[]): vscode.DebugAdapterTracker {
    /** Requests that are not answered yet, by sequence number. */
    const requested = new Map<number, { key: string; list: BreakpointStatus[] }>();
    const resumed = new Map<number, Stop[]>();

    return {
        onWillReceiveMessage(m: DapMessage) {
            switch (m.command) {
                case 'launch':
                case 'attach':
                    // Without filters, stepping into a method often ends in class loaders or proxies.
                    if (session.byAgent && stepFilter.length && !m.arguments.stepFilters?.skipClasses?.length) {
                        m.arguments.stepFilters = { ...m.arguments.stepFilters, skipClasses: stepFilter };
                    }
                    break;
                case 'setExceptionBreakpoints':
                    if (session.byAgent) {
                        m.arguments.filters = [...new Set([...(m.arguments.filters ?? []), ...exceptionFilters()])];
                    }
                    break;
                case 'setBreakpoints': {
                    const file: string = m.arguments.source?.path ?? '';
                    requested.set(m.seq, { key: file, list: (m.arguments.breakpoints ?? []).map((b: any) => ({ where: file, line: b.line, verified: false })) });
                    break;
                }
                case 'setFunctionBreakpoints':
                    requested.set(m.seq, { key: '', list: (m.arguments.breakpoints ?? []).map((b: any) => ({ where: b.name, verified: false })) });
                    break;
                case 'continue':
                    resumed.set(m.seq, [...session.stops.values()]);
                    session.stops.delete(m.arguments.threadId);
                    break;
                case 'next':
                case 'stepIn':
                case 'stepOut':
                    session.stops.delete(m.arguments.threadId);
                    break;
            }
        },
        onDidSendMessage(m: DapMessage) {
            if (m.type === 'response' && m.request_seq !== undefined) {
                if ((m.command === 'launch' || m.command === 'attach') && m.success === false) {
                    session.startError = m.message ?? m.body?.error?.format ?? 'unknown reason';
                }
                if (m.command === 'redefineClasses') {
                    session.replacedClasses.push(...(m.body?.changedClasses ?? []));
                }
                const breakpoints = requested.get(m.request_seq);
                if (breakpoints) {
                    requested.delete(m.request_seq);
                    const { key, list } = breakpoints;
                    list.forEach((b, i) => {
                        const status = m.body?.breakpoints?.[i];
                        Object.assign(b, { id: status?.id, verified: !!status?.verified, message: status?.message || undefined });
                    });
                    session.breakpoints.set(key, list);
                }
                const stops = resumed.get(m.request_seq);
                if (stops) {
                    resumed.delete(m.request_seq);
                    if (m.success && m.body?.allThreadsContinued !== false) {
                        // Only stops from before the request; there can already be a new one.
                        stops.filter(s => session.stops.get(s.threadId) === s).forEach(s => session.stops.delete(s.threadId));
                    }
                }
            } else if (m.event === 'stopped' && typeof m.body?.threadId === 'number') {
                session.stopCount++;
                // The debugger can report the same stop more than once.
                if (!session.stops.has(m.body.threadId)) {
                    session.stops.set(m.body.threadId, { threadId: m.body.threadId, reason: m.body.reason });
                }
            } else if (m.event === 'processid' && session.vs.configuration.request === 'launch' && m.body?.processId > 0) {
                session.processId = m.body.processId;
            } else if (m.event === 'continued') {
                if (m.body?.allThreadsContinued) {
                    session.stops.clear();
                } else {
                    session.stops.delete(m.body?.threadId);
                }
            } else if (m.event === 'thread' && m.body?.reason === 'exited') {
                session.stops.delete(m.body.threadId);
            } else if (m.event === 'output' && m.body?.category !== 'telemetry') {
                session.addOutput(m.body?.output ?? '');
            } else if (m.event === 'hotcodereplace' && ['ERROR', 'WARNING'].includes(m.body?.changeType) && m.body.message) {
                session.replaceProblems.push(m.body.message);
            } else if (m.event === 'breakpoint') {
                const { id, verified, message } = m.body?.breakpoint ?? {};
                const found = [...session.breakpoints.values()].flat().find(b => b.id !== undefined && b.id === id);
                if (found) {
                    Object.assign(found, { verified: !!verified, message: message || undefined });
                }
            }
            if (!(m.event === 'output' || m.event === 'telemetry')) {
                changed.fire();
            }
        },
        onExit: () => end(session),
        onWillStopSession: () => end(session),
    };
}

function end(session: JavaDebugSession): void {
    if (!session.ended) {
        session.ended = true;
        session.stops.clear();
        changed.fire();
    }
}

export function initDebugger(): vscode.Disposable {
    return vscode.Disposable.from(
        vscode.debug.registerDebugAdapterTrackerFactory('java', {
            async createDebugAdapterTracker(vs) {
                const session = new JavaDebugSession(String(nextId++), vs, starting > 0);
                sessions.push(session);
                const ended = sessions.filter(s => s.ended);
                ended.slice(0, -MAX_ENDED_SESSIONS).forEach(s => sessions.splice(sessions.indexOf(s), 1));
                let stepFilter: string[] = [];
                if (session.byAgent) {
                    try {
                        stepFilter = (await resolveClassFilters('$JDK')) ?? [];
                        await applyExceptionTypes();
                    } catch (err) {
                        session.addOutput(`The settings of the debugger could not be changed: ${err instanceof Error ? err.message : err}\n`);
                    }
                }
                return createTracker(session, stepFilter);
            },
        }),
        vscode.debug.onDidTerminateDebugSession(vs => {
            const session = sessions.find(s => s.vs.id === vs.id);
            if (session) {
                end(session);
                if (session.byAgent) {
                    void cleanUp().catch(() => undefined);
                }
            }
        }),
        { dispose: () => removeAgentBreakpoints() },
    );
}
