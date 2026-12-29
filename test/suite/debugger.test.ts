import * as assert from 'node:assert';
import { firstLineWithCode, toBinaryName } from '../../src/tools/debugger';
import { summarizeStack } from '../../src/tools/debugState';
import { relevantAnnotations, removalRange } from '../../src/tools/deleteSymbol';
import { rankTypeName, typeFilter } from '../../src/tools/navigation';

suite('debugger, deletion and type search', () => {
    test('summarizes stacks', () => {
        const frames = 'lLLLoLoLLLL'.split('').map((c, i) => ({ text: `f${i}`, own: c === 'o' }));
        assert.deepStrictEqual(summarizeStack(frames, 80, 4), ['#0 f0', '#1 f1', '... 2 library frames', '#4 f4', '... 1 library frame', '#6 f6', '#7 f7', '... 72 library frames']);
        const recursion = Array.from({ length: 100 }, (_, i) => ({ text: 'r', own: i >= 0 }));
        assert.strictEqual(summarizeStack(recursion, 100, 0).pop(), '... 75 more frames');
    });

    test('names nested classes like the JVM', () => {
        assert.strictEqual(toBinaryName('java.util.List'), 'java.util.List');
        assert.strictEqual(toBinaryName('java.util.Map.Entry'), 'java.util.Map$Entry');
        assert.strictEqual(toBinaryName('a.B.C.D'), 'a.B$C$D');
        assert.strictEqual(toBinaryName('Foo'), 'Foo');
        assert.strictEqual(toBinaryName('Foo.Bar'), 'Foo$Bar');
    });

    test('removes whole lines and one blank line', () => {
        const remove = (text: string) => {
            const start = text.indexOf('<');
            const end = text.indexOf('>') - 1;
            const plain = text.replace(/[<>]/g, '');
            const range = removalRange(plain, start, end);
            return plain.slice(0, range.start) + plain.slice(range.end);
        };
        assert.strictEqual(remove('{\n  a;\n\n  <b;>\n\n  c;\n}\n'), '{\n  a;\n\n  c;\n}\n');
        assert.strictEqual(remove('{\n  a;\n\n  <b;>\n}\n'), '{\n  a;\n}\n');
        assert.strictEqual(remove('{\n  <a;>\n\n  b;\n}\n'), '{\n  b;\n}\n');
        assert.strictEqual(remove('{\n  a;\n  <b;>\n  c;\n}\n'), '{\n  a;\n  c;\n}\n');
        assert.strictEqual(remove('{\r\n  a;\r\n\r\n  <b;>\r\n}\r\n'), '{\r\n  a;\r\n}\r\n');
        assert.strictEqual(remove('{ int a; <int b;> }'), '{ int a;  }');
        assert.strictEqual(remove('class A {}\n\n<class B {}>'), 'class A {}\n');
    });

    test('finds annotations that matter', () => {
        assert.deepStrictEqual(relevantAnnotations('/** @param x */ @Override @jakarta.inject.Inject @Test(name = "@Foo") void a() {}'), ['Inject', 'Test']);
        assert.deepStrictEqual(relevantAnnotations('@interface Foo {}'), []);
    });

    test('filters and ranks types', () => {
        const filter = (pattern: string, name: string) => typeFilter(pattern)(name);
        assert.ok(filter('Foo', 'a.b.Foo'));
        assert.ok(filter('a.b.*Foo', 'a.b.MyFoo'));
        assert.ok(!filter('a.b.*Foo', 'a.b.c.MyFoo'));
        assert.ok(filter('b.Foo', 'a.b.Foo'));
        assert.ok(!filter('b.Foo', 'a.xb.Foo'));
        assert.ok(filter('java.util.*.Map', 'java.util.concurrent.Map'));
        const names = ['XListener', 'ArrayList', 'ListIterator', 'list', 'List'];
        assert.deepStrictEqual(
            names.sort((a, b) => rankTypeName(a, 'List') - rankTypeName(b, 'List')),
            ['List', 'list', 'ListIterator', 'ArrayList', 'XListener'],
        );
    });

    test('finds the first line where the debugger can stop', () => {
        const first = (...body: string[]) => firstLineWithCode(['void m() {', ...body, '}'], 0);
        for (const line of ['return x;', 'throw e;', 'foo.bar();', 'int x = 1;', 'try (var x = open()) {', 'outer: for (;;) {', 'x++;', 'builder', 'if (a) {', '}']) {
            assert.strictEqual(first(line), 1, line);
        }
        for (const line of ['', '  try {', 'do {', '{', 'int x;', 'final List<Map<A, B>> x, y;', 'int[] a;', 'outer:', 'synchronized (a.b()) {', '@Nonnull']) {
            assert.strictEqual(first(line, 'x++;'), 2, line);
        }
        assert.strictEqual(first('class A {', 'int m() {', 'return 1;', '}', '}', 'x++;'), 6);
        assert.strictEqual(first('final class A', '{', '}', 'record B(int x) {}', 'x++;'), 5);
        assert.strictEqual(first(), 1);
    });
});
