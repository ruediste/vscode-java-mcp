import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { readFileText, withDocuments } from './documents';
import { resolveFilePath } from './paths';
import { prepareJavaServer, toolResult } from './refactoring';
import { documentSymbols, findDeclarations, findType, isType, openSource, qualifiedName, resolveSymbol, symbolInputs } from './symbols';
import { parseMember, parseSymbol } from './symbolSpec';

const MAX_SOURCE_CHARS = 60_000;

interface Reference {
    file: string;
    /** 1-based */
    line: number;
    text: string;
    /** The enclosing method, field or type. */
    in?: string;
}

/** Name of the innermost declaration around the position, for example 'Foo#bar(String)'. */
export function enclosingDeclaration(symbols: vscode.DocumentSymbol[], position: vscode.Position, types = ''): string | undefined {
    for (const symbol of symbols) {
        if (symbol.kind === vscode.SymbolKind.Package || !symbol.range.contains(position)) {
            continue;
        }
        if (isType(symbol)) {
            const type = types ? `${types}.${parseMember(symbol.name).name}` : parseMember(symbol.name).name;
            return enclosingDeclaration(symbol.children ?? [], position, type) ?? type;
        }
        return `${types}#${symbol.name}`;
    }
    return undefined;
}

async function describeLocations(locations: vscode.Location[]): Promise<Reference[]> {
    const files = new Map<string, { symbols: vscode.DocumentSymbol[]; lines: string[] }>();
    const result: Reference[] = [];
    for (const { uri, range } of locations) {
        let file = files.get(uri.fsPath);
        if (!file) {
            file = { symbols: await documentSymbols(uri), lines: (await readFileText(uri)).split(/\r\n|\r|\n/) };
            files.set(uri.fsPath, file);
        }
        const inside = enclosingDeclaration(file.symbols, range.start);
        result.push({ file: uri.fsPath, line: range.start.line + 1, text: file.lines[range.start.line]?.trim() ?? '', ...(inside ? { in: inside } : {}) });
    }
    return result;
}

/** VS Code returns Location or LocationLink. */
const toLocation = (l: vscode.Location | vscode.LocationLink) => ('targetUri' in l ? new vscode.Location(l.targetUri, l.targetSelectionRange ?? l.targetRange) : l);

async function findReferences(input: { symbol: string; filePath?: string; line?: number }, kind: 'references' | 'implementations', maxResults: number) {
    const { doc, position } = await resolveSymbol(input);
    const query = async (command: string) =>
        ((await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink> | undefined>(command, doc.uri, position)) ?? []).map(toLocation);
    const definitions = await query('vscode.executeDefinitionProvider');
    const isDefinition = (l: vscode.Location) => definitions.some(d => d.uri.toString() === l.uri.toString() && d.range.start.isEqual(l.range.start));
    const all = await query(kind === 'references' ? 'vscode.executeReferenceProvider' : 'vscode.executeImplementationProvider');
    const found = [...new Map(all.filter(l => l.uri.scheme === 'file' && !isDefinition(l)).map(l => [`${l.uri.fsPath}:${l.range.start.line}`, l])).values()].sort(
        (a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath) || a.range.start.line - b.range.start.line,
    );
    const [declaration] = await describeLocations(definitions.filter(d => d.uri.scheme === 'file').slice(0, 1));
    return {
        ...(declaration ? { declaration } : {}),
        total: found.length,
        truncated: found.length > maxResults,
        results: await describeLocations(found.slice(0, maxResults)),
    };
}

const ANNOTATION = /^@(?!interface\b|Deprecated\b)[\w.]+\s*(?:\((?:[^()"]|"(?:\\.|[^"\\])*"|\([^()]*\))*\))?\s*/;

/** The declaration without documentation, annotations and body. */
export function signatureOf(source: string): string {
    let text = source.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*/, '');
    while (ANNOTATION.test(text)) {
        text = text.replace(ANNOTATION, '');
    }
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '(') {
            depth++;
        } else if (c === ')') {
            depth--;
        } else if (!depth && (c === '{' || c === ';' || c === '=')) {
            text = text.slice(0, i);
            break;
        }
    }
    return text.replace(/\s+/g, ' ').trim();
}

function outline(doc: vscode.TextDocument, symbols: vscode.DocumentSymbol[], isLibrary: boolean, indent = ''): string[] {
    return symbols.flatMap(symbol => {
        if (symbol.kind === vscode.SymbolKind.Package) {
            return [];
        }
        const signature = signatureOf(doc.getText(symbol.range)) || symbol.name;
        if (isLibrary && /^(?:@Deprecated(?:\([^)]*\))?\s+)?private\b/.test(signature)) {
            return [];
        }
        return [`${symbol.selectionRange.start.line + 1}: ${indent}${signature}`, ...(isType(symbol) ? outline(doc, symbol.children ?? [], isLibrary, `${indent}    `) : [])];
    });
}

const shorten = (text: string) => (text.length > MAX_SOURCE_CHARS ? `${text.slice(0, MAX_SOURCE_CHARS)}\n... (truncated)` : text);

async function getSource(symbol: string, filePath: string | undefined, full: boolean): Promise<string> {
    const spec = parseSymbol(symbol);
    if (!filePath && !spec.type) {
        throw new Error('Add the type to the symbol, or pass filePath.');
    }
    const type = filePath ? undefined : await findType(spec.type);
    const uri = type?.location.uri ?? vscode.Uri.file(resolveFilePath(filePath!));
    const doc = await openSource(uri);
    const isLibrary = uri.scheme !== 'file';
    const header = `// ${type ? qualifiedName(type) : symbol} (${isLibrary ? 'library' : uri.fsPath})\n`;
    const found = await findDeclarations(doc, spec);
    if (!found.length) {
        throw new Error(`'${symbol}' was not found in ${isLibrary ? type!.name : uri.fsPath}.`);
    }
    if (spec.member === undefined && !full) {
        return shorten(`${header}// Outline with line numbers. Get the source of a member with '${symbol}#member'.\n${outline(doc, found, isLibrary).join('\n')}`);
    }
    const sources = found.map(s => {
        const range = new vscode.Range(s.range.start.with({ character: 0 }), s.range.end);
        return `// line ${s.range.start.line + 1}\n${doc.getText(range)}`;
    });
    return shorten(header + sources.join('\n\n'));
}

export function registerNavigationTools(server: McpServer): void {
    server.registerTool(
        'find_java_references',
        {
            title: 'Find references to a Java symbol',
            description:
                'Finds where a Java class, method, field, parameter or local variable is used in the workspace, or its implementations and overriding methods. ' +
                'Prefer it to text search: overloads and unrelated symbols with the same name are told apart. ' +
                'Every result has the enclosing method in "in", so for a method these are its callers. Use it before changing a signature or deleting code.',
            inputSchema: z.object({
                ...symbolInputs,
                kind: z.enum(['references', 'implementations']).default('references').describe("'implementations' returns subtypes, or overriding methods."),
                maxResults: z.number().int().min(1).max(1000).default(200),
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        ({ kind, maxResults, ...input }) =>
            toolResult(() =>
                withDocuments(async () => {
                    await prepareJavaServer(input.filePath ? [resolveFilePath(input.filePath)] : []);
                    return findReferences(input, kind, maxResults);
                }),
            ),
    );

    server.registerTool(
        'get_java_source',
        {
            title: 'Get the API or source of a Java class',
            description:
                'Returns the outline of a Java class (its members with signatures), or the source of a member with its documentation. ' +
                'Works for classes of the workspace, its dependencies and the JDK, in exactly the versions the project uses. ' +
                'Use it instead of guessing the API of a library or unpacking JAR files. Library classes without attached sources are decompiled.',
            inputSchema: z.object({
                symbol: z
                    .string()
                    .min(1)
                    .describe(
                        "'java.util.List' for an outline, 'java.util.List#of' for the source of all overloads, 'java.util.List#add(int, E)' for one, with the parameter types as declared. The package can be omitted if the name is unique.",
                    ),
                filePath: symbolInputs.filePath,
                full: z.boolean().default(false).describe('Return the complete source of the class instead of the outline.'),
            }),
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ symbol, filePath, full }) => {
            try {
                const text = await withDocuments(async () => {
                    await prepareJavaServer(filePath ? [resolveFilePath(filePath)] : []);
                    return getSource(symbol, filePath, full);
                });
                return { content: [{ type: 'text', text }] };
            } catch (err) {
                return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
            }
        },
    );
}
