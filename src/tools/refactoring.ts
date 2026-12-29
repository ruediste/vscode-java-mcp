import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import { collectJavaDiagnostics, type JavaDiagnostic } from './diagnostics';
import { releaseDocuments, withDocuments } from './documents';
import { updateDiagnostics } from './javaBuild';
import { JAVA_EXTENSION, javaServerReady } from './javaExtension';
import { applyTextChanges, type TextChange } from './textEdits';

/**
 * Applies changes computed by the Java language server. They are written to disk directly, as an agent does, and not
 * through vscode.workspace.applyEdit: that asks the user for confirmation when files are renamed, runs the save
 * actions on all files, and can leave unsaved changes behind.
 */

export interface Refactoring {
    /** Text changes by file. Files that don't exist are created. */
    changes: Map<string, TextChange[]>;
    /** Renamed files. Their text changes are listed under the old name. */
    renames: Array<{ from: string; to: string }>;
    /** Deleted files. */
    deletes?: string[];
}

export interface RefactoringResult {
    changedFiles: Array<{ file: string; status: 'modified' | 'created' | 'renamed' | 'deleted'; from?: string }>;
    /** Compile errors that did not exist before. */
    newErrors: JavaDiagnostic[];
    note?: string;
}

export const newRefactoring = (): Refactoring => ({ changes: new Map(), renames: [] });

export function addChanges(refactoring: Refactoring, file: string, changes: readonly TextChange[]): void {
    refactoring.changes.set(file, [...(refactoring.changes.get(file) ?? []), ...changes]);
}

const SERVER_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 60_000;
const MAX_NEW_ERRORS = 50;

export async function requireJavaServer(): Promise<void> {
    if (!vscode.extensions.getExtension(JAVA_EXTENSION)) {
        throw new Error(`This requires the Java extension (${JAVA_EXTENSION}), which is not installed.`);
    }
    if (!(await javaServerReady(SERVER_TIMEOUT_MS))) {
        throw new Error('The Java language server is still starting. Try again later.');
    }
}

/** Makes sure that the Java language server knows the changes made on disk. */
export async function prepareJavaServer(files: string[]): Promise<void> {
    await requireJavaServer();
    await updateDiagnostics(files, BUILD_TIMEOUT_MS);
}

interface FileOperation {
    from?: vscode.Uri;
    to?: vscode.Uri;
}

/** Converts a VS Code edit. File operations are only available through an internal method. */
export function fromWorkspaceEdit(edit: vscode.WorkspaceEdit): Refactoring {
    const result = newRefactoring();
    const all = (edit as unknown as { _allEntries?: () => FileOperation[] })._allEntries?.() ?? [];
    for (const { from, to } of all) {
        if (from && !to) {
            throw new Error('Changes that delete files are not supported.');
        }
        if (from && to) {
            if (!from.path.endsWith('.java')) {
                throw new Error('Renaming folders or packages is not supported. Use move_java_files to move classes.');
            }
            result.renames.push({ from: from.fsPath, to: to.fsPath });
        } else if (to) {
            addChanges(result, to.fsPath, []);
        }
    }
    for (const [uri, edits] of edit.entries()) {
        if (uri.scheme !== 'file') {
            throw new Error(`This would change ${uri.path}, which is not a file.`);
        }
        const file = result.renames.find(r => r.to === uri.fsPath)?.from ?? uri.fsPath;
        addChanges(result, file, edits);
    }
    return result;
}

const exists = (file: string) =>
    vscode.workspace.fs.stat(vscode.Uri.file(file)).then(
        () => true,
        () => false,
    );

const sameFile = (a: string, b: string) => a !== b && a.toLowerCase() === b.toLowerCase();

const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

/** Reads a text file. `encode` converts changed text back to the same encoding. */
async function readText(file: string): Promise<{ text: string; original: Uint8Array; encode: (text: string) => Promise<Uint8Array> }> {
    const uri = vscode.Uri.file(file);
    const original = await vscode.workspace.fs.readFile(uri);
    const text = (await vscode.workspace.decode(original, { uri })).replace(/^\uFEFF/, '');
    const plain = async (t: string) => vscode.workspace.encode(t, { uri });
    const withBom = async (t: string) => Buffer.concat([BOM, await vscode.workspace.encode(t, { encoding: 'utf8' })]);
    for (const encode of [plain, withBom]) {
        if (Buffer.compare(await encode(text), original) === 0) {
            return { text, original, encode };
        }
    }
    throw new Error(`The encoding of ${file} does not match the VS Code setting files.encoding. Nothing was changed.`);
}

function checkAllowed(file: string): void {
    if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))) {
        throw new Error(`This would change a file outside of the workspace: ${file}. Nothing was changed.`);
    }
    if (vscode.workspace.textDocuments.some(d => d.uri.scheme === 'file' && d.uri.fsPath === file && d.isDirty)) {
        throw new Error(`The file has unsaved changes in VS Code: ${file}. Nothing was changed.`);
    }
}

/** Writes all changes, or none if anything fails. */
export async function writeRefactoring({ changes, renames, deletes = [] }: Refactoring): Promise<{ changedFiles: RefactoringResult['changedFiles']; undo: () => Promise<void> }> {
    const { fs } = vscode.workspace;
    const result: RefactoringResult['changedFiles'] = [];
    const steps: Array<{ run: () => Thenable<unknown>; undo: () => Thenable<unknown> }> = [];

    for (const { from, to } of renames) {
        checkAllowed(from);
        checkAllowed(to);
        if (!sameFile(from, to) && (await exists(to))) {
            throw new Error(`The file exists already: ${to}. Nothing was changed.`);
        }
        await fs.createDirectory(vscode.Uri.file(path.dirname(to)));
        steps.push({
            run: () => fs.rename(vscode.Uri.file(from), vscode.Uri.file(to)),
            undo: () => fs.rename(vscode.Uri.file(to), vscode.Uri.file(from)),
        });
        result.push({ file: to, status: 'renamed', from });
    }
    for (const [file, edits] of changes) {
        checkAllowed(file);
        const target = renames.find(r => r.from === file)?.to ?? file;
        const uri = vscode.Uri.file(target);
        if (await exists(file)) {
            const { text, original, encode } = await readText(file);
            const changed = applyTextChanges(text, edits);
            if (changed === text) {
                continue;
            }
            const content = await encode(changed);
            steps.push({ run: () => fs.writeFile(uri, content), undo: () => fs.writeFile(uri, original) });
            if (target === file) {
                result.push({ file, status: 'modified' });
            }
        } else {
            const content = await vscode.workspace.encode(applyTextChanges('', edits), { uri });
            steps.push({ run: () => fs.writeFile(uri, content), undo: () => fs.delete(uri) });
            result.push({ file, status: 'created' });
        }
    }

    for (const file of deletes) {
        checkAllowed(file);
        const uri = vscode.Uri.file(file);
        const original = await fs.readFile(uri);
        steps.push({ run: () => fs.delete(uri), undo: () => fs.writeFile(uri, original) });
        result.push({ file, status: 'deleted' });
    }

    const done: typeof steps = [];
    const undo = async () => {
        for (const step of done.splice(0).reverse()) {
            await step.undo().then(undefined, () => undefined);
        }
    };
    try {
        for (const step of steps) {
            await step.run();
            done.push(step);
        }
    } catch (err) {
        await undo();
        throw err;
    }
    return { changedFiles: result, undo };
}

const currentErrors = () => collectJavaDiagnostics(vscode.languages.getDiagnostics(), { severity: 'error', maxResults: Infinity }).diagnostics;

/** The errors that are not in `before`. Lines are ignored, as they can shift. */
export function findNewErrors(before: JavaDiagnostic[], after: JavaDiagnostic[], renames: Refactoring['renames']): JavaDiagnostic[] {
    const key = (d: JavaDiagnostic) => `${d.file}\n${d.message}`;
    const known = new Map<string, number>();
    for (const d of before) {
        const k = key({ ...d, file: renames.find(r => r.from === d.file)?.to ?? d.file });
        known.set(k, (known.get(k) ?? 0) + 1);
    }
    return after.filter(d => {
        const count = known.get(key(d)) ?? 0;
        known.set(key(d), count - 1);
        return count <= 0;
    });
}

/**
 * Computes a refactoring on the current state of the files, applies it and compiles. With `undoOnErrors`, it is
 * undone if that causes compile errors.
 */
export function refactor(files: string[], compute: () => Promise<Refactoring>, undoOnErrors = false): Promise<RefactoringResult> {
    return withDocuments(async () => {
        await prepareJavaServer(files);
        const before = currentErrors();
        const refactoring = await compute();
        await releaseDocuments();
        const { changedFiles, undo } = await writeRefactoring(refactoring);
        if (!changedFiles.length) {
            throw new Error('There is nothing to change.');
        }
        const note = await updateDiagnostics(
            changedFiles.flatMap(f => (f.from && !sameFile(f.from, f.file) ? [f.from, f.file] : [f.file])),
            BUILD_TIMEOUT_MS,
        );
        const newErrors = findNewErrors(before, currentErrors(), refactoring.renames);
        if (undoOnErrors && newErrors.length) {
            await undo();
            await updateDiagnostics(
                changedFiles.map(f => f.file),
                BUILD_TIMEOUT_MS,
            );
            const errors = newErrors.slice(0, 10).map(e => `${e.file}:${e.line}: ${e.message}`);
            throw new Error(`This would cause ${newErrors.length} compile error${newErrors.length > 1 ? 's' : ''}, so it was undone:\n${errors.join('\n')}`);
        }
        const notes = [note, newErrors.length > MAX_NEW_ERRORS ? `${newErrors.length} new errors, only the first ${MAX_NEW_ERRORS} are listed.` : undefined].filter(Boolean);
        return { changedFiles, newErrors: newErrors.slice(0, MAX_NEW_ERRORS), ...(notes.length ? { note: notes.join(' ') } : {}) };
    });
}

export const RESULT_DESCRIPTION =
    'Writes the changes to disk, compiles, and returns the changed files and the compile errors that are new. Read changed files again before editing them.';

/** Runs a tool and reports exceptions in a way the agent can act on. */
export async function toolResult(run: () => Promise<object>) {
    try {
        const result = await run();
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }], structuredContent: result as Record<string, unknown> };
    } catch (err) {
        return { content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
}

export const filePathInput = z.string().describe('The .java file (absolute, or relative to the workspace).');
