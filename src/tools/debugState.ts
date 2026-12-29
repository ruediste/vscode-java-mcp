import * as path from 'node:path';
import * as vscode from 'vscode';
import { readFileText } from './documents';
import { nextChange, waitUntil, type JavaDebugSession, type Stop } from './debugSessions';

/** Reads the state of a stopped program and describes it briefly. */

interface Frame {
    id: number;
    name: string;
    line: number;
    source?: { path?: string };
}

interface Variable {
    name: string;
    value: string;
    type?: string;
    variablesReference: number;
    indexedVariables?: number;
    presentationHint?: { lazy?: boolean };
}

export interface StateOptions {
    /** Expressions to evaluate in the frame. */
    evaluate: string[];
    /** How many levels of the fields of objects to include. */
    depth: number;
    /** Index in the stack. Default is the topmost frame with code of the workspace. */
    frame?: number;
}

export type Evaluated = Record<string, string>;

const REQUEST_TIMEOUT_MS = 15_000;
/** The sources of libraries may have to be looked up. */
const STACK_TIMEOUT_MS = 60_000;
/** Name of a pseudo variable of the debugger. */
const NO_FIELDS = 'Class has no fields';
const MAX_CHILDREN = 20;
const MAX_LINES = 150;
const MAX_VALUE = 300;
const MAX_FRAMES = 300;
const FRAME_CHUNK = 40;
const MAX_LISTED_FRAMES = 25;
const MAX_OUTPUT = 4000;

/** Sends a request to the debugger. It can hang, for example when an evaluated method waits for another thread. */
export async function request<T>(session: JavaDebugSession, command: string, args: object, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The debugger did not answer within ${timeoutMs / 1000}s.`)), timeoutMs);
    });
    try {
        return await Promise.race([session.vs.customRequest(command, args) as Promise<T>, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The file of a frame, if it belongs to the workspace. */
export function workspaceFile(frame: Frame): string | undefined {
    const file = frame.source?.path;
    return file && path.isAbsolute(file) && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file)) ? file : undefined;
}

/** Loads the stack, at least up to the first frame with code of the workspace. */
async function loadStack(session: JavaDebugSession, threadId: number): Promise<{ frames: Frame[]; total: number }> {
    const frames: Frame[] = [];
    for (;;) {
        const { stackFrames, totalFrames } = await request<{ stackFrames: Frame[]; totalFrames?: number }>(session, 'stackTrace', { threadId, startFrame: frames.length, levels: FRAME_CHUNK }, STACK_TIMEOUT_MS);
        frames.push(...stackFrames);
        const total = Math.max(totalFrames ?? 0, frames.length);
        if (stackFrames.length < FRAME_CHUNK || frames.length >= Math.min(total, MAX_FRAMES) || frames.some(workspaceFile)) {
            return { frames, total };
        }
    }
}

const describeFrame = (frame: Frame) => {
    const file = workspaceFile(frame);
    return file ? `${frame.name} at ${file}:${frame.line}` : frame.name;
};

/** Lists the frames of the workspace and the first few others; the rest is only counted. */
export function summarizeStack(frames: Array<{ text: string; own: boolean }>, total: number, selected: number): string[] {
    const result: string[] = [];
    let omitted = 0;
    const flush = () => {
        if (omitted) {
            result.push(`... ${omitted} library frame${omitted > 1 ? 's' : ''}`);
            omitted = 0;
        }
    };
    const last = frames.map(f => f.own).lastIndexOf(true);
    for (const [i, { text, own }] of frames.entries()) {
        if (result.length >= MAX_LISTED_FRAMES) {
            omitted = 0;
            result.push(`... ${total - i} more frames`);
            return result;
        }
        if (own || i < 2 || i === selected || i === last + 1) {
            flush();
            result.push(`#${i} ${text}`);
        } else {
            omitted++;
        }
    }
    omitted += total - frames.length;
    flush();
    return result;
}

const shorten = (text: string, max = MAX_VALUE) => (text.length > max ? `${text.slice(0, max)}... (${text.length} characters)` : text);

class VariableReader {
    private lines = 0;
    private readonly deadline = Date.now() + REQUEST_TIMEOUT_MS;

    constructor(private readonly session: JavaDebugSession) {}

    private async children(variable: { variablesReference: number; indexedVariables?: number }): Promise<Variable[]> {
        const paged = (variable.indexedVariables ?? 0) > MAX_CHILDREN ? { filter: 'indexed', start: 0, count: MAX_CHILDREN } : {};
        return (await request<{ variables: Variable[] }>(this.session, 'variables', { variablesReference: variable.variablesReference, ...paged })).variables;
    }

    /** 'Item@28' or 'Item@28 {name="a", price=1}' */
    async describe(variable: Variable, depth: number): Promise<string> {
        // The value of lazy variables has to be asked for.
        if (variable.presentationHint?.lazy) {
            const [actual] = await this.children(variable);
            if (actual) {
                variable = { ...actual, name: variable.name, presentationHint: undefined };
            }
        }
        const value = shorten(variable.value);
        // The fields of strings say nothing.
        if (value.startsWith('"') || depth <= 0 || !variable.variablesReference || this.lines >= MAX_LINES || Date.now() > this.deadline) {
            return value;
        }
        const children = (await this.children(variable)).filter(c => c.value || c.name !== NO_FIELDS);
        if (!children.length) {
            return value;
        }
        const listed: string[] = [];
        for (const child of children.slice(0, MAX_CHILDREN)) {
            this.lines++;
            listed.push(`${child.name}=${await this.describe(child, depth - 1)}`);
        }
        const more = Math.max(children.length, variable.indexedVariables ?? 0) - listed.length;
        return `${value} {${listed.join(', ')}${more > 0 ? `, ... ${more} more` : ''}}`;
    }

    async read(variables: Variable[], depth: number): Promise<Record<string, string>> {
        const result: Record<string, string> = {};
        for (const variable of variables) {
            if (this.lines >= MAX_LINES || Date.now() > this.deadline) {
                result['...'] = 'More variables are not listed. Use evaluate to look at a certain one.';
                break;
            }
            this.lines++;
            result[variable.name] = await this.describe(variable, depth).catch(messageOf);
        }
        return result;
    }

    async locals(frameId: number, depth: number): Promise<Record<string, string>> {
        const { scopes } = await request<{ scopes: Array<{ variablesReference: number }> }>(this.session, 'scopes', { frameId });
        const variables = await Promise.all(scopes.filter(s => s.variablesReference).map(s => this.children(s)));
        return this.read(variables.flat(), depth);
    }
}

export async function evaluateAll(session: JavaDebugSession, expressions: string[], frameId: number | undefined, depth: number): Promise<Evaluated> {
    const result: Evaluated = {};
    for (const expression of expressions) {
        try {
            const value = await request<Omit<Variable, 'name' | 'value'> & { result: string }>(session, 'evaluate', { expression, frameId, context: 'repl' });
            result[expression] = await new VariableReader(session).describe({ ...value, name: '', value: value.result }, Math.max(depth, 1));
        } catch (err) {
            result[expression] = `Error: ${messageOf(err)}`;
        }
    }
    return result;
}

export interface StoppedAt {
    stop: Stop;
    frames: Frame[];
    total: number;
    /** Index of the topmost frame with code of the workspace, or -1. */
    own: number;
}

export async function readStop(session: JavaDebugSession, stop: Stop): Promise<StoppedAt> {
    const { frames, total } = await loadStack(session, stop.threadId);
    return { stop, frames, total, own: frames.findIndex(f => workspaceFile(f)) };
}

/**
 * Waits until one of the sessions stops, or `done` is met. Stops at exceptions without any code of the workspace on
 * the stack are skipped: test frameworks and libraries throw many of them for their own purposes.
 */
export async function waitForStop(
    candidates: () => JavaDebugSession[],
    done: () => boolean,
    timeoutMs: number,
    stop: AbortSignal,
): Promise<{ session: JavaDebugSession; at: StoppedAt } | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const session = await waitUntil(() => candidates().find(s => s.stops.size) ?? (done() ? 'done' : undefined), deadline - Date.now(), stop);
        if (!session || session === 'done') {
            return undefined;
        }
        const last = session.lastStop;
        if (!last) {
            continue;
        }
        let at: StoppedAt;
        try {
            at = await readStop(session, last);
        } catch (err) {
            // The user can continue at the same time.
            if (session.ended || session.stops.get(last.threadId) !== last) {
                continue;
            }
            throw err;
        }
        if (session.byAgent && last.reason === 'exception' && at.own < 0) {
            session.skippedExceptions++;
            await request(session, 'continue', { threadId: last.threadId }).catch(() => nextChange(200));
            continue;
        }
        return { session, at };
    }
}

export const locationOf = (at: StoppedAt) => (at.frames.length ? describeFrame(at.frames[Math.max(at.own, 0)]) : 'unknown');

async function lineText(frame: Frame): Promise<string | undefined> {
    const file = workspaceFile(frame);
    return file
        ? readFileText(vscode.Uri.file(file)).then(
              t => t.split(/\r\n|\r|\n/)[frame.line - 1]?.trim(),
              () => undefined,
          )
        : undefined;
}

export function describeOutput(session: JavaDebugSession): { output?: string } {
    const output = session.takeOutput();
    if (!output) {
        return {};
    }
    return { output: output.length > MAX_OUTPUT ? `... (${output.length - MAX_OUTPUT} characters omitted)\n${output.slice(-MAX_OUTPUT)}` : output };
}

/** Everything an agent needs to know about a stop. */
export async function describeStop(session: JavaDebugSession, at: StoppedAt, options: StateOptions): Promise<object> {
    const index = options.frame ?? Math.max(at.own, 0);
    if (options.frame !== undefined && options.frame >= at.frames.length) {
        const more = await request<{ stackFrames: Frame[] }>(session, 'stackTrace', { threadId: at.stop.threadId, startFrame: at.frames.length, levels: options.frame - at.frames.length + 1 });
        at.frames.push(...more.stackFrames);
    }
    const frame = at.frames[index];
    if (!frame) {
        throw new Error(`There is no frame #${index}. The stack has ${at.total} frames.`);
    }
    let exception: string | undefined;
    if (at.stop.reason === 'exception') {
        exception = await request<{ exceptionId: string; description?: string }>(session, 'exceptionInfo', { threadId: at.stop.threadId }).then(
            info => shorten(info.description?.replace(/^"|"$/g, '') || info.exceptionId, 2000),
            messageOf,
        );
    }
    const line = await lineText(frame);
    const variables = await new VariableReader(session).locals(frame.id, options.depth).catch(messageOf);
    const evaluated = options.evaluate.length ? await evaluateAll(session, options.evaluate, frame.id, options.depth) : undefined;
    const others = [...session.stops.keys()].filter(id => id !== at.stop.threadId);
    return {
        reason: at.stop.reason,
        ...(exception ? { exception } : {}),
        location: describeFrame(frame),
        ...(line ? { line } : {}),
        threadId: at.stop.threadId,
        stack: summarizeStack(
            at.frames.map(f => ({ text: describeFrame(f), own: !!workspaceFile(f) })),
            at.total,
            index,
        ),
        variables,
        ...(evaluated ? { evaluated } : {}),
        ...(others.length ? { otherStoppedThreads: others } : {}),
    };
}
