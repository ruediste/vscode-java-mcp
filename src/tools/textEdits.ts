/** Text edits on plain strings, independent of VS Code documents. Lines and characters are 0-based. */

export interface TextPosition {
    line: number;
    character: number;
}

export interface TextChange {
    range: { start: TextPosition; end: TextPosition };
    newText: string;
}

/** The offsets at which the lines start. */
export function lineStarts(text: string): number[] {
    const starts = [0];
    for (const match of text.matchAll(/\r\n|\r|\n/g)) {
        starts.push(match.index + match[0].length);
    }
    return starts;
}

export function offsetAt(starts: number[], textLength: number, position: TextPosition): number {
    if (position.line >= starts.length) {
        return textLength;
    }
    return Math.min(starts[position.line] + position.character, starts[position.line + 1] ?? textLength);
}

export function positionAt(starts: number[], offset: number): TextPosition {
    let line = 0;
    let end = starts.length;
    while (line + 1 < end) {
        const middle = (line + end) >> 1;
        if (starts[middle] <= offset) {
            line = middle;
        } else {
            end = middle;
        }
    }
    return { line, character: offset - starts[line] };
}

/** Applies the edits, which all refer to the original text. Inserted lines get the line separator of the text. */
export function applyTextChanges(text: string, changes: readonly TextChange[]): string {
    const starts = lineStarts(text);
    const eol = /\r\n|\r|\n/.exec(text)?.[0] ?? '\n';
    const sorted = changes
        .map(c => ({ start: offsetAt(starts, text.length, c.range.start), end: offsetAt(starts, text.length, c.range.end), newText: c.newText }))
        .sort((a, b) => a.start - b.start || a.end - b.end); // stable, so that insertions at the same position keep their order
    let result = '';
    let position = 0;
    for (const { start, end, newText } of sorted) {
        if (start < position) {
            throw new Error('The changes overlap.');
        }
        result += text.slice(position, start) + newText.replace(/\r\n|\r|\n/g, eol);
        position = end;
    }
    return result + text.slice(position);
}

/** Replaces the content of comments, strings and character literals by spaces, keeping all offsets. */
export function blankCommentsAndStrings(text: string): string {
    return text.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:(?<!\\)"""|$)|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?/g, m => m.replace(/[^\r\n]/g, ' '));
}
