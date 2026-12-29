import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';

export type SeverityFilter = 'error' | 'warning' | 'all';
export type SeverityName = 'error' | 'warning' | 'info' | 'hint';

export interface JavaDiagnostic {
    file: string;
    /** 1-based */
    line: number;
    /** 1-based */
    column: number;
    /** 1-based */
    endLine: number;
    /** 1-based */
    endColumn: number;
    severity: SeverityName;
    code?: string;
    source?: string;
    message: string;
}

export interface DiagnosticsReport {
    totalErrors: number;
    totalWarnings: number;
    returned: number;
    truncated: boolean;
    diagnostics: JavaDiagnostic[];
}

export interface CollectOptions {
    filePath?: string;
    severity?: SeverityFilter;
    source?: string;
    maxResults?: number;
    /** Folders used to resolve a relative filePath. */
    workspaceFolders?: readonly string[];
}

const SEVERITY_NAMES: Record<vscode.DiagnosticSeverity, SeverityName> = {
    [vscode.DiagnosticSeverity.Error]: 'error',
    [vscode.DiagnosticSeverity.Warning]: 'warning',
    [vscode.DiagnosticSeverity.Information]: 'info',
    [vscode.DiagnosticSeverity.Hint]: 'hint',
};

function codeToString(code: vscode.Diagnostic['code']): string | undefined {
    if (code === undefined || code === null) {
        return undefined;
    }
    if (typeof code === 'object') {
        return String(code.value);
    }
    return String(code);
}

/** Returns a predicate matching file system paths against a user-supplied absolute or relative path. */
export function createPathMatcher(filePath: string, workspaceFolders: readonly string[]): (fsPath: string) => boolean {
    const wanted = path.normalize(filePath);
    if (path.isAbsolute(wanted)) {
        return fsPath => path.normalize(fsPath) === wanted;
    }
    const candidates = workspaceFolders.map(f => path.normalize(path.join(f, wanted)));
    const suffix = path.sep + wanted.replace(/^[./\\]+/, '');
    return fsPath => {
        const p = path.normalize(fsPath);
        return candidates.includes(p) || p.endsWith(suffix);
    };
}

/** Pure mapping from VS Code diagnostics to the tool's JSON shape (0-based → 1-based). */
export function collectJavaDiagnostics(
    entries: ReadonlyArray<readonly [vscode.Uri, readonly vscode.Diagnostic[]]>,
    options: CollectOptions = {},
): DiagnosticsReport {
    const severity = options.severity ?? 'all';
    const maxResults = options.maxResults ?? 200;
    const matchPath = options.filePath ? createPathMatcher(options.filePath, options.workspaceFolders ?? []) : undefined;
    const sourceFilter = options.source?.toLowerCase();

    const all: JavaDiagnostic[] = [];
    for (const [uri, diagnostics] of entries) {
        if (uri.scheme !== 'file' || !uri.fsPath.endsWith('.java')) {
            continue;
        }
        if (matchPath && !matchPath(uri.fsPath)) {
            continue;
        }
        for (const d of diagnostics) {
            const sev = SEVERITY_NAMES[d.severity] ?? 'info';
            if (severity === 'error' && sev !== 'error') {
                continue;
            }
            if (severity === 'warning' && sev !== 'warning') {
                continue;
            }
            if (sourceFilter && (d.source ?? '').toLowerCase() !== sourceFilter) {
                continue;
            }
            all.push({
                file: uri.fsPath,
                line: d.range.start.line + 1,
                column: d.range.start.character + 1,
                endLine: d.range.end.line + 1,
                endColumn: d.range.end.character + 1,
                severity: sev,
                code: codeToString(d.code),
                source: d.source,
                message: d.message,
            });
        }
    }

    const rank: Record<SeverityName, number> = { error: 0, warning: 1, info: 2, hint: 3 };
    all.sort((a, b) => rank[a.severity] - rank[b.severity] || a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);

    const diagnostics = all.slice(0, maxResults);
    return {
        totalErrors: all.filter(d => d.severity === 'error').length,
        totalWarnings: all.filter(d => d.severity === 'warning').length,
        returned: diagnostics.length,
        truncated: all.length > diagnostics.length,
        diagnostics,
    };
}

/** Resolves once no diagnostics change has happened for `quietMs`, or after `maxMs`. */
export function waitForDiagnosticsToSettle(quietMs: number, maxMs = 10_000): Promise<void> {
    if (quietMs <= 0) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        let quietTimer: NodeJS.Timeout;
        const finish = () => {
            clearTimeout(quietTimer);
            clearTimeout(maxTimer);
            sub.dispose();
            resolve();
        };
        const maxTimer = setTimeout(finish, maxMs);
        const sub = vscode.languages.onDidChangeDiagnostics(() => {
            clearTimeout(quietTimer);
            quietTimer = setTimeout(finish, quietMs);
        });
        quietTimer = setTimeout(finish, quietMs);
    });
}

export function registerDiagnosticsTool(server: McpServer): void {
    server.registerTool(
        'get_java_diagnostics',
        {
            title: 'Get Java diagnostics',
            description:
                'Returns the Java compiler errors and warnings (from the Java language server, JDT LS) that VS Code currently shows in its Problems panel. ' +
                'Faster than a CLI build. Line and column numbers are 1-based. After editing files, the default settle time lets the language server catch up.',
            inputSchema: z.object({
                filePath: z.string().optional().describe('Only return diagnostics for this file (absolute, or relative to a workspace folder).'),
                severity: z.enum(['error', 'warning', 'all']).default('all').describe("'all' also includes info and hint diagnostics."),
                source: z.string().optional().describe("Only diagnostics from this source, e.g. 'Java'."),
                maxResults: z.number().int().min(1).max(2000).default(200),
                settleMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(10_000)
                    .default(1000)
                    .describe('Wait until diagnostics have not changed for this many ms (max 10 s overall). 0 returns immediately.'),
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ filePath, severity, source, maxResults, settleMs }) => {
            await waitForDiagnosticsToSettle(settleMs);
            const report = collectJavaDiagnostics(vscode.languages.getDiagnostics(), {
                filePath,
                severity,
                source,
                maxResults,
                workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
            });
            return {
                content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
                structuredContent: report as unknown as Record<string, unknown>,
            };
        },
    );
}
