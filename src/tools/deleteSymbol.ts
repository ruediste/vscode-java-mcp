import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { readFileText } from './documents';
import { describeLocations, toLocation } from './navigation';
import { resolveFilePath } from './paths';
import { addChanges, newRefactoring, refactor, toolResult, type Refactoring } from './refactoring';
import { documentSymbols, isType, openSource, resolveSymbol, type JavaSymbol } from './symbols';
import { parseMember } from './symbolSpec';
import { blankCommentsAndStrings, lineStarts, offsetAt, positionAt } from './textEdits';

type Declaration = JavaSymbol & { symbol: string; declaration: vscode.DocumentSymbol };

const MAX_LISTED_USAGES = 20;
const MAX_RESOURCES = 3000;

/** Annotations that don't make a framework use the code. */
const HARMLESS_ANNOTATIONS = new Set(['Override', 'Deprecated', 'SuppressWarnings', 'SafeVarargs', 'FunctionalInterface', 'Nullable', 'NonNull', 'Nonnull', 'NotNull', 'Generated']);
/** Members that the JVM uses by their name. */
const SPECIAL_MEMBERS = new Set(['main', 'serialVersionUID', 'serialPersistentFields', 'readObject', 'writeObject', 'readObjectNoData', 'readResolve', 'writeReplace', 'readExternal', 'writeExternal']);

/** Names of the annotations in the source that can have an effect at runtime. */
export function relevantAnnotations(source: string): string[] {
    const names = [...blankCommentsAndStrings(source).matchAll(/@\s*([\p{L}_$][\p{L}\p{N}_$.]*)/gu)].map(m => m[1].replace(/^.*\./, ''));
    return [...new Set(names)].filter(n => n !== 'interface' && !HARMLESS_ANNOTATIONS.has(n));
}

/** The offsets to remove for a declaration: whole lines, with one of the blank lines around it. */
export function removalRange(text: string, start: number, end: number): { start: number; end: number } {
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const newLine = text.indexOf('\n', end);
    const lineEnd = newLine < 0 ? text.length : newLine + 1;
    if (text.slice(lineStart, start).trim() || text.slice(end, lineEnd).trim()) {
        return { start, end };
    }
    const before = /(?:^|\n)([ \t\r]*\n)$/.exec(text.slice(0, lineStart))?.[1];
    const after = /^[ \t\r]*\n/.exec(text.slice(lineEnd))?.[0];
    const isLast = /^\s*(?:\}|$)/.test(text.slice(lineEnd));
    if (before && (after || isLast)) {
        return { start: lineStart - before.length, end: lineEnd };
    }
    const isFirst = /\{\s*$/.test(text.slice(0, lineStart));
    return { start: lineStart, end: after && isFirst ? lineEnd + after.length : lineEnd };
}

const query = async (command: string, uri: vscode.Uri, position: vscode.Position) =>
    ((await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink> | undefined>(command, uri, position)) ?? []).map(toLocation);

function enclosingType(symbols: vscode.DocumentSymbol[], inner: vscode.DocumentSymbol): vscode.DocumentSymbol | undefined {
    for (const symbol of symbols.filter(s => isType(s) && s.range.contains(inner.selectionRange) && !s.selectionRange.isEqual(inner.selectionRange))) {
        return enclosingType(symbol.children ?? [], inner) ?? symbol;
    }
    return undefined;
}

/** A supertype that seems to declare the method too. Parameters are only counted, as they can be type variables. */
async function overriddenIn(target: Declaration, isDeleted: (l: vscode.Location) => boolean): Promise<string | undefined> {
    const { name, params } = parseMember(target.declaration.name);
    const type = enclosingType(await documentSymbols(target.doc.uri), target.declaration);
    if (!type || !params) {
        return undefined;
    }
    const start = await vscode.commands.executeCommand<vscode.TypeHierarchyItem[] | undefined>('vscode.prepareTypeHierarchy', target.doc.uri, type.selectionRange.start);
    const pending = [...(start ?? [])];
    const seen = new Set<string>();
    for (let item = pending.shift(); item; item = pending.shift()) {
        for (const parent of (await vscode.commands.executeCommand<vscode.TypeHierarchyItem[] | undefined>('vscode.provideSupertypes', item)) ?? []) {
            const key = `${parent.uri} ${parent.name}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            pending.push(parent);
            await openSource(parent.uri);
            const declares = (symbols: vscode.DocumentSymbol[]): boolean =>
                symbols.some(s => {
                    const member = parseMember(s.name);
                    if (isType(s)) {
                        return declares(s.children ?? []);
                    }
                    return member.name === name && member.params?.length === params.length && !isDeleted(new vscode.Location(parent.uri, s.selectionRange));
                });
            // Only the supertype itself, not other types in its file.
            const find = (symbols: vscode.DocumentSymbol[]): vscode.DocumentSymbol | undefined =>
                symbols.find(s => isType(s) && parseMember(s.name).name === parseMember(parent.name).name) ?? symbols.map(s => find(s.children ?? [])).find(Boolean);
            const declaration = find(await documentSymbols(parent.uri));
            if (declaration && declares((declaration.children ?? []).filter(c => !isType(c)))) {
                return parent.name;
            }
        }
    }
    return undefined;
}

/** Configuration files that contain the qualified name of the type. */
async function resourcesWith(names: string[]): Promise<string[]> {
    // Nested braces are not supported in these patterns.
    const patterns = ['**/*.{xml,properties,yml,yaml,json,toml,conf,gradle,kts,factories,imports}', '**/META-INF/services/*'];
    const files = (await Promise.all(patterns.map(p => vscode.workspace.findFiles(p, '**/{target,build,bin,out,node_modules,.git}/**', MAX_RESOURCES)))).flat();
    const result: string[] = [];
    for (const file of files) {
        const text = await readFileText(file).catch(() => '');
        if (names.some(name => new RegExp(`(?<![\\p{L}\\p{N}_$.])${name.replace(/[.$]/g, '\\$&')}(?![\\p{L}\\p{N}_$])`, 'u').test(text))) {
            result.push(file.fsPath);
        }
    }
    return result;
}

async function computeDelete(input: { symbols: string[]; filePath?: string; allowAnnotated: boolean }): Promise<Refactoring> {
    const targets: Declaration[] = [];
    for (const symbol of input.symbols) {
        const { doc, position, declaration } = await resolveSymbol({ symbol, filePath: input.filePath });
        if (!declaration || doc.uri.scheme !== 'file') {
            throw new Error(`${symbol} is declared in a library.`);
        }
        if (declaration.kind === vscode.SymbolKind.EnumMember) {
            throw new Error(`${symbol} is an enum constant. Those can be used through values() and valueOf(), so check it and edit the file yourself.`);
        }
        targets.push({ symbol, doc, position, declaration });
    }
    const isDeleted = ({ uri, range }: vscode.Location) => targets.some(t => t.doc.uri.toString() === uri.toString() && t.declaration.range.contains(range));

    for (const target of targets) {
        const { symbol, doc, position, declaration } = target;
        const { name, params } = parseMember(declaration.name);
        const refuse = (reason: string) => new Error(`${symbol} was not deleted: ${reason}`);
        const annotations = relevantAnnotations(doc.getText(declaration.range));
        if (annotations.length && !input.allowAnnotated) {
            throw refuse(`it has annotations through which frameworks can use it (${annotations.map(a => `@${a}`).join(', ')}). Pass allowAnnotated: true if you are sure.`);
        }
        const special = isType(declaration) ? (declaration.children ?? []).map(c => parseMember(c.name).name).filter(n => n === 'main') : [name].filter(n => SPECIAL_MEMBERS.has(n));
        if (special.length) {
            throw refuse(isType(declaration) ? 'it has a main method.' : `${name} is called by the JVM.`);
        }
        if (params) {
            const parent = await overriddenIn(target, isDeleted);
            if (parent) {
                throw refuse(`it seems to override or implement the method of ${parent}, so it can be called through that.`);
            }
        }
        const found = [
            ...(await query('vscode.executeReferenceProvider', doc.uri, position)),
            // Overriding methods
            ...(params ? await query('vscode.executeImplementationProvider', doc.uri, position) : []),
        ];
        const usages = [...new Map(found.filter(l => !isDeleted(l)).map(l => [`${l.uri}:${l.range.start.line}`, l])).values()];
        if (usages.length) {
            const listed = (await describeLocations(usages.filter(l => l.uri.scheme === 'file').slice(0, MAX_LISTED_USAGES))).map(u => `${u.file}:${u.line}: ${u.text}`);
            throw refuse(`it is used in ${usages.length} place${usages.length > 1 ? 's' : ''}:\n${listed.join('\n')}${usages.length > listed.length ? '\n...' : ''}`);
        }
        if (isType(declaration)) {
            const packageName = /^\s*package\s+([\w.]+)\s*;/m.exec(blankCommentsAndStrings(doc.getText()))?.[1];
            const outer = enclosingType(await documentSymbols(doc.uri), declaration);
            const qualified = [packageName, outer && parseMember(outer.name).name, name].filter(Boolean);
            const resources = await resourcesWith([qualified.join('.'), ...(outer ? [`${[packageName, parseMember(outer.name).name].filter(Boolean).join('.')}$${name}`] : [])]);
            if (resources.length) {
                throw refuse(`its name is used in ${resources.join(', ')}`);
            }
        }
    }

    const result: Refactoring = { ...newRefactoring(), deletes: [] };
    for (const doc of new Set(targets.map(t => t.doc))) {
        const inFile = targets.filter(t => t.doc === doc);
        const topLevel = (await documentSymbols(doc.uri)).filter(isType);
        if (topLevel.length && topLevel.every(type => inFile.some(t => t.declaration.selectionRange.isEqual(type.selectionRange)))) {
            result.deletes!.push(doc.uri.fsPath);
            continue;
        }
        const text = await readFileText(doc.uri);
        const starts = lineStarts(text);
        // Members of deleted types are deleted with them.
        const outermost = inFile.filter(t => !inFile.some(o => o !== t && o.declaration.range.contains(t.declaration.range) && !o.declaration.range.isEqual(t.declaration.range)));
        const ranges = outermost.map(t => removalRange(text, offsetAt(starts, text.length, t.declaration.range.start), offsetAt(starts, text.length, t.declaration.range.end))).sort((a, b) => a.start - b.start);
        const merged: typeof ranges = [];
        for (const range of ranges) {
            const previous = merged[merged.length - 1];
            if (previous && range.start <= previous.end) {
                previous.end = Math.max(previous.end, range.end);
            } else {
                merged.push(range);
            }
        }
        addChanges(
            result,
            doc.uri.fsPath,
            merged.map(({ start, end }) => ({ range: { start: positionAt(starts, start), end: positionAt(starts, end) }, newText: '' })),
        );
    }
    return result;
}

export function registerDeleteTool(server: McpServer): void {
    server.registerTool(
        'delete_java_symbol',
        {
            title: 'Delete unused Java code',
            description:
                'Deletes classes, methods or fields, with their documentation, but only if nothing uses them. Otherwise nothing is changed and the usages are returned. ' +
                'Code that overrides something, has a main method, has annotations for frameworks, or is named in configuration files counts as used. ' +
                'The workspace is compiled afterwards, and the deletion is undone if there are new errors. ' +
                'Usages by reflection, and by code outside of the workspace, are not found. Imports that become unused stay; format_java_files with organizeImports removes them.',
            inputSchema: z.object({
                symbols: z
                    .array(z.string().min(1))
                    .min(1)
                    .max(50)
                    .describe("For example ['com.acme.Foo', 'Bar#field', 'Bar#method(String, int)']. They can use each other, so pass code that is only used by other unused code together with it."),
                filePath: z.string().optional().describe('Look for the symbols in this file (absolute, or relative to the workspace).'),
                allowAnnotated: z.boolean().default(false).describe('Also delete code with annotations such as @Test, @Bean or @Entity.'),
            }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        },
        input => toolResult(() => refactor(input.filePath ? [resolveFilePath(input.filePath)] : [], () => computeDelete(input), true)),
    );
}
