import * as fs from 'node:fs';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { organizeImportsEdits } from './codeActions';
import { trackCall } from './calls';
import { dismissQuestions, inTime, openCurrent, revertDocument, withDocuments } from './documents';
import { waitForChanges } from './javaBuild';
import { JAVA_EXTENSION, javaServerReady } from './javaExtension';
import { resolveFilePath } from './paths';

export interface FormatResult {
    file: string;
    status: 'formatted' | 'unchanged' | 'error';
    message?: string;
}

const SERVER_TIMEOUT_MS = 60_000;
const EDITS_TIMEOUT_MS = 60_000;
const SAVE_TIMEOUT_MS = 30_000;
const REVERT_TIMEOUT_MS = 5000;

const ASKED_NOTE =
    'Organizing the imports asked which class to import, because a name exists in several packages. The question was dismissed and the import left out. Check the diagnostics and add it yourself.';

/** Guesses the indentation from the file, as VS Code does when it opens an editor. */
export function detectIndentation(text: string, defaults: vscode.FormattingOptions): vscode.FormattingOptions {
    let tabs = 0;
    let spaces = 0;
    let previous = 0;
    const steps = new Map<number, number>();
    for (const line of text.split(/\r?\n/)) {
        const indent = /^[ \t]*/.exec(line)![0];
        // Blank lines and the ' *' lines of block comments say nothing about the indentation.
        if (indent.length === line.length || line[indent.length] === '*') {
            continue;
        }
        if (indent.startsWith('\t')) {
            tabs++;
            continue;
        }
        if (indent) {
            spaces++;
        }
        const step = indent.length - previous;
        if (step === 2 || step === 4 || step === 8) {
            steps.set(step, (steps.get(step) ?? 0) + 1);
        }
        previous = indent.length;
    }
    if (tabs > spaces) {
        return { ...defaults, insertSpaces: false };
    }
    if (!spaces) {
        return defaults;
    }
    const [best] = [...steps].sort((a, b) => b[1] - a[1]);
    return { ...defaults, insertSpaces: true, tabSize: best?.[0] ?? defaults.tabSize };
}

function formattingOptions(doc: vscode.TextDocument): vscode.FormattingOptions {
    const editor = vscode.workspace.getConfiguration('editor', doc);
    const defaults = { tabSize: editor.get<number>('tabSize', 4), insertSpaces: editor.get<boolean>('insertSpaces', true) };
    return editor.get<boolean>('detectIndentation', true) ? detectIndentation(doc.getText(), defaults) : defaults;
}

/** Whether VS Code formats the whole document when it is saved. */
function formatsOnSave(doc: vscode.TextDocument): boolean {
    const editor = vscode.workspace.getConfiguration('editor', doc);
    return editor.get<boolean>('formatOnSave', false) && editor.get<string>('formatOnSaveMode', 'file') === 'file';
}

/**
 * The edits of the formatter. There are none if VS Code formats the document when it is saved.
 *
 * With several formatters for Java, vscode.executeFormatDocumentProvider uses any of them and ignores
 * editor.defaultFormatter. Formatting on save respects it, and is therefore used if it is enabled.
 */
async function formattingEdits(doc: vscode.TextDocument): Promise<vscode.TextEdit[]> {
    if (formatsOnSave(doc)) {
        return [];
    }
    const edits = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
        'vscode.executeFormatDocumentProvider',
        doc.uri,
        formattingOptions(doc),
    );
    return edits ?? [];
}

/** VS Code does not tell "nothing to do" from "no formatter". */
function checkFormatterAvailable(uri: vscode.Uri): void {
    if (!vscode.extensions.getExtension(JAVA_EXTENSION) || !vscode.workspace.getConfiguration('java.format', uri).get('enabled', true)) {
        throw new Error(`No Java formatter is available. It requires the ${JAVA_EXTENSION} extension with java.format.enabled.`);
    }
}

async function applyEdits(doc: vscode.TextDocument, edits: vscode.TextEdit[]): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    edit.set(doc.uri, edits);
    if (!(await vscode.workspace.applyEdit(edit))) {
        throw new Error('VS Code could not apply the changes.');
    }
}

/**
 * Marks the document as modified without changing its content, as VS Code does not save it otherwise. This takes two
 * edits: VS Code ignores one that replaces a text by itself, if the document is open in an editor.
 */
async function markModified(doc: vscode.TextDocument): Promise<void> {
    const start = new vscode.Position(0, 0);
    await applyEdits(doc, [vscode.TextEdit.insert(start, ' ')]);
    await applyEdits(doc, [vscode.TextEdit.delete(new vscode.Range(start, start.translate(0, 1)))]);
}

async function editAndSave(doc: vscode.TextDocument, organizeImports: boolean): Promise<void> {
    for (const getEdits of organizeImports ? [organizeImportsEdits, formattingEdits] : [formattingEdits]) {
        const version = doc.version;
        const edits = await inTime(getEdits(doc), EDITS_TIMEOUT_MS, 'The Java language server did not respond.');
        if (doc.version !== version) {
            throw new Error('The file changed while it was being formatted. Try again.');
        }
        if (edits.length) {
            await applyEdits(doc, edits);
        }
    }
    if (!doc.isDirty && formatsOnSave(doc) && doc.getText()) {
        await markModified(doc);
    }
    // Saving also runs the user's save actions, such as organizing imports.
    if (doc.isDirty && !(await inTime(doc.save(), SAVE_TIMEOUT_MS, 'VS Code did not finish saving the file. A save action may be waiting for an answer of the user.'))) {
        throw new Error('VS Code could not save the formatted file.');
    }
}

async function formatDocument(uri: vscode.Uri, organizeImports: boolean): Promise<{ changed: boolean; asked: boolean }> {
    const doc = await openCurrent(uri);
    const before = doc.getText();
    try {
        const { asked } = await dismissQuestions(doc, () => editAndSave(doc, organizeImports));
        return { changed: doc.getText() !== before, asked };
    } catch (err) {
        // The document had no unsaved changes before, so only the ones made here are discarded.
        if (doc.isDirty) {
            await inTime(revertDocument(doc), REVERT_TIMEOUT_MS, '').catch(() => undefined);
        }
        throw err;
    }
}

async function formatFile(file: string, organizeImports: boolean): Promise<FormatResult> {
    try {
        if (!file.endsWith('.java')) {
            throw new Error('Not a .java file.');
        }
        const uri = vscode.Uri.file(file);
        // Before the language server is ready, the formatter silently does nothing.
        if (vscode.extensions.getExtension(JAVA_EXTENSION) && !(await javaServerReady(SERVER_TIMEOUT_MS))) {
            throw new Error('The Java language server is still starting. Try again later.');
        }
        const { changed, asked } = await formatDocument(uri, organizeImports);
        if (changed || asked) {
            return { file, status: changed ? 'formatted' : 'unchanged', ...(asked && { message: ASKED_NOTE }) };
        }
        checkFormatterAvailable(uri);
        return { file, status: 'unchanged' };
    } catch (err) {
        return { file, status: 'error', message: err instanceof Error ? err.message : String(err) };
    }
}

/** Stops before the next file when `stop` is aborted, so that no files change after the agent has given up. */
async function formatFiles(filePaths: string[], organizeImports: boolean, stop: AbortSignal): Promise<FormatResult[]> {
    const files: FormatResult[] = [];
    const resolved = filePaths.map(resolveFilePath);
    // VS Code refuses to save files that it doesn't know to have changed on disk.
    await waitForChanges(resolved.filter(f => fs.existsSync(f)));
    for (const file of resolved) {
        files.push(await withDocuments(async () => (stop.aborted ? { file, status: 'error', message: 'Cancelled.' } : formatFile(file, organizeImports))));
    }
    return files;
}

export function registerFormatTool(server: McpServer): void {
    server.registerTool(
        'format_java_files',
        {
            title: 'Format Java files',
            description:
                "Formats Java files with VS Code's Java formatter and the user's formatter settings, and saves them. " +
                'Call it after you have finished editing Java files, and read a file again before editing it further. Files with unsaved changes in VS Code are skipped.',
            inputSchema: z.object({
                filePaths: z.array(z.string()).min(1).max(200).describe('The .java files to format (absolute, or relative to the workspace).'),
                organizeImports: z
                    .boolean()
                    .default(false)
                    .describe('Also add missing imports, remove unused ones and sort them. Types that exist in several packages are not imported.'),
            }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async ({ filePaths, organizeImports }, ctx) => {
            const files = await trackCall(ctx.mcpReq.id, cancelled => formatFiles(filePaths, organizeImports, AbortSignal.any([ctx.mcpReq.signal, cancelled])));
            return {
                content: [{ type: 'text', text: JSON.stringify({ files }, null, 2) }],
                structuredContent: { files },
                isError: files.every(f => f.status === 'error'),
            };
        },
    );
}
