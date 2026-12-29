/** Symbols are addressed by name, as agents don't know columns: com.acme.Foo, com.acme.Foo.Inner, com.acme.Foo#bar(String, int). */
export interface SymbolSpec {
    /** Simple or qualified name; nested types are separated by dots. Empty for '#member' and for names found by file and line. */
    type: string;
    member?: string;
    /** Simple names of the parameter types; undefined if not given. */
    params?: string[];
}

export const SYMBOL_SYNTAX = "Expected for example 'com.acme.Foo', 'Foo.Inner', 'Foo#field' or 'Foo#method(String, int)'.";

function stripGenerics(text: string): string {
    let depth = 0;
    let result = '';
    for (const c of text) {
        if (c === '<') {
            depth++;
        } else if (c === '>') {
            depth--;
        } else if (!depth) {
            result += c;
        }
    }
    return result;
}

/** 'java.util.Map<K, V> map, String... s' → ['Map', 'String[]'] */
function parseParams(text: string): string[] {
    const plain = stripGenerics(text).trim();
    if (!plain) {
        return [];
    }
    return plain.split(',').map(p => {
        const type = p
            .replace(/\.\.\./, '[]')
            .replace(/\s+\[/g, '[')
            .trim()
            .replace(/^final\s+/, '')
            .split(/\s+/)[0];
        return type.replace(/^.*\./, '');
    });
}

/** Splits 'name(params)' as used in specs and in the document symbols of the Java language server. */
export function parseMember(text: string): { name: string; params?: string[] } {
    const open = text.indexOf('(');
    if (open < 0) {
        return { name: stripGenerics(text).trim() };
    }
    return { name: stripGenerics(text.slice(0, open)).trim(), params: parseParams(text.slice(open + 1, text.lastIndexOf(')'))) };
}

const IDENTIFIER = /^[\p{L}\p{Nl}_$][\p{L}\p{Nl}\p{N}\p{M}_$]*$/u;

export const isIdentifier = (name: string) => IDENTIFIER.test(name);

export function parseSymbol(text: string): SymbolSpec {
    const [typePart, memberPart, ...rest] = text.trim().split('#');
    const type = stripGenerics(typePart).trim();
    const member = memberPart === undefined ? undefined : parseMember(memberPart);
    const validType = type === '' ? !!member : type.split('.').every(isIdentifier);
    if (rest.length || !validType || (member && !isIdentifier(member.name)) || (memberPart?.includes('(') && !memberPart.trimEnd().endsWith(')'))) {
        throw new Error(`Not a valid symbol: '${text}'. ${SYMBOL_SYNTAX}`);
    }
    return { type, member: member?.name, params: member?.params };
}

/** Whether a declared member, such as 'bar(String, List<T>) <T>', is meant by the spec. */
export function matchesMember(declared: string, spec: SymbolSpec): boolean {
    const { name, params } = parseMember(declared);
    return name === spec.member && (!spec.params || (!!params && params.length === spec.params.length && params.every((p, i) => p === spec.params![i])));
}
