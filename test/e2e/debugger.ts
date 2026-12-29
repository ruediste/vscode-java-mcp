import * as assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { callToolText } from './callTool';

const MAIN = `package dbg;

import java.util.*;

public class Shop {
    record Item(String name, int price) {}

    /** Sums up the prices. */
    static int total(List<Item> items) {
        int sum = 0;
        for (Item item : items) {
            sum += item.price();
        }
        return sum;
    }

    static int parse(String s) {
        return Integer.parseInt(s);
    }

    public static void main(String[] args) throws Exception {
        List<Item> items = List.of(new Item("a", 1), new Item("b", 2), new Item("c", 3));
        System.out.println("total " + total(items));
        while (args.length > 0) {
            Thread.sleep(20);
        }
        parse("x1");
    }
}
`;

const TEST = `package dbg;

import static org.junit.jupiter.api.Assertions.*;
import java.util.*;
import org.junit.jupiter.api.*;

class ShopTest {
    @Test
    void failing() {
        List<Shop.Item> items = new ArrayList<>(List.of(new Shop.Item("a", 1)));
        assertEquals(2, Shop.total(items));
    }

    @Test
    void broken() {
        try {
            Shop.parse("1");
        } finally {
            Shop.parse("x");
        }
    }

    @Nested
    class Inner {
        @Test
        void nested() {
            assertEquals(1, Shop.parse("1"));
        }
    }
}
`;

const lineOf = (text: string, part: string) => text.split('\n').findIndex(l => l.includes(part)) + 1;

/** Checks the debugger with temporary classes in the package 'dbg'. */
export async function checkDebugger(project: string, parts = ['basics', 'changes']): Promise<void> {
    const mainFile = path.join(project, 'src/main/java/dbg/Shop.java');
    const testFile = path.join(project, 'src/test/java/dbg/ShopTest.java');
    const launchFile = path.join(project, '.vscode/launch.json');
    const launchBefore = await fs.readFile(launchFile, 'utf8').catch(() => undefined);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const started = Date.now();
        const { text, isError } = await callToolText(name, args);
        console.log(`${name} (${Date.now() - started} ms):`, JSON.stringify(args), text);
        assert.ok(!isError, text);
        return JSON.parse(text);
    };
    const fails = async (name: string, args: Record<string, unknown>, message: RegExp) => {
        const { text, isError } = await callToolText(name, args);
        console.log(`${name}:`, JSON.stringify(args), text);
        assert.ok(isError, text);
        assert.match(text, message);
    };
    const noTraces = async () => {
        assert.deepStrictEqual(vscode.debug.breakpoints.length, 0);
        const { status, breakpoints } = await call('get_java_debug_state');
        assert.strictEqual(status, 'noSession');
        assert.deepStrictEqual(breakpoints, []);
    };
    const settings = () => JSON.stringify(vscode.workspace.getConfiguration('java.debug').get('settings'));
    const settingsBefore = settings();
    const SUM = lineOf(MAIN, 'sum += ');

    let state: any;
    const basics = async () => {
        // Why does a test fail? One call, right after the files were created.
        state = await call('start_java_debugging', { filePath: testFile, testName: 'failing', endSession: true });
        assert.strictEqual(state.reason, 'exception');
        assert.match(state.exception, /expected: <2> but was: <1>/);
        assert.ok(state.location.endsWith(`${testFile}:${lineOf(TEST, 'assertEquals(2')}`), state.location);
        assert.match(JSON.stringify(state.variables.items), /name=.*a.*price=1/);
        await noTraces();

        // An exception in the called code, a finally block, and stepping to the caller.
        state = await call('start_java_debugging', { filePath: testFile, testName: 'broken', evaluate: ['s.length()', 'nope'] });
        assert.strictEqual(state.evaluated['s.length()'], '1');
        assert.match(state.evaluated.nope, /^Error: /);
        assert.match(state.location, /Shop\.java:/);
        state = await call('get_java_debug_state', { frame: Number(/^#(\d+) .*ShopTest/.exec(state.stack.find((f: string) => f.includes('ShopTest')))![1]), threads: true });
        assert.match(state.location, /ShopTest\.java/);
        assert.ok(state.threads.some((t: any) => t.stopped));
        state = await call('continue_java_debugging', { action: 'continue' });
        assert.strictEqual(state.status, 'ended');
        await noTraces();

        // Tests in nested classes.
        state = await call('start_java_debugging', { filePath: testFile, testName: 'nested', breakpoints: [{ symbol: 'Shop#parse' }] });
        assert.strictEqual(state.variables.s, '"1"');
        assert.deepStrictEqual((await call('stop_java_debugging')).ended.length, 1);
        await noTraces();
        await fails('start_java_debugging', { filePath: testFile, testName: 'nope' }, /no test nope.*failing/);

        // A launch configuration, with a condition; then all iterations in one call.
        await fails('start_java_debugging', { launchConfig: 'nope' }, /My shop/);
        assert.ok((await call('get_java_debug_state')).launchConfigurations.some((c: any) => c.name === 'My shop'));
        state = await call('start_java_debugging', {
            launchConfig: 'My shop',
            breakpoints: [{ filePath: mainFile, line: SUM, condition: 'item.price() > 1' }, { symbol: 'dbg.Shop#parse(String)' }, { filePath: mainFile, line: lineOf(MAIN, 'return sum'), logMessage: 'sum is {sum}' }],
            evaluate: ['item.name()'],
        });
        assert.strictEqual(state.evaluated['item.name()'], '"b"');
        assert.strictEqual(state.variables.sum, '1');
        state = await call('continue_java_debugging', { action: 'stepOver', count: 2, evaluate: ['sum'] });
        assert.deepStrictEqual(state.trace.map((t: any) => t.evaluated.sum), ['3', '3']);
        state = await call('continue_java_debugging', { action: 'continue', evaluate: ['s'] });
        assert.strictEqual(state.evaluated.s, '"x1"');
        assert.match(state.output, /sum is 6[\s\S]*total 6/);
        state = await call('continue_java_debugging', { action: 'stepOut' });
        assert.strictEqual(state.status, 'ended');
        assert.match(state.output, /NumberFormatException/);
        await noTraces();

        state = await call('start_java_debugging', { launchConfig: 'Both', breakpoints: [{ symbol: 'Shop#total' }], endSession: true });
        assert.match(state.location, /Shop\.total/);

        // A main class: stepping into skips the JDK, run to a line, uncaught exceptions.
        state = await call('start_java_debugging', { mainClass: 'dbg.Shop', breakpoints: [{ filePath: mainFile, line: lineOf(MAIN, 'println') }] });
        state = await call('continue_java_debugging', { action: 'stepInto' });
        assert.match(state.location, /Shop\.total/);
        state = await call('continue_java_debugging', { action: 'runTo', filePath: mainFile, line: lineOf(MAIN, 'return sum') });
        assert.strictEqual(state.variables.sum, '6');
        await call('set_java_breakpoints', { stopOnExceptions: ['java.lang.NumberFormatException'] });
        state = await call('continue_java_debugging', { action: 'continue' });
        assert.match(state.exception, /NumberFormatException.*x1/);
        // Starting again ends the previous session.
        state = await call('start_java_debugging', { mainClass: 'Shop' });
        assert.strictEqual(state.reason, 'exception');
        assert.match(state.location, /Shop\.parse/);
        state = await call('start_java_debugging', { mainClass: 'Shop', breakpoints: [{ symbol: 'java.lang.Integer#parseInt' }, { filePath: mainFile, line: 7 }], evaluate: ['s'] });
        assert.ok(state.stack.some((f: string) => f.includes('Integer.parseInt')));

        // A running program: pause it, add a breakpoint, let it run.
        state = await call('start_java_debugging', { mainClass: 'Shop', args: ['wait'], timeoutSeconds: 8 });
        assert.strictEqual(state.status, 'running');
        await fails('continue_java_debugging', { action: 'stepOver' }, /running/);
        state = await call('continue_java_debugging', { action: 'pause' });
        assert.match(state.location, /Shop\.main/);
        await call('set_java_breakpoints', { add: [{ filePath: mainFile, line: lineOf(MAIN, 'Thread.sleep') }] });
        state = await call('continue_java_debugging', { action: 'continue' });
        assert.strictEqual(state.reason, 'breakpoint');
        assert.strictEqual((await call('set_java_breakpoints', { remove: [{ filePath: mainFile }] })).breakpoints.length, 0);
        state = await call('continue_java_debugging', { action: 'continue', timeoutSeconds: 2 });
        assert.strictEqual(state.status, 'running');
        await call('stop_java_debugging');
        await noTraces();

        // Attach to a program and leave it running.
        const program = spawn('java', ['-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0', '-cp', path.join(project, 'target/classes'), 'dbg.Shop', 'wait']);
        try {
            const port = await new Promise<number>((resolve, reject) => {
                program.on('error', reject);
                program.stdout.on('data', d => {
                    const m = /address: (\d+)/.exec(String(d));
                    if (m) {
                        resolve(Number(m[1]));
                    }
                });
            });
            state = await call('start_java_debugging', { attach: { port }, breakpoints: [{ filePath: mainFile, line: lineOf(MAIN, 'Thread.sleep') }] });
            assert.strictEqual(state.reason, 'breakpoint');
            await call('stop_java_debugging');
            await new Promise(r => setTimeout(r, 300));
            assert.strictEqual(program.exitCode, null);
        } finally {
            program.kill();
        }

        // Errors elsewhere don't open a dialog.
        const broken = path.join(project, 'src/main/java/dbg/Broken.java');
        await fs.writeFile(broken, 'package dbg;\n\nclass Broken {\n    int x = "";\n}\n');
        try {
            state = await call('start_java_debugging', { mainClass: 'Shop', breakpoints: [{ symbol: 'Shop#total' }], endSession: true, timeoutSeconds: 30 });
            assert.strictEqual(state.status, 'stopped');
            state = await call('start_java_debugging', { filePath: testFile, testName: 'failing', endSession: true, timeoutSeconds: 30 });
            assert.strictEqual(state.status, 'stopped');
            const run = await call('run_java_tests', { filePath: testFile, testNames: ['nested'], timeoutSeconds: 30 });
            assert.strictEqual(run.passed, 1);
            assert.match(run.note, /compile errors.*Broken\.java/);
        } finally {
            await fs.rm(broken);
        }
    };
    const changes = async () => {
        // Fix a method while it is executed, and run it again.
        const edit = (text: string) => fs.writeFile(mainFile, text);
        state = await call('start_java_debugging', { mainClass: 'Shop', args: ['wait'], breakpoints: [{ filePath: mainFile, line: lineOf(MAIN, 'return sum') }] });
        await edit(MAIN.replace('int sum = 0', 'int sum = 100'));
        state = await call('continue_java_debugging', { action: 'continue', changedFiles: [mainFile] });
        assert.ok(state.replacedClasses.includes('dbg.Shop'));
        assert.strictEqual(state.variables.sum, '106');
        state = await call('continue_java_debugging', { action: 'restartFrame' });
        assert.strictEqual(state.reason, 'frameRestarted');
        assert.strictEqual(state.variables.sum, undefined);
        state = await call('continue_java_debugging', { action: 'continue' });
        assert.strictEqual(state.variables.sum, '106');
        // Errors and unsupported changes.
        await edit(MAIN.replace('int sum = 0', 'int sum = ""'));
        await fails('continue_java_debugging', { action: 'continue', changedFiles: [mainFile] }, /compile errors in .*Shop\.java/);
        await edit(MAIN.replace('int sum = 0', 'int sum = 200'));
        state = await call('continue_java_debugging', { action: 'none', changedFiles: [mainFile] });
        assert.strictEqual(state.reason, 'changesApplied');
        assert.match(state.location, /Shop\.total/);
        await call('set_java_breakpoints', { removeAll: true });
        state = await call('continue_java_debugging', { action: 'continue', timeoutSeconds: 1 });
        assert.match(state.output, /total 206/);
        // While running.
        await edit(MAIN.replace('int sum = 0', 'int sum = 200').replace('parseInt(s)', 'parseInt(s) + 1'));
        state = await call('continue_java_debugging', { action: 'none', changedFiles: [mainFile] });
        assert.strictEqual(state.status, 'running');
        assert.ok(state.replacedClasses.includes('dbg.Shop'));
        await edit(MAIN.replace('static int parse', 'static void added() {}\n\n    static int parse'));
        await fails('continue_java_debugging', { action: 'none', changedFiles: [mainFile] }, /old code.*Start the program again/);
        await edit(MAIN);
        // A failing test: fix the called code and run the test method again.
        state = await call('start_java_debugging', { filePath: testFile, testName: 'failing' });
        await edit(MAIN.replace('int sum = 0', 'int sum = 1'));
        state = await call('continue_java_debugging', { action: 'restartFrame', changedFiles: [mainFile] });
        assert.match(state.location, /ShopTest\.failing/);
        state = await call('continue_java_debugging', { action: 'continue' });
        assert.strictEqual(state.status, 'ended');
        await edit(MAIN);
        await noTraces();
    };

    try {
        for (const [file, text] of [
            [mainFile, MAIN],
            [testFile, TEST],
            [launchFile, JSON.stringify({ version: '0.2.0', configurations: [{ type: 'java', request: 'launch', name: 'My shop', mainClass: 'dbg.Shop' }], compounds: [{ name: 'Both', configurations: ['My shop'] }] })],
        ]) {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, text);
        }

        if (parts.includes('basics')) {
            await basics();
        }
        if (parts.includes('changes')) {
            await changes();
        }
        await noTraces();
        assert.strictEqual(settings(), settingsBefore);
        // Tests run normally after debugging.
        const run = await call('run_java_tests', { filePath: testFile, testNames: ['failing', 'nested'], timeoutSeconds: 20 });
        assert.deepStrictEqual([run.passed, run.failed], [1, 1]);
        console.log('debugger OK');
    } finally {
        await vscode.debug.stopDebugging();
        await fs.rm(path.dirname(mainFile), { recursive: true, force: true });
        await fs.rm(path.dirname(testFile), { recursive: true, force: true });
        await (launchBefore === undefined ? fs.rm(launchFile, { force: true }) : fs.writeFile(launchFile, launchBefore));
    }
}

/** Entry point to run only these checks, or a part of them. */
export async function run(): Promise<void> {
    await checkDebugger(process.env.JAVA_MCP_E2E_PROJECT!, process.env.JAVA_MCP_E2E_PARTS?.split(','));
}
