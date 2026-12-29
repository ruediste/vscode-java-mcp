import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { openCurrent, withDocuments } from './documents';
import { resolveFilePath } from './paths';
import { filePathInput, fromWorkspaceEdit, prepareJavaServer, refactor, RESULT_DESCRIPTION, toolResult, type Refactoring } from './refactoring';
import { resolveSymbol } from './symbols';

const MAX_RESOLVED = 100;

interface Target {
    filePath: string;
    line: number;
    symbol?: string;
}

const targetInputs = {
    filePath: filePathInput,
    line: z.number().int().min(1).describe('1-based line, for example of a compile error.'),
    symbol: z.string().optional().describe('Name in that line to get the actions for. Default: the errors and warnings in the line, and its first element.'),
};

/** Only actions with changes can be applied; the others open dialogs. */
function usableEdit(action: vscode.CodeAction): Refactoring | undefined {
    if (!action.edit || action.kind?.value.includes('copilot')) {
        return undefined;
    }
    try {
        const refactoring = fromWorkspaceEdit(action.edit);
        return refactoring.changes.size || refactoring.renames.length ? refactoring : undefined;
    } catch {
        return undefined;
    }
}

async function codeActions({ filePath, line, symbol }: Target): Promise<Array<{ title: string; kind?: string; refactoring: Refactoring }>> {
    const uri = vscode.Uri.file(resolveFilePath(filePath));
    const doc = await openCurrent(uri);
    if (line > doc.lineCount) {
        throw new Error(`The file has only ${doc.lineCount} lines.`);
    }
    const ranges: vscode.Range[] = [];
    if (symbol) {
        const { position } = await resolveSymbol({ symbol, filePath, line });
        ranges.push(new vscode.Range(position, position));
    } else {
        ranges.push(...vscode.languages.getDiagnostics(uri).filter(d => d.range.start.line === line - 1).map(d => d.range));
        const first = new vscode.Position(line - 1, doc.lineAt(line - 1).firstNonWhitespaceCharacterIndex);
        ranges.push(new vscode.Range(first, first));
    }
    const result = new Map<string, { title: string; kind?: string; refactoring: Refactoring }>();
    for (const range of ranges) {
        const actions = await vscode.commands.executeCommand<vscode.CodeAction[] | undefined>('vscode.executeCodeActionProvider', uri, range, undefined, MAX_RESOLVED);
        for (const action of actions ?? []) {
            const refactoring = usableEdit(action);
            if (refactoring && !result.has(action.title)) {
                result.set(action.title, { title: action.title, kind: action.kind?.value, refactoring });
            }
        }
    }
    return [...result.values()];
}

export function registerCodeActionTools(server: McpServer): void {
    server.registerTool(
        'list_java_code_actions',
        {
            title: 'List Java quick fixes and code actions',
            description:
                'Lists the quick fixes, refactorings and code generators that the Java language server offers for a line, such as adding an import, implementing missing methods, ' +
                'surrounding with try/catch, or generating constructors, getters and toString. Apply one with apply_java_code_action. ' +
                'For generators, use the line that declares the class or field.',
            inputSchema: z.object(targetInputs),
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        target =>
            toolResult(() =>
                withDocuments(async () => {
                    await prepareJavaServer([resolveFilePath(target.filePath)]);
                    return { actions: (await codeActions(target)).map(({ title, kind }) => ({ title, kind })) };
                }),
            ),
    );

    server.registerTool(
        'apply_java_code_action',
        {
            title: 'Apply a Java quick fix or code action',
            description: `Applies an action from list_java_code_actions. ${RESULT_DESCRIPTION}`,
            inputSchema: z.object({ ...targetInputs, title: z.string().describe('The exact title from list_java_code_actions, called with the same line and symbol.') }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        ({ title, ...target }) =>
            toolResult(() =>
                refactor([resolveFilePath(target.filePath)], async () => {
                    const actions = await codeActions(target);
                    const action = actions.find(a => a.title === title);
                    if (!action) {
                        throw new Error(`There is no action '${title}' here. Available: ${actions.map(a => a.title).join('; ') || 'none'}`);
                    }
                    return action.refactoring;
                }),
            ),
    );
}

/** The changes for organizing the imports: adds missing, removes unused ones and sorts them. */
export async function organizeImportsEdits(doc: vscode.TextDocument): Promise<vscode.TextEdit[]> {
    const start = new vscode.Position(0, 0);
    const kind = vscode.CodeActionKind.SourceOrganizeImports.value;
    const actions = await vscode.commands.executeCommand<vscode.CodeAction[] | undefined>('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(start, start), kind, 5);
    return actions?.find(a => a.edit?.has(doc.uri))?.edit?.get(doc.uri) ?? [];
}
