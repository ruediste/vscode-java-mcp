import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { resolveFilePath } from './paths';

export interface FormatResult {
    file: string;
    status: 'formatted' | 'unchanged' | 'error';
    message?: string;
}

/** How long to wait for VS Code to load a change made on disk. */
const RELOAD_TIMEOUT_MS = 5000;
const JAVA_EXTENSION = 'redhat.java';
const SERVER_TIMEOUT_MS = 60_000;

const normalize = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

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

/** Opens the document and makes sure it has the content on disk, which may have changed a moment ago. */
async function openCurrent(uri: vscode.Uri): Promise<vscode.TextDocument> {
    const deadline = Date.now() + RELOAD_TIMEOUT_MS;
    for (;;) {
        const doc = await vscode.workspace.openTextDocument(uri);
        if (doc.isDirty) {
            throw new Error('The file has unsaved changes in VS Code. It was not formatted.');
        }
        const onDisk = await vscode.workspace.decode(await vscode.workspace.fs.readFile(uri), { uri });
        if (normalize(onDisk) === normalize(doc.getText())) {
            return doc;
        }
        if (Date.now() > deadline) {
            throw new Error('VS Code has not loaded the latest content of the file from disk. Try again.');
        }
        await new Promise(r => setTimeout(r, 100));
    }
}

/** Before the language server is ready, the formatter silently does nothing. */
async function javaServerReady(): Promise<void> {
    const extension = vscode.extensions.getExtension<{ serverReady?: () => Promise<unknown> }>(JAVA_EXTENSION);
    if (!extension) {
        return;
    }
    const ready = extension.activate().then(async api => {
        await api?.serverReady?.();
        return true;
    });
    if (!(await Promise.race([ready, new Promise<false>(r => setTimeout(() => r(false), SERVER_TIMEOUT_MS))]))) {
        throw new Error('The Java language server is still starting. Try again later.');
    }
}

/** Whether VS Code formats the whole document when it is saved. */
function formatsOnSave(doc: vscode.TextDocument): boolean {
    const editor = vscode.workspace.getConfiguration('editor', doc);
    return editor.get<boolean>('formatOnSave', false) && editor.get<string>('formatOnSaveMode', 'file') === 'file';
}

/**
 * The edits making VS Code format the document, when they are applied and the document is saved.
 *
 * With several formatters for Java, vscode.executeFormatDocumentProvider uses any of them and ignores
 * editor.defaultFormatter. Formatting on save respects it. Therefore, if it is enabled, the document only gets
 * modified without changing its content, as VS Code does not save it otherwise.
 */
async function formattingEdits(doc: vscode.TextDocument): Promise<vscode.TextEdit[]> {
    if (formatsOnSave(doc)) {
        const first = new vscode.Range(doc.positionAt(0), doc.positionAt(1));
        return first.isEmpty ? [] : [vscode.TextEdit.replace(first, doc.getText(first))];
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

async function formatFile(filePath: string): Promise<FormatResult> {
    const file = resolveFilePath(filePath);
    try {
        if (!file.endsWith('.java')) {
            throw new Error('Not a .java file.');
        }
        const uri = vscode.Uri.file(file);
        await javaServerReady();
        const doc = await openCurrent(uri);
        const before = doc.getText();
        const version = doc.version;
        const edits = await formattingEdits(doc);
        if (doc.version !== version) {
            throw new Error('The file changed while it was being formatted. Try again.');
        }
        if (!edits.length) {
            checkFormatterAvailable(uri);
            return { file, status: 'unchanged' };
        }
        const edit = new vscode.WorkspaceEdit();
        edit.set(uri, edits);
        if (!(await vscode.workspace.applyEdit(edit))) {
            throw new Error('VS Code could not apply the formatting.');
        }
        // Saving also runs the user's save actions, such as organizing imports.
        if (!(await doc.save())) {
            throw new Error('VS Code could not save the formatted file.');
        }
        if (doc.getText() !== before) {
            return { file, status: 'formatted' };
        }
        checkFormatterAvailable(uri);
        return { file, status: 'unchanged' };
    } catch (err) {
        return { file, status: 'error', message: err instanceof Error ? err.message : String(err) };
    }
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
            }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async ({ filePaths }) => {
            const files: FormatResult[] = [];
            for (const filePath of filePaths) {
                files.push(await formatFile(filePath));
            }
            return {
                content: [{ type: 'text', text: JSON.stringify({ files }, null, 2) }],
                structuredContent: { files },
                isError: files.every(f => f.status === 'error'),
            };
        },
    );
}
