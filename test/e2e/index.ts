import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getApi, mcpRequest } from '../suite/helpers';

async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
    const info = (await getApi()).getServerInfo();
    const { status, body } = await mcpRequest(info.url!, info.token, 'tools/call', { name, arguments: args });
    assert.strictEqual(status, 200, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Entry point called by @vscode/test-electron inside the extension host. */
export async function run(): Promise<void> {
    const project = process.env.JAVA_MCP_E2E_PROJECT!;

    // 1. Tests: retry until the Java language server has imported the project and discovered tests.
    let summary: any;
    const deadline = Date.now() + 5 * 60_000;
    do {
        summary = await callTool('run_java_tests', { scope: 'all', timeoutSeconds: 120 });
        console.log('run_java_tests:', JSON.stringify(summary));
        if (summary.total > 0) {
            break;
        }
        await sleep(5000);
    } while (Date.now() < deadline);
    assert.strictEqual(summary.resultSource, 'vscode');
    assert.strictEqual(summary.passed, 1);
    assert.strictEqual(summary.failed, 1);
    assert.ok(summary.failures[0].file?.endsWith('.java'));
    assert.ok(summary.failures[0].line > 0);

    // 2. Tag filter: only the passing test is tagged 'fast'. The settings must be unchanged afterwards.
    const settings = path.join(project, '.vscode', 'settings.json');
    const readSettings = () => fs.readFile(settings, 'utf8').catch(() => undefined);
    const settingsBefore = await readSettings();
    for (const tags of [['fast'], ['!slow']]) {
        const filtered = await callTool('run_java_tests', { scope: 'all', tags, timeoutSeconds: 120 });
        console.log(`run_java_tests ${tags}:`, JSON.stringify(filtered));
        assert.strictEqual(filtered.passed, 1);
        assert.strictEqual(filtered.failed, 0);
        assert.strictEqual(await readSettings(), settingsBefore);
    }
    const unmatched = await callTool('run_java_tests', { scope: 'all', tags: ['no-such-tag'], timeoutSeconds: 120 });
    console.log('run_java_tests no-such-tag:', JSON.stringify(unmatched));
    assert.strictEqual(unmatched.passed + unmatched.failed, 0);
    assert.strictEqual(await readSettings(), settingsBefore);

    // Single test methods.
    const demoTest = summary.failures[0].file as string;
    const failing = summary.failures[0].test.split(' › ').pop();
    const one = await callTool('run_java_tests', { filePath: demoTest, testNames: [failing] });
    console.log('run_java_tests single:', JSON.stringify(one));
    assert.deepStrictEqual([one.total, one.passed, one.failed], [1, 0, 1]);
    assert.ok(one.failures[0].message);
    assert.doesNotMatch(one.failures[0].stackTrace, /%22|command:/);
    const unknown = await callTool('run_java_tests', { filePath: demoTest, testNames: ['doesNotExist'] });
    assert.match(unknown.note, /No such test method.*doesNotExist/);

    // 3. New test classes, created on disk just before the call, are found.
    const testDir = path.join(project, 'src', 'test', 'java', 'com', 'example');
    const created = ['New1Test', 'New2Test', 'sub/New3Test'].map(n => path.join(testDir, `${n}.java`));
    const newTest = (file: string, methods: string[]) =>
        `package com.example${file.includes('sub') ? '.sub' : ''};\nclass ${path.basename(file, '.java')} {\n${methods.map(m => `    @org.junit.jupiter.api.Test void ${m}() {}\n`).join('')}}\n`;
    try {
        await fs.mkdir(path.join(testDir, 'sub'), { recursive: true });
        await fs.writeFile(created[0], newTest(created[0], ['a']));
        const single = await callTool('run_java_tests', { filePath: created[0] });
        console.log('run_java_tests new file:', JSON.stringify(single));
        assert.strictEqual(single.passed, 1);

        await fs.writeFile(created[0], newTest(created[0], ['a', 'b']));
        await fs.writeFile(created[1], newTest(created[1], ['a']));
        await fs.writeFile(created[2], newTest(created[2], ['a']));
        const all = await callTool('run_java_tests', { scope: 'all' });
        console.log('run_java_tests all with new files:', JSON.stringify(all));
        assert.strictEqual(all.passed, 5);
        assert.strictEqual(all.failed, 1);
    } finally {
        await Promise.all(created.map(f => fs.rm(f, { force: true })));
        await fs.rmdir(path.join(testDir, 'sub')).catch(() => undefined);
    }

    // 4. Cancellation: a hanging test must be stopped on timeout and when the client cancels the call.
    const hangTest = path.join(project, 'src', 'test', 'java', 'com', 'example', 'HangTest.java');
    const heartbeat = path.join(project, 'target', 'heartbeat');
    const beat = () => fs.readFile(heartbeat, 'utf8').catch(() => '');
    const assertStopped = async () => {
        const last = await beat();
        await sleep(1500);
        assert.strictEqual(await beat(), last, 'the test JVM is still running');
    };
    await fs.mkdir(path.dirname(heartbeat), { recursive: true });
    await fs.writeFile(
        hangTest,
        `package com.example;
import java.nio.file.*;
import org.junit.jupiter.api.*;
@Tag("hang")
class HangTest {
    @Test void hangs() throws Exception {
        for (int i = 0; i < 600; i++) {
            Files.writeString(Path.of(${JSON.stringify(heartbeat)}), "" + System.nanoTime());
            Thread.sleep(100);
        }
    }
}
`,
    );
    try {
        const args = { filePath: hangTest, tags: ['hang'], timeoutSeconds: 10 };
        const timedOut = await callTool('run_java_tests', args);
        console.log('run_java_tests timeout:', JSON.stringify(timedOut));
        assert.strictEqual(timedOut.status, 'timeout');
        await assertStopped();
        assert.strictEqual(await readSettings(), settingsBefore);

        await fs.rm(heartbeat);
        const info = (await getApi()).getServerInfo();
        const call = { name: 'run_java_tests', arguments: { filePath: hangTest, testNames: ['hangs'], timeoutSeconds: 60 } };
        const aborter = new AbortController();
        const pending = mcpRequest(info.url!, info.token, 'tools/call', call, { id: 4711, signal: aborter.signal }).catch(() => undefined);
        for (let i = 0; i < 100 && !(await beat()); i++) {
            await sleep(200);
        }
        assert.ok(await beat(), 'the hanging test did not start');
        await mcpRequest(info.url!, info.token, 'notifications/cancelled', { requestId: 4711 }, { notification: true });
        await sleep(3000);
        await assertStopped();
        assert.strictEqual(await readSettings(), settingsBefore);
        aborter.abort();
        await pending;
        console.log('cancellation OK');
    } finally {
        await fs.rm(hangTest, { force: true });
        await fs.rm(heartbeat, { force: true });
    }

    // 5. Formatting, including a second edit on disk right after the first one.
    const ugly = path.join(project, 'src', 'main', 'java', 'com', 'example', 'Ugly.java');
    await fs.mkdir(path.dirname(ugly), { recursive: true });
    try {
        for (const field of ['first', 'second']) {
            await fs.writeFile(ugly, `package com.example;\npublic class Ugly{\nint   ${field}=1 ;\n    void a( ){ ${field}++;}\n}\n`);
            const formatted = await callTool('format_java_files', { filePaths: [ugly] });
            const text = await fs.readFile(ugly, 'utf8');
            console.log('format_java_files:', JSON.stringify(formatted), JSON.stringify(text));
            assert.strictEqual(formatted.files[0].status, 'formatted');
            assert.match(text, new RegExp(`int ${field} = 1;`));
        }
        const again = await callTool('format_java_files', { filePaths: [ugly] });
        assert.strictEqual(again.files[0].status, 'unchanged', JSON.stringify(again));
    } finally {
        await fs.rm(ugly, { force: true });
    }

    // 6. Diagnostics: introduce a compile error and read it back.
    const broken = path.join(project, 'src', 'main', 'java', 'com', 'example', 'Broken.java');
    await fs.writeFile(broken, 'package com.example;\n\npublic class Broken {\n    int x = "not an int";\n}\n');
    try {
        let report: any;
        for (let i = 0; i < 30; i++) {
            report = await callTool('get_java_diagnostics', { filePath: broken, severity: 'error', settleMs: 1000 });
            console.log('get_java_diagnostics:', JSON.stringify(report));
            if (report.totalErrors > 0) {
                break;
            }
            await sleep(2000);
        }
        assert.ok(report.totalErrors >= 1);
        assert.strictEqual(report.diagnostics[0].line, 4);
    } finally {
        await fs.rm(broken, { force: true });
    }
    console.log('E2E PASSED');
}
