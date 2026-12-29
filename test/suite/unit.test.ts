import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAllowedHost, isAllowedOrigin, verifyBearer } from '../../src/auth';
import { buildClaudeAddCommand, mcpJsonNeedsGitignore, upsertMcpJson } from '../../src/claudeConfig';
import { parseJUnitXml, truncateStackTrace } from '../../src/tools/junitXml';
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

suite('Claude config', () => {
    test('upserts .mcp.json and keeps other servers', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'java-mcp-'));
        try {
            const file = path.join(dir, '.mcp.json');
            await fs.writeFile(file, JSON.stringify({ mcpServers: { other: { type: 'stdio', command: 'x' } } }));
            assert.strictEqual(await upsertMcpJson(dir, { url: 'http://127.0.0.1:1/mcp' }, true), undefined);

            const r = await upsertMcpJson(dir, { url: 'http://127.0.0.1:1234/mcp', token: 'tok' });
            assert.deepStrictEqual(r, { file, created: false, changed: true });
            const doc = JSON.parse(await fs.readFile(file, 'utf8'));
            assert.deepStrictEqual(doc.mcpServers.other, { type: 'stdio', command: 'x' });
            assert.deepStrictEqual(doc.mcpServers['vscode-java'], {
                type: 'http',
                url: 'http://127.0.0.1:1234/mcp',
                headers: { Authorization: 'Bearer tok' },
            });

            const again = await upsertMcpJson(dir, { url: 'http://127.0.0.1:1234/mcp', token: 'tok' }, true);
            assert.strictEqual(again?.changed, false);

            assert.strictEqual(await mcpJsonNeedsGitignore(dir), false); // not a git repo
            await fs.mkdir(path.join(dir, '.git'));
            assert.strictEqual(await mcpJsonNeedsGitignore(dir), true);
            await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules\n.mcp.json\n');
            assert.strictEqual(await mcpJsonNeedsGitignore(dir), false);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    test('builds the claude mcp add command', () => {
        assert.strictEqual(
            buildClaudeAddCommand({ url: 'http://127.0.0.1:5/mcp', token: 't' }),
            'claude mcp add --transport http vscode-java http://127.0.0.1:5/mcp --header "Authorization: Bearer t"',
        );
    });
});
