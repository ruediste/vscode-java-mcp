import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAllowedHost, isAllowedOrigin, verifyBearer } from '../../src/auth';
import { buildClaudeAddArgs, buildClaudeAddCommand, findClaude, registerWithClaude } from '../../src/claudeConfig';
import { parseJUnitXml, truncateStackTrace } from '../../src/tools/junitXml';
import { matchTestNames, parseToolOutput } from '../../src/tools/singleTests';
import { applyTags } from '../../src/tools/tagFilter';
import { extractOutcomes } from '../../src/tools/testResults';
import { summarizeVsCodeOutcomes, TestRunSummary } from '../../src/tools/testRunner';

const FIXTURES = path.resolve(__dirname, '../../../test/fixtures');

function emptySummary(): TestRunSummary {
    return { status: 'completed', resultSource: 'none', scope: 'all', durationMs: 0, total: 0, passed: 0, failed: 0, errored: 0, skipped: 0, notRun: 0, failures: [] };
}

suite('auth', () => {
    test('verifyBearer', () => {
        assert.ok(verifyBearer('Bearer abc', 'abc'));
        assert.ok(verifyBearer('bearer  abc ', 'abc'));
        assert.ok(!verifyBearer('Bearer abd', 'abc'));
        assert.ok(!verifyBearer('abc', 'abc'));
        assert.ok(!verifyBearer(undefined, 'abc'));
    });

    test('host and origin checks', () => {
        assert.ok(isAllowedHost('127.0.0.1:4000', 4000));
        assert.ok(isAllowedHost('localhost:4000', 4000));
        assert.ok(!isAllowedHost('localhost:4001', 4000));
        assert.ok(!isAllowedHost('example.com:4000', 4000));
        assert.ok(isAllowedOrigin(undefined));
        assert.ok(isAllowedOrigin('http://localhost:3000'));
        assert.ok(!isAllowedOrigin('https://example.com'));
    });
});

suite('JUnit XML', () => {
    test('parses a Surefire report', async () => {
        const xml = await fs.readFile(path.join(FIXTURES, 'reports', 'TEST-com.example.CalculatorTest.xml'), 'utf8');
        const cases = parseJUnitXml(xml);
        assert.deepStrictEqual(
            cases.map(c => [c.name, c.status]),
            [
                ['addsNumbers', 'passed'],
                ['dividesNumbers', 'failed'],
                ['ignored', 'skipped'],
            ],
        );
        assert.strictEqual(cases[1].message, 'org.opentest4j.AssertionFailedError: expected: <2> but was: <3>');
        assert.match(cases[1].stackTrace!, /CalculatorTest\.java:17/);
    });

    test('truncates long stack traces', () => {
        const trace = Array.from({ length: 40 }, (_, i) => `\tat Frame${i}`).join('\n');
        const out = truncateStackTrace(trace, 5)!;
        assert.strictEqual(out.split('\n').length, 6);
        assert.match(out, /truncated/);
    });
});

suite('VS Code test results', () => {
    const S = '\0';
    const result = {
        id: 'r1',
        items: [
            { item: { extId: 'java', label: 'Java Test' }, tasks: [{ state: 4 }] },
            { item: { extId: `java${S}demo`, label: 'demo' }, tasks: [{ state: 4 }] },
            { item: { extId: `java${S}demo${S}com.example.CalculatorTest`, label: 'CalculatorTest' }, tasks: [{ state: 4 }] },
            {
                item: { extId: `java${S}demo${S}com.example.CalculatorTest${S}addsNumbers()`, label: 'addsNumbers()', uri: { scheme: 'file', path: '/p/CalculatorTest.java' }, range: { startLineNumber: 8 } },
                tasks: [{ state: 3, duration: 5 }],
            },
            {
                item: { extId: `java${S}demo${S}com.example.CalculatorTest${S}dividesNumbers()`, label: 'dividesNumbers()', uri: { scheme: 'file', path: '/p/CalculatorTest.java' }, range: { startLineNumber: 14 } },
                tasks: [{ state: 4, duration: 7 }],
            },
        ],
    };

    test('extracts leaf outcomes', () => {
        const outcomes = extractOutcomes(result);
        assert.deepStrictEqual(
            outcomes.map(o => [o.labelPath.join('/'), o.status, o.line]),
            [
                ['demo/CalculatorTest/addsNumbers()', 'passed', 8],
                ['demo/CalculatorTest/dividesNumbers()', 'failed', 14],
            ],
        );
        assert.deepStrictEqual(extractOutcomes(undefined), []);
    });

    test('enriches failures with JUnit XML messages', async () => {
        const xml = await fs.readFile(path.join(FIXTURES, 'reports', 'TEST-com.example.CalculatorTest.xml'), 'utf8');
        const summary = emptySummary();
        summarizeVsCodeOutcomes(extractOutcomes(result), parseJUnitXml(xml), summary);
        assert.strictEqual(summary.passed, 1);
        assert.strictEqual(summary.failed, 1);
        assert.strictEqual(summary.failures[0].file, '/p/CalculatorTest.java');
        assert.strictEqual(summary.failures[0].line, 14);
        assert.match(summary.failures[0].message!, /expected: <2> but was: <3>/);
    });
});

suite('single tests', () => {
    const ids = ['demo@com.example.FooTest', 'demo@com.example.FooTest#adds()', 'demo@com.example.FooTest#addsMore(int)', 'demo@com.example.FooTest$Inner#adds()'];

    test('matches exact method names', () => {
        assert.deepStrictEqual(matchTestNames(ids, ['adds']).matched, ['com.example.FooTest#adds()', 'com.example.FooTest$Inner#adds()']);
        assert.deepStrictEqual(matchTestNames(ids, ['FooTest.addsMore(int)']).matched, ['com.example.FooTest#addsMore(int)']);
        assert.deepStrictEqual(matchTestNames(ids, ['add', 'adds']).unknown, ['add']);
    });

    test('parses the output of the VS Code tool', () => {
        const text =
            '<summary passed=1 failed=1 />\n<testFailure name="demo@com.example.FooTest#adds()" path="demo">\n<message>\n' +
            'org.opentest4j.AssertionFailedError:&nbsp;a&nbsp;&lt;b&gt;<br/>&nbsp;at&nbsp;com.example.FooTest.adds([FooTest.java:5](command:_java.test.openStackTrace?%5B%22at%20FooTest.adds(FooTest.java%3A5)%22%5D))<br/>&nbsp;at&nbsp;x.Y.z(Y.java:1)\n</message>\n</testFailure>\n';
        assert.deepStrictEqual(parseToolOutput(text, id => (id === 'demo@com.example.FooTest#adds()' ? '/p/FooTest.java' : undefined)), {
            passed: 1,
            failures: [
                {
                    test: 'com.example.FooTest#adds()',
                    status: 'failed',
                    file: '/p/FooTest.java',
                    line: 5,
                    message: 'org.opentest4j.AssertionFailedError: a <b>',
                    stackTrace: ' at com.example.FooTest.adds(FooTest.java:5)\n at x.Y.z(Y.java:1)',
                },
            ],
        });
        assert.strictEqual(parseToolOutput('No discovered VS Code tests', () => '/p/FooTest.java'), undefined);
    });
});

suite('tag filter', () => {
    const tags = ['fast', '!db'];

    test('adds the tags without changing which configuration is selected', () => {
        assert.deepStrictEqual(applyTags({}, undefined, tags), { config: { testKind: 'junit', filters: { tags } } });
        assert.deepStrictEqual(applyTags({ vmArgs: ['-Xmx1g'], filters: { tags: ['old'] } }, '', tags), {
            config: { vmArgs: ['-Xmx1g'], testKind: 'junit', filters: { tags } },
        });
        assert.deepStrictEqual(applyTags([{ name: 'a' }, { name: 'b', when: 'x' }], 'b', tags), {
            config: [
                { name: 'a', testKind: 'junit', filters: { tags } },
                { name: 'b', when: 'x', testKind: 'junit', filters: { tags } },
            ],
        });
    });

    test('replaces the built-in default configuration', () => {
        const result = applyTags([{ name: 'a', vmArgs: ['-Xmx1g'] }], 'default', tags);
        assert.deepStrictEqual(result, {
            config: [{ name: 'vscode-java-mcp', workingDirectory: '${workspaceFolder}', testKind: 'junit', filters: { tags } }],
            defaultConfig: 'vscode-java-mcp',
        });
    });
});

suite('Claude config', () => {
    test('registers via claude mcp remove + add in the project folder', async function () {
        if (process.platform === 'win32') {
            this.skip(); // the fake CLI is a shell script
        }
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'java-mcp-'));
        try {
            const log = path.join(dir, 'calls.log');
            const fake = path.join(dir, 'claude');
            await fs.writeFile(fake, `#!/bin/sh\necho "$(pwd)|$*" >> '${log}'\n[ "$2" = remove ] && exit 1\nexit 0\n`, { mode: 0o755 });
            assert.strictEqual(await findClaude(fake), fake);
            assert.strictEqual(await findClaude(path.join(dir, 'missing')), undefined);

            const project = await fs.realpath(dir);
            await registerWithClaude(fake, project, { url: 'http://127.0.0.1:1234/mcp', token: 'tok' });
            const calls = (await fs.readFile(log, 'utf8')).trim().split('\n');
            assert.deepStrictEqual(calls, [
                `${project}|mcp remove --scope local vscode-java`,
                `${project}|mcp add --scope local --transport http vscode-java http://127.0.0.1:1234/mcp --header Authorization: Bearer tok`,
            ]);

            await fs.writeFile(fake, '#!/bin/sh\necho boom >&2\nexit 3\n', { mode: 0o755 });
            await assert.rejects(registerWithClaude(fake, project, { url: 'http://x/mcp' }), /exit 3.*boom/);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    test('builds the claude mcp add command', () => {
        assert.strictEqual(
            buildClaudeAddCommand({ url: 'http://127.0.0.1:5/mcp', token: 't' }),
            'claude mcp add --scope local --transport http vscode-java http://127.0.0.1:5/mcp --header "Authorization: Bearer t"',
        );
        assert.deepStrictEqual(buildClaudeAddArgs({ url: 'http://127.0.0.1:5/mcp' }).slice(-2), ['vscode-java', 'http://127.0.0.1:5/mcp']);
    });
});
