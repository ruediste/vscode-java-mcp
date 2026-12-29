import { blankCommentsAndStrings, lineStarts, offsetAt, positionAt, type TextChange, type TextPosition } from './textEdits';

/** Computes the text changes for moving classes to another package. Independent of VS Code. */

export interface MovedType {
    name: string;
    fromPackage: string;
}

const escape = (text: string) => text.replace(/[.$]/g, '\\$&');
const WORD = '[\\p{L}\\p{N}\\p{M}_$]';

const packagePattern = /^([ \t]*(?:@[\w.]+(?:\([^)]*\))?\s+)*package\s+)([\w\p{L}$.\s]+?)(\s*;)/mu;

export function packageOf(text: string): string {
    return packagePattern.exec(blankCommentsAndStrings(text))?.[2].replace(/\s/g, '') ?? '';
}

function change(starts: number[], from: number, to: number, newText: string): TextChange {
    return { range: { start: positionAt(starts, from), end: positionAt(starts, to) }, newText };
}

/** The whole line, including the line break. */
function lineRemoval(starts: number[], length: number, offset: number): TextChange {
    const { line } = positionAt(starts, offset);
    return change(starts, starts[line], starts[line + 1] ?? length, '');
}

/** Inserts imports, sorted into the existing ones where possible. */
function importInsertion(text: string, code: string, starts: number[], names: string[]): TextChange[] {
    if (!names.length) {
        return [];
    }
    const lines = [...new Set(names)].sort().map(n => `import ${n};\n`);
    const imports = [...code.matchAll(/^[ \t]*import\s+(?!static\b)([^;]+);/gmu)];
    if (imports.length) {
        return lines.map(newText => {
            const name = newText.slice(7, -2);
            const next = imports.find(i => i[1].replace(/\s/g, '') > name);
            const last = imports[imports.length - 1];
            const line = next ? positionAt(starts, next.index).line : positionAt(starts, last.index + last[0].length).line + 1;
            const atEnd = line >= starts.length;
            const position = atEnd ? positionAt(starts, text.length) : { line, character: 0 };
            return { range: { start: position, end: position }, newText: atEnd ? `\n${newText}` : newText };
        });
    }
    const declaration = packagePattern.exec(code);
    const offset = declaration ? declaration.index + declaration[0].length : 0;
    const position = positionAt(starts, offset);
    return [{ range: { start: position, end: position }, newText: declaration ? `\n\n${lines.join('').trimEnd()}` : `${lines.join('')}\n` }];
}

/**
 * Changes in one file that refers to moved types.
 *
 * @param references the positions at which the type names occur, by type
 * @param newPackage the package of the file after the move
 */
export function updateReferences(
    text: string,
    references: Array<{ type: MovedType; positions: TextPosition[] }>,
    toPackage: string,
    newPackage: string,
): { changes: TextChange[]; imports: string[] } {
    const starts = lineStarts(text);
    const code = blankCommentsAndStrings(text);
    const changes: TextChange[] = [];
    const imports: string[] = [];
    for (const { type, positions } of references) {
        const qualifier = type.fromPackage && new RegExp(`(?<!${WORD}|\\.)${type.fromPackage.split('.').map(escape).join('\\s*\\.\\s*')}\\s*\\.\\s*$`, 'u');
        const importPattern = new RegExp(`^[ \\t]*import\\s+${escape(type.fromPackage)}\\.${escape(type.name)}\\s*;`, 'mu');
        let imported = type.fromPackage !== '' && importPattern.test(code);
        let unqualified = false;
        const seen = new Set<number>();
        for (const position of positions) {
            const offset = offsetAt(starts, text.length, position);
            if (seen.has(offset) || !text.startsWith(type.name, offset)) {
                continue;
            }
            seen.add(offset);
            const match = qualifier ? qualifier.exec(text.slice(0, offset)) : undefined;
            if (match) {
                const { line } = positionAt(starts, offset);
                const wholeLine = code.slice(starts[line], starts[line + 1] ?? text.length);
                if (newPackage === toPackage && importPattern.test(wholeLine) && /^[^;]*;\s*$/.test(wholeLine)) {
                    changes.push(lineRemoval(starts, text.length, offset));
                } else {
                    changes.push(change(starts, match.index, offset, toPackage ? `${toPackage}.` : ''));
                }
            } else if (code.startsWith(type.name, offset)) {
                unqualified = true;
            }
        }
        if (unqualified && !imported && newPackage !== toPackage && toPackage) {
            imports.push(`${toPackage}.${type.name}`);
        }
    }
    return { changes, imports };
}

/** Changes in a moved file itself: its package, and imports of types that were in the same package. */
export function updateMovedFile(text: string, fromPackage: string, toPackage: string, siblings: string[], ownTypes: string[]): { changes: TextChange[]; imports: string[] } {
    const starts = lineStarts(text);
    const code = blankCommentsAndStrings(text);
    const changes: TextChange[] = [];
    const declaration = packagePattern.exec(code);
    if (declaration) {
        const start = declaration.index + declaration[1].length;
        changes.push(change(starts, start, start + declaration[2].length, toPackage));
    } else {
        changes.push(change(starts, 0, 0, `package ${toPackage};\n\n`));
    }
    // Imports from the new package are not needed anymore.
    for (const match of code.matchAll(new RegExp(`^[ \\t]*import\\s+${escape(toPackage)}\\.${WORD}+\\s*;[ \\t]*$`, 'gmu'))) {
        changes.push(lineRemoval(starts, text.length, match.index));
    }
    const imports = siblings.filter(
        name =>
            !ownTypes.includes(name) &&
            new RegExp(`(?<!${WORD}|\\.\\s*)${escape(name)}(?!${WORD})`, 'u').test(code) &&
            !new RegExp(`^[ \\t]*import\\s+[^;]*\\.${escape(name)}\\s*;`, 'mu').test(code),
    );
    return { changes, imports: fromPackage ? imports.map(name => `${fromPackage}.${name}`) : [] };
}

/** All changes in one file as edits that don't overlap. */
export function combine(text: string, parts: Array<{ changes: TextChange[]; imports: string[] }>): TextChange[] {
    const inserted = importInsertion(
        text,
        blankCommentsAndStrings(text),
        lineStarts(text),
        parts.flatMap(p => p.imports),
    );
    const all = new Map([...parts.flatMap(p => p.changes)].map(c => [JSON.stringify(c.range), c]));
    return [...inserted, ...all.values()];
}
