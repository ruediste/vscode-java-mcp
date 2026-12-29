import * as vscode from 'vscode';

/**
 * Documents that the tools open for requests to the Java language server.
 *
 * The server uses the content of an open document instead of the file. If the file is changed on disk, it can read the
 * new content from the file and then apply the change of the document on top of it, which leaves it with wrong content.
 * So the documents opened here are closed for the server after each tool call. VS Code has no function for this, but the
 * server considers a document closed when its language changes.
 */
const HIDDEN_LANGUAGE = 'plaintext';

/** Documents opened by a tool that is running. */
const opened = new Set<vscode.TextDocument>();
/** Documents that are closed for the language server. */
const hidden = new Set<string>();

/** Time for VS Code to load a change made on disk by itself. */
const RELOAD_DELAY_MS = 1500;
const RELOAD_TIMEOUT_MS = 5000;

const normalize = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** The content of a file, without opening it. */
export async function readFileText(uri: vscode.Uri): Promise<string> {
    return (await vscode.workspace.decode(await vscode.workspace.fs.readFile(uri), { uri })).replace(/^\uFEFF/, '');
}

const isCurrent = async (doc: vscode.TextDocument) => normalize(await readFileText(doc.uri)) === normalize(doc.getText());

const hasTab = (uri: vscode.Uri) =>
    vscode.window.tabGroups.all.some(g => g.tabs.some(t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString()));

async function hide(doc: vscode.TextDocument): Promise<void> {
    hidden.add(doc.uri.toString());
    await vscode.languages.setTextDocumentLanguage(doc, HIDDEN_LANGUAGE);
}

async function unhide(doc: vscode.TextDocument): Promise<vscode.TextDocument> {
    const wasHidden = hidden.delete(doc.uri.toString());
    return wasHidden && doc.languageId === HIDDEN_LANGUAGE ? vscode.languages.setTextDocumentLanguage(doc, 'java') : doc;
}

/** Restores documents when the user opens them. */
export function initDocuments(): vscode.Disposable {
    return vscode.window.onDidChangeVisibleTextEditors(editors => {
        for (const { document } of editors) {
            if (hidden.has(document.uri.toString())) {
                void unhide(document);
            }
        }
    });
}

/** Closes the documents that were opened by the tool, except those which the user has open. */
export async function releaseDocuments(): Promise<void> {
    const docs = [...opened];
    opened.clear();
    for (const doc of docs) {
        if (!doc.isClosed && !doc.isDirty && !hasTab(doc.uri)) {
            await hide(doc);
        }
    }
}

let last: Promise<unknown> = Promise.resolve();

/** Runs the tools that open documents one after the other. */
export function withDocuments<T>(run: () => Promise<T>): Promise<T> {
    const result = last.then(() => run().finally(releaseDocuments));
    last = result.catch(() => undefined);
    return result;
}

/** Replaces the content of an open document by the one on disk, discarding unsaved changes. */
export async function revertDocument(doc: vscode.TextDocument): Promise<void> {
    const wasOpen = hasTab(doc.uri);
    const active = vscode.window.activeTextEditor;
    // Only the active editor can be reverted.
    await vscode.window.showTextDocument(doc, { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    if (!wasOpen) {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    if (active && active.document !== doc && !active.document.isClosed) {
        await vscode.window.showTextDocument(active.document, active.viewColumn);
    }
}

/** Updates an open document after its file was changed or deleted without VS Code noticing. */
export async function updateOpenDocument(file: string): Promise<void> {
    const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath === file);
    if (!doc || doc.isDirty || hidden.has(doc.uri.toString())) {
        return;
    }
    const current = await isCurrent(doc).catch(() => undefined);
    if (current === undefined) {
        // The server would still know the classes of the deleted file.
        await hide(doc);
    } else if (!current) {
        await revertDocument(doc);
    }
}

/** Opens the document and makes sure it has the content on disk, which may have changed a moment ago. Call it within `withDocuments`. */
export async function openCurrent(uri: vscode.Uri): Promise<vscode.TextDocument> {
    const isNew = hidden.has(uri.toString()) || !vscode.workspace.textDocuments.some(d => d.uri.toString() === uri.toString());
    let doc = await vscode.workspace.openTextDocument(uri);
    if (isNew) {
        opened.add(doc);
    }
    const start = Date.now();
    let reverted = false;
    for (;;) {
        if (doc.isDirty) {
            throw new Error(`The file has unsaved changes in VS Code: ${uri.fsPath}. Nothing was changed.`);
        }
        if (await isCurrent(doc)) {
            break;
        }
        const elapsed = Date.now() - start;
        if (elapsed > RELOAD_TIMEOUT_MS) {
            throw new Error('VS Code has not loaded the latest content of the file from disk. Try again.');
        }
        if (elapsed > RELOAD_DELAY_MS && !reverted) {
            reverted = true;
            await revertDocument(doc);
        }
        await new Promise(r => setTimeout(r, 100));
        doc = await vscode.workspace.openTextDocument(uri);
    }
    return unhide(doc);
}
