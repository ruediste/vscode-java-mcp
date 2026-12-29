import * as vscode from 'vscode';
import * as z from 'zod';
import { openCurrent } from './documents';
import { resolveFilePath } from './paths';
import { matchesMember, parseMember, parseSymbol, type SymbolSpec } from './symbolSpec';
import { blankCommentsAndStrings } from './textEdits';

export interface JavaSymbol {
    doc: vscode.TextDocument;
    /** Position of the name. */
    position: vscode.Position;
    /** The declaration, unless the symbol was found by its line. */
    declaration?: vscode.DocumentSymbol;
}

/** Inputs to address a symbol, shared by several tools. */
export const symbolInputs = {
    symbol: z
        .string()
        .min(1)
        .describe(
            "The symbol, for example 'com.acme.Foo', 'Foo.Inner', 'Foo#field' or 'Foo#method(String, int)'. The package can be omitted if the type name is unique, " +
                'the parameter types if the method is not overloaded. With filePath and line, just the name as it appears in that line.',
        ),
    filePath: z.string().optional().describe('Look for the symbol in this file (absolute, or relative to the workspace).'),
    line: z.number().int().min(1).optional().describe('1-based line in filePath containing the name. Needed for local variables and parameters.'),
};

/** The Java language server uses Property for some annotation types. */
const TYPE_KINDS = new Set([vscode.SymbolKind.Class, vscode.SymbolKind.Interface, vscode.SymbolKind.Enum, vscode.SymbolKind.Struct, vscode.SymbolKind.Property]);

export const isType = (symbol: { kind: vscode.SymbolKind }) => TYPE_KINDS.has(symbol.kind);

export async function documentSymbols(uri: vscode.Uri): Promise<vscode.DocumentSymbol[]> {
    return (await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri)) ?? [];
}

interface Declaration {
    symbol: vscode.DocumentSymbol;
    /** Names of the enclosing types and of the type itself. */
    path: string[];
}

function declarations(symbols: vscode.DocumentSymbol[], path: string[] = []): Declaration[] {
    return symbols.flatMap(symbol => {
        const own = isType(symbol) ? [...path, parseMember(symbol.name).name] : path;
        return [{ symbol, path: own }, ...declarations(symbol.children ?? [], own)];
    });
}

const location = (uri: vscode.Uri, line: number) => `${uri.scheme === 'file' ? uri.fsPath : uri.path}:${line + 1}`;

function onlyOne<T>(found: T[], what: string, describe: (item: T) => string): T {
    if (!found.length) {
        throw new Error(`${what} was not found.`);
    }
    if (found.length > 1) {
        throw new Error(`${what} is ambiguous. Candidates: ${found.slice(0, 20).map(describe).join('; ')}`);
    }
    return found[0];
}

export const qualifiedName = (s: vscode.SymbolInformation) => (s.name.includes('.') || !s.containerName ? s.name : `${s.containerName}.${s.name}`);

/** Finds a type in the workspace, its dependencies and the JDK. The workspace has priority. */
export async function findType(name: string): Promise<vscode.SymbolInformation> {
    const simpleName = name.slice(name.lastIndexOf('.') + 1);
    let found: vscode.SymbolInformation[] = [];
    for (const query of new Set([name, simpleName])) {
        const symbols = (await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>('vscode.executeWorkspaceSymbolProvider', query)) ?? [];
        found = symbols.filter(s => isType(s) && (qualifiedName(s) === name || qualifiedName(s).endsWith(`.${name}`)));
        if (found.length) {
            break;
        }
    }
    const exact = found.filter(s => qualifiedName(s) === name);
    found = exact.length ? exact : found;
    const own = found.filter(s => s.location.uri.scheme === 'file');
    found = own.length ? own : found;
    // Several modules can have the same dependency.
    const unique = own.length ? found : [...new Map(found.map(s => [qualifiedName(s), s])).values()];
    return onlyOne(unique, `The type '${name}'`, s => `${qualifiedName(s)} (${location(s.location.uri, s.location.range.start.line)})`);
}

/** Opens a file, or the source of a library class. */
export const openSource = (uri: vscode.Uri) => (uri.scheme === 'file' ? openCurrent(uri) : vscode.workspace.openTextDocument(uri));

/** All declarations that the spec could mean in the document; several for overloaded methods. */
export async function findDeclarations(doc: vscode.TextDocument, spec: SymbolSpec): Promise<vscode.DocumentSymbol[]> {
    const found = await searchDeclarations(doc, spec);
    if (!found.length && spec.params) {
        const overloads = await searchDeclarations(doc, { ...spec, params: undefined });
        if (overloads.length) {
            throw new Error(`${spec.member} has no such parameters. Available: ${overloads.map(s => s.name).join('; ')}`);
        }
    }
    return found;
}

async function searchDeclarations(doc: vscode.TextDocument, spec: SymbolSpec): Promise<vscode.DocumentSymbol[]> {
    const wanted = spec.type.split('.');
    return declarations(await documentSymbols(doc.uri))
        .filter(({ symbol, path }) => {
            if (symbol.kind === vscode.SymbolKind.Package) {
                return false;
            }
            const inType = !spec.type || wanted.every((name, i) => path.length < wanted.length - i || path[path.length - wanted.length + i] === name);
            return inType && path.length > 0 && (spec.member === undefined ? isType(symbol) : matchesMember(symbol.name, spec) && !isType(symbol));
        })
        .map(d => d.symbol);
}

function findInLine(doc: vscode.TextDocument, line: number, name: string): vscode.Position {
    if (line > doc.lineCount) {
        throw new Error(`The file has only ${doc.lineCount} lines.`);
    }
    const find = (text: string) => new RegExp(`(?<![\\p{L}\\p{N}_$])${name.replace(/\$/g, '\\$')}(?![\\p{L}\\p{N}_$])`, 'u').exec(text)?.index;
    // Prefer code to comments and strings.
    const character = find(blankCommentsAndStrings(doc.getText()).split(/\r\n|\r|\n/)[line - 1]) ?? find(doc.lineAt(line - 1).text);
    if (character === undefined) {
        throw new Error(`Line ${line} does not contain '${name}': ${doc.lineAt(line - 1).text.trim()}`);
    }
    return new vscode.Position(line - 1, character);
}

export async function resolveSymbol(input: { symbol: string; filePath?: string; line?: number }): Promise<JavaSymbol> {
    const spec = parseSymbol(input.symbol);
    if (input.line !== undefined && !input.filePath) {
        throw new Error('line requires filePath.');
    }
    if (!input.filePath && !spec.type) {
        throw new Error('Add the type to the symbol, or pass filePath.');
    }
    const doc = await openSource(input.filePath ? vscode.Uri.file(resolveFilePath(input.filePath)) : (await findType(spec.type)).location.uri);
    if (input.line !== undefined) {
        return { doc, position: findInLine(doc, input.line, spec.member ?? spec.type.slice(spec.type.lastIndexOf('.') + 1)) };
    }
    let found = await findDeclarations(doc, spec);
    if (!found.length && input.filePath && spec.member === undefined && !spec.type.includes('.')) {
        // A plain name with a file can also be a member.
        found = await findDeclarations(doc, { type: '', member: spec.type });
    }
    const declaration = onlyOne(found, `'${input.symbol}'`, s => `${s.name} (line ${s.selectionRange.start.line + 1})`);
    return { doc, position: declaration.selectionRange.start, declaration };
}
