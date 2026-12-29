import * as assert from 'node:assert';
import type { JavaDiagnostic } from '../../src/tools/diagnostics';
import { combine, packageOf, updateMovedFile, updateReferences, type MovedType } from '../../src/tools/moveFiles';
import { signatureOf } from '../../src/tools/navigation';
import { findNewErrors } from '../../src/tools/refactoring';
import { matchesMember, parseSymbol } from '../../src/tools/symbolSpec';
import { applyTextChanges, blankCommentsAndStrings, lineStarts, positionAt } from '../../src/tools/textEdits';
import { getApi, mcpRequest } from './helpers';

const at = (line: number, character: number, endLine: number, endCharacter: number, newText: string) => ({
    range: { start: { line, character }, end: { line: endLine, character: endCharacter } },
    newText,
});

suite('refactoring', () => {
    test('applies text changes', () => {
        assert.strictEqual(applyTextChanges('ab\ncd\n', [at(1, 0, 1, 1, 'X'), at(0, 1, 0, 1, '1'), at(0, 1, 0, 1, '2')]), 'a12b\nXd\n');
        assert.strictEqual(applyTextChanges('a\r\nb', [at(1, 0, 1, 0, 'x\ny\n')]), 'a\r\nx\r\ny\r\nb');
        assert.strictEqual(applyTextChanges('', [at(0, 0, 0, 0, 'new')]), 'new');
        assert.throws(() => applyTextChanges('abc', [at(0, 0, 0, 2, ''), at(0, 1, 0, 3, '')]), /overlap/);
    });

    test('blanks comments and strings', () => {
        const text = 'a /* Foo */ "Foo\\"" \'"\' b // Foo\nc """\n Foo " """ d';
        const blank = blankCommentsAndStrings(text);
        assert.strictEqual(blank.length, text.length);
        assert.strictEqual(blank.replace(/\s+/g, ' '), 'a b c d');
    });

    test('parses symbols', () => {
        assert.deepStrictEqual(parseSymbol('com.acme.Foo'), { type: 'com.acme.Foo', member: undefined, params: undefined });
        assert.deepStrictEqual(parseSymbol('Foo#bar(final java.util.Map<K, V> map, String... s)'), { type: 'Foo', member: 'bar', params: ['Map', 'String[]'] });
        assert.deepStrictEqual(parseSymbol('#bar()'), { type: '', member: 'bar', params: [] });
        for (const invalid of ['', '#', 'a b', 'Foo#a#b', 'Foo#1', 'Foo#bar(', 'Foo.']) {
            assert.throws(() => parseSymbol(invalid), /Not a valid symbol/, invalid);
        }
        assert.ok(matchesMember('bar(String, List<T>) <T>', parseSymbol('Foo#bar(String, List)')));
        assert.ok(matchesMember('bar(String)', parseSymbol('Foo#bar')));
        assert.ok(!matchesMember('bar(String)', parseSymbol('Foo#bar()')));
    });

    /** Moves type A from p.old to p.next, with the references at every occurrence of 'A' as the language server returns them. */
    function moveReferences(text: string): string {
        const type: MovedType = { name: 'A', fromPackage: 'p.old' };
        const starts = lineStarts(text);
        const positions = [...text.matchAll(/\bA\b/g)].map(m => positionAt(starts, m.index));
        return applyTextChanges(text, combine(text, [updateReferences(text, [{ type, positions }], 'p.next', packageOf(text))]));
    }

    test('updates references to moved classes', () => {
        assert.strictEqual(moveReferences('package x;\n\nimport p.old.A;\n\nclass B { A a; p.old.A b; }\n'), 'package x;\n\nimport p.next.A;\n\nclass B { A a; p.next.A b; }\n');
        assert.strictEqual(moveReferences('package p.old;\n\nclass B { A a; }\n'), 'package p.old;\n\nimport p.next.A;\n\nclass B { A a; }\n');
        assert.strictEqual(moveReferences('package p.old;\n\nimport a.X;\nimport z.X;\n\nclass B { A a; }\n'), 'package p.old;\n\nimport a.X;\nimport p.next.A;\nimport z.X;\n\nclass B { A a; }\n');
        assert.strictEqual(moveReferences('package p.next;\n\nimport p.old.A;\nimport z.X;\nclass B { A a; }\n'), 'package p.next;\n\nimport z.X;\nclass B { A a; }\n');
        assert.strictEqual(moveReferences('package x;\nimport p.old.*;\nclass B { A a; }\n'), 'package x;\nimport p.next.A;\nimport p.old.*;\nclass B { A a; }\n');
        assert.strictEqual(moveReferences('package x;\nimport static p.old.A.f;\nclass B { }\n'), 'package x;\nimport static p.next.A.f;\nclass B { }\n');
        assert.strictEqual(moveReferences('package x;\nimport p.old.A.Inner;\nclass B { Inner i; }\n'), 'package x;\nimport p.next.A.Inner;\nclass B { Inner i; }\n');
        assert.strictEqual(moveReferences('package p.old;\n/** {@link A} */\nclass B { }\n'), 'package p.old;\n/** {@link A} */\nclass B { }\n');
    });

    test('updates the moved class', () => {
        const move = (text: string) => applyTextChanges(text, combine(text, [updateMovedFile(text, packageOf(text), 'p.next', ['Used', 'Unused', 'A', 'Known'], ['A'])]));
        assert.strictEqual(
            move('// package x;\npackage p.old;\n\nimport p.next.C;\nimport q.Known;\n\nclass A { Used u; C c; Known k; } // Unused\n'),
            '// package x;\npackage p.next;\n\nimport p.old.Used;\nimport q.Known;\n\nclass A { Used u; C c; Known k; } // Unused\n',
        );
        assert.strictEqual(move('class A { }\n'), 'package p.next;\n\nclass A { }\n');
    });

    test('finds new errors', () => {
        const error = (file: string, message: string, line = 1) => ({ file, message, line }) as JavaDiagnostic;
        const before = [error('/A', 'x'), error('/B', 'y')];
        const after = [error('/A2', 'x', 5), error('/B', 'y'), error('/B', 'y', 9), error('/C', 'x')];
        assert.deepStrictEqual(findNewErrors(before, after, [{ from: '/A', to: '/A2' }]), [after[2], after[3]]);
    });

    test('extracts signatures', () => {
        assert.strictEqual(signatureOf('/** Doc { */\n  // more\n  @A({"x"})\n  public <T> void a(int b,\n    T c) throws X { }'), 'public <T> void a(int b, T c) throws X');
        assert.strictEqual(signatureOf('@A(b = ")", c = @C(1))\n@Deprecated public @B int a;'), '@Deprecated public @B int a');
        assert.strictEqual(signatureOf('@A public @interface X { }'), 'public @interface X');
        assert.strictEqual(signatureOf('int a = 1;'), 'int a');
    });

    test('reports that the Java extension is missing', async () => {
        const info = (await getApi()).getServerInfo();
        for (const [name, args] of Object.entries({
            rename_java_symbol: { symbol: 'Foo', newName: 'Bar' },
            find_java_references: { symbol: 'Foo' },
            get_java_source: { symbol: 'Foo' },
            list_java_code_actions: { filePath: 'Foo.java', line: 1 },
        })) {
            const { body } = await mcpRequest(info.url!, info.token, 'tools/call', { name, arguments: args });
            assert.strictEqual(body.result.isError, true, name);
            assert.match(body.result.content[0].text, /requires the Java extension/, name);
        }
    });
});
