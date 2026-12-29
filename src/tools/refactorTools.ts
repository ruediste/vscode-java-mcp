import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { openCurrent, readFileText } from './documents';
import { combine, packageOf, updateMovedFile, updateReferences, type MovedType } from './moveFiles';
import { resolveFilePath } from './paths';
import { addChanges, fromWorkspaceEdit, newRefactoring, refactor, RESULT_DESCRIPTION, toolResult, type Refactoring } from './refactoring';
import { documentSymbols, isType, resolveSymbol, symbolInputs } from './symbols';
import { isIdentifier, parseMember } from './symbolSpec';
import { lineStarts, offsetAt, type TextPosition } from './textEdits';

const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

async function computeRename(input: { symbol: string; filePath?: string; line?: number }, newName: string): Promise<Refactoring> {
    const { doc, position } = await resolveSymbol(input);
    if (doc.uri.scheme !== 'file') {
        throw new Error(`${input.symbol} is declared in a library and can't be renamed.`);
    }
    if (/^\s*package\b/.test(doc.lineAt(position.line).text)) {
        throw new Error('Packages cannot be renamed. Use move_java_files to move classes.');
    }
    const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>('vscode.executeDocumentRenameProvider', doc.uri, position, newName);
    if (!edit) {
        throw new Error(`The Java language server can't rename ${input.symbol}.`);
    }
    return fromWorkspaceEdit(edit);
}

/** Names of the classes that are in the same package, in any source folder. */
async function siblingTypes(packageName: string): Promise<string[]> {
    if (!packageName) {
        return [];
    }
    const files = await vscode.workspace.findFiles(`**/${packageName.replace(/\./g, '/')}/*.java`, '**/{target,build,bin,node_modules}/**');
    return [...new Set(files.map(f => path.basename(f.fsPath, '.java')).filter(isIdentifier))];
}

async function computeMove(files: string[], toPackage: string): Promise<Refactoring> {
    const result = newRefactoring();
    const fromPackages = new Map<string, string>();
    const ownTypes = new Map<string, string[]>();
    /** Positions of the moved types, by file. */
    const references = new Map<string, Map<MovedType, TextPosition[]>>();

    for (const file of files) {
        if (!file.endsWith('.java') || ['package-info.java', 'module-info.java'].includes(path.basename(file))) {
            throw new Error(`Only files with classes can be moved: ${file}`);
        }
        const doc = await openCurrent(vscode.Uri.file(file));
        const fromPackage = packageOf(doc.getText());
        const segments = fromPackage ? fromPackage.split('.') : [];
        const folder = path.dirname(file).split(path.sep);
        if (segments.length && folder.slice(-segments.length).join('.') !== fromPackage) {
            throw new Error(`The package ${fromPackage} does not match the folder of ${file}.`);
        }
        if (fromPackage === toPackage) {
            throw new Error(`${file} is already in ${toPackage}.`);
        }
        const root = folder.slice(0, folder.length - segments.length).join(path.sep);
        result.renames.push({ from: file, to: path.join(root, ...toPackage.split('.'), path.basename(file)) });
        fromPackages.set(file, fromPackage);

        const types = (await documentSymbols(doc.uri)).filter(isType);
        ownTypes.set(
            file,
            types.map(t => parseMember(t.name).name),
        );
        for (const type of types) {
            const moved: MovedType = { name: parseMember(type.name).name, fromPackage };
            const found = (await vscode.commands.executeCommand<vscode.Location[] | undefined>('vscode.executeReferenceProvider', doc.uri, type.selectionRange.start)) ?? [];
            for (const { uri, range } of found) {
                if (uri.scheme !== 'file') {
                    continue;
                }
                const byType = references.get(uri.fsPath) ?? new Map<MovedType, TextPosition[]>();
                references.set(uri.fsPath, byType);
                // The range can include the package.
                const content = await readFileText(uri);
                const starts = lineStarts(content);
                const text = content.slice(offsetAt(starts, content.length, range.start), offsetAt(starts, content.length, range.end));
                const offset = text.lastIndexOf(moved.name);
                const lines = text.slice(0, Math.max(offset, 0)).split(/\r\n|\r|\n/);
                const line = range.start.line + lines.length - 1;
                const character = lines[lines.length - 1].length + (lines.length === 1 ? range.start.character : 0);
                byType.set(moved, [...(byType.get(moved) ?? []), { line, character }]);
            }
        }
    }

    const allMoved = [...ownTypes.values()].flat();
    for (const file of new Set([...files, ...references.keys()])) {
        const text = await readFileText(vscode.Uri.file(file));
        const fromPackage = fromPackages.get(file);
        const refs = [...(references.get(file) ?? [])].map(([type, positions]) => ({ type, positions }));
        const parts = [updateReferences(text, refs, toPackage, fromPackage === undefined ? packageOf(text) : toPackage)];
        if (fromPackage !== undefined) {
            const siblings = (await siblingTypes(fromPackage)).filter(name => !allMoved.includes(name));
            parts.push(updateMovedFile(text, fromPackage, toPackage, siblings, ownTypes.get(file)!));
        }
        addChanges(result, file, combine(text, parts));
    }
    return result;
}

export function registerRefactorTools(server: McpServer): void {
    server.registerTool(
        'rename_java_symbol',
        {
            title: 'Rename a Java symbol',
            description:
                'Renames a Java class, method, field, parameter or local variable everywhere in the workspace, using the Java language server. Prefer it to search and replace: ' +
                'other overloads and unrelated symbols with the same name stay as they are, overriding methods are renamed too, and the file of a renamed class is renamed. ' +
                `Text in strings and non-Java files is not changed. ${RESULT_DESCRIPTION}`,
            inputSchema: z.object({ ...symbolInputs, newName: z.string().refine(isIdentifier, 'Not a Java identifier').describe('The new simple name.') }),
            annotations,
        },
        input => toolResult(() => refactor(input.filePath ? [resolveFilePath(input.filePath)] : [], () => computeRename(input, input.newName))),
    );

    server.registerTool(
        'move_java_files',
        {
            title: 'Move Java files to another package',
            description:
                'Moves .java files to another package in the same source folder, creating it if needed, and updates the package declarations, imports and qualified names in all Java files. ' +
                `Non-Java files, such as XML configuration, are not changed. ${RESULT_DESCRIPTION} Errors can occur if code relied on package-private access.`,
            inputSchema: z.object({
                filePaths: z.array(z.string()).min(1).max(50).describe('The .java files to move (absolute, or relative to the workspace).'),
                targetPackage: z
                    .string()
                    .refine(p => p.split('.').every(isIdentifier), 'Not a package name')
                    .describe("For example 'com.acme.billing'."),
            }),
            annotations,
        },
        ({ filePaths, targetPackage }) =>
            toolResult(async () => {
                const files = [...new Set(filePaths.map(f => path.normalize(resolveFilePath(f))))];
                await Promise.all(files.map(f => fs.access(f)));
                return refactor(files, () => computeMove(files, targetPackage));
            }),
    );
}
