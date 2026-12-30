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
    hidden.delete(doc.uri.toString());
    // Checks the language only: when the user opens the document at the same time, it is being restored already.
    return doc.uri.path.endsWith('.java') && doc.languageId === HIDDEN_LANGUAGE ? vscode.languages.setTextDocumentLanguage(doc, 'java') : doc;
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

const DISMISS_INTERVAL_MS = 250;
/** Without a sign of a question, it is dismissed after this time. */
const SLOW_MS = 5000;

/** Fails if the promise is not settled in time. */
export async function inTime<T>(promise: Thenable<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), timeoutMs)))]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Runs something that organizes the imports of the document. Returns whether it asked a question, which gets dismissed.
 *
 * If the name of a missing import exists in several packages, the Java extension lets the user choose. It shows the
 * document and a list, and does not continue before the list is closed. The import is then left out.
 */
export async function dismissQuestions<T>(doc: vscode.TextDocument, run: () => Promise<T>): Promise<{ result: T; asked: boolean }> {
    const wasOpen = hasTab(doc.uri);
    // The question is shown in the first column.
    const covered = vscode.window.visibleTextEditors.find(e => e.viewColumn === vscode.ViewColumn.One && e.document !== doc);
    let asked = false;
    let lastDismissed = Date.now();
    const subscriptions = [
        vscode.window.onDidChangeVisibleTextEditors(editors => {
            asked ||= !wasOpen && editors.some(e => e.document === doc);
        }),
        vscode.window.onDidChangeTextEditorSelection(e => {
            asked ||= e.textEditor.document === doc && e.kind === vscode.TextEditorSelectionChangeKind.Command;
        }),
    ];
    const timer = setInterval(() => {
        if (asked || Date.now() - lastDismissed >= SLOW_MS) {
            lastDismissed = Date.now();
            void vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        }
    }, DISMISS_INTERVAL_MS);
    try {
        const result = await run();
        return { result, asked };
    } finally {
        clearInterval(timer);
        subscriptions.forEach(s => s.dispose());
        if (asked && !wasOpen && !doc.isDirty) {
            await hideTab(doc, covered);
        }
    }
}

/** Closes the tab of a document and shows the editor again that it has replaced. */
async function hideTab(doc: vscode.TextDocument, covered: vscode.TextEditor | undefined): Promise<void> {
    const tabs = vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === doc.uri.toString());
    await vscode.window.tabGroups.close(tabs, true);
    if (covered && !covered.document.isClosed && !vscode.window.visibleTextEditors.some(e => e.document === covered.document)) {
        await vscode.window.showTextDocument(covered.document, { viewColumn: vscode.ViewColumn.One, preserveFocus: true, selection: covered.selection });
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
