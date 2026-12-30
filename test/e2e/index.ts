import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getApi, mcpRequest } from '../suite/helpers';
import { callTool } from './callTool';
import { checkDeleteAndSearch } from './cleanup';
import { checkDebugger } from './debugger';
import { checkFormatting } from './formatting';
import { checkProjects } from './projects';
import { checkRefactoring } from './refactoring';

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

        // Several files in one run and one JVM, with details of a failure in each of them.
        const pid = path.join(project, 'target', 'pids');
        const body = `java.nio.file.Files.writeString(java.nio.file.Path.of(${JSON.stringify(pid)}), ProcessHandle.current().pid() + "\\n", java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);`;
        for (const file of [created[1], created[2]]) {
            await fs.writeFile(
                file,
                `package com.example${file.includes('sub') ? '.sub' : ''};
import org.junit.jupiter.api.*;
class ${path.basename(file, '.java')} {
    @Test @Tag("few") void a() throws Exception { ${body} }
    @Test void fails() { Assertions.fail("from ${path.basename(file)}"); }
    @Test @Disabled void off() {}
}
`,
            );
        }
        await fs.mkdir(path.dirname(pid), { recursive: true });
        await fs.rm(pid, { force: true });
        const filePaths = [created[1], path.relative(project, created[2]), created[1]];
        const several = await callTool('run_java_tests', { filePaths });
        console.log('run_java_tests filePaths:', JSON.stringify(several));
        assert.deepStrictEqual([several.total, several.passed, several.failed, several.notRun], [6, 2, 2, 2]);
        assert.deepStrictEqual(several.failures.map((f: any) => [f.file, f.line]).sort(), [[created[1], 5], [created[2], 5]]);
        for (const f of several.failures) {
            assert.match(f.message, new RegExp(`from ${path.basename(f.file)}`));
        }
        const pids = (await fs.readFile(pid, 'utf8')).trim().split('\n');
        assert.deepStrictEqual([pids.length, new Set(pids).size], [2, 1], 'the files did not share a JVM');

        const named = await callTool('run_java_tests', { filePaths, testNames: ['a'] });
        assert.deepStrictEqual([named.total, named.passed], [2, 2], JSON.stringify(named));
        const tagged = await callTool('run_java_tests', { filePaths, tags: ['few'] });
        assert.deepStrictEqual([tagged.passed, tagged.failed, tagged.notRun], [2, 0, 4], JSON.stringify(tagged));
        assert.strictEqual(await readSettings(), settingsBefore);

        // Test methods added just before the call, in several files at once. Test Runner for Java misses some of them.
        for (const name of ['added1', 'added2', 'added3']) {
            for (const file of [created[1], created[2]]) {
                await fs.writeFile(file, newTest(file, ['a', name]));
            }
            const { mtimeMs } = await fs.stat(created[1]);
            const added = await callTool('run_java_tests', { filePaths, testNames: [name] });
            console.log('run_java_tests added methods:', JSON.stringify(added));
            assert.deepStrictEqual([added.total, added.passed], [2, 2]);
            assert.ok(Math.abs((await fs.stat(created[1])).mtimeMs - mtimeMs) < 1);
        }

        await fs.writeFile(created[0], 'package com.example;\nclass New1Test {}\n');
        const none = await callTool('run_java_tests', { filePaths: [created[0], created[1]] });
        assert.match(none.note, /found no tests in \S*New1Test\.java\. /, JSON.stringify(none));
        await fs.rm(pid, { force: true });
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
        const severalTimedOut = await callTool('run_java_tests', { filePaths: [demoTest, hangTest], timeoutSeconds: 10 });
        console.log('run_java_tests filePaths timeout:', JSON.stringify(severalTimedOut));
        assert.strictEqual(severalTimedOut.status, 'timeout');
        assert.ok(await beat(), 'the hanging test did not start');
        await assertStopped();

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
    // The first answer after each change on disk must be right.
    const mainDir = path.join(project, 'src', 'main', 'java', 'com', 'example');
    const broken = path.join(mainDir, 'Broken.java');
    const user = path.join(mainDir, 'User.java');
    const diagnose = async (args: Record<string, unknown>) => {
        const report = await callTool('get_java_diagnostics', { severity: 'error', ...args });
        console.log('get_java_diagnostics:', JSON.stringify(report));
        assert.strictEqual(report.note, undefined);
        return report.diagnostics.map((d: any) => `${path.basename(d.file)}:${d.line}`);
    };
    try {
        for (const how of ['changedFiles', 'filePath', 'nothing']) {
            const args = how === 'changedFiles' ? { changedFiles: [broken] } : how === 'filePath' ? { filePath: broken } : {};
            await fs.writeFile(broken, 'package com.example;\n\npublic class Broken {\n    int x = "not an int";\n}\n');
            assert.deepStrictEqual(await diagnose(args), ['Broken.java:4'], how);
            await fs.writeFile(broken, 'package com.example;\n\npublic class Broken {\n    static int x() { return 1; }\n}\n');
            assert.deepStrictEqual(await diagnose(args), [], how);
        }
        // An error caused in another file, and by deleting a file.
        await fs.writeFile(user, 'package com.example;\nclass User {\n    int y = Broken.x();\n}\n');
        assert.deepStrictEqual(await diagnose({ changedFiles: [user] }), []);
        await fs.rm(broken);
        assert.deepStrictEqual(await diagnose({ changedFiles: [broken] }), ['User.java:3']);
        await fs.rm(user);

        // Nested new folders, which the file watcher of VS Code misses on Linux.
        const nested = path.join(mainDir, 'n1', 'n2', 'n3', 'Nested.java');
        const nestedTest = path.join(testDir, 'n1', 'n2', 'NestedTest.java');
        for (const how of ['changedFiles', 'nothing']) {
            const args = how === 'changedFiles' ? { changedFiles: [nested] } : {};
            await fs.mkdir(path.dirname(nested), { recursive: true });
            await fs.writeFile(nested, 'package com.example.n1.n2.n3;\nclass Nested {\n    int x = "a";\n}\n');
            assert.deepStrictEqual(await diagnose(args), ['Nested.java:3'], how);
            await fs.writeFile(nested, 'package com.example.n1.n2.n3;\nclass Nested {\n    int x = 1;\n}\n');
            assert.deepStrictEqual(await diagnose(args), [], how);
            await fs.rm(path.join(mainDir, 'n1'), { recursive: true });
            assert.deepStrictEqual(await diagnose(args), [], how);
        }
        await fs.mkdir(path.dirname(nestedTest), { recursive: true });
        await fs.writeFile(nestedTest, 'package com.example.n1.n2;\nclass NestedTest {\n    @org.junit.jupiter.api.Test void a() {}\n}\n');
        const withNested = await callTool('run_java_tests', { scope: 'all' });
        console.log('run_java_tests nested:', JSON.stringify(withNested));
        assert.strictEqual(withNested.passed, 2);
    } finally {
        await fs.rm(path.join(mainDir, 'n1'), { recursive: true, force: true });
        await fs.rm(path.join(testDir, 'n1'), { recursive: true, force: true });
        await fs.rm(broken, { force: true });
        await fs.rm(user, { force: true });
    }

    // 7. Formatting with save actions, refactoring, code actions and navigation.
    await checkProjects(project);
    await checkFormatting(project);
    await checkRefactoring(project);
    await checkDeleteAndSearch(project);
    await checkDebugger(project);
    console.log('E2E PASSED');
}
