import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { callToolText } from './callTool';

const SERVICE = `package del;

public class Service implements Runnable {
    /** Used. */
    static int used = 1;

    private int unusedField;

    /** Not used. */
    int unused(String text) {
        return helper(text);
    }

    private int helper(String text) {
        return text.length() + used;
    }

    public void run() {}

    protected void hook() {}

    @Deprecated
    void old() {}

    static class Nested {}
}
`;

/** Checks delete_java_symbol and search_java_types with temporary classes in the package 'del'. */
export async function checkDeleteAndSearch(project: string): Promise<void> {
    const root = path.join(project, 'src/main/java/del');
    const file = (name: string) => path.join(root, name);
    const read = () => fs.readFile(file('Service.java'), 'utf8');
    const call = async (name: string, args: Record<string, unknown>) => {
        const started = Date.now();
        const { text, isError } = await callToolText(name, args);
        console.log(`${name} (${Date.now() - started} ms):`, JSON.stringify(args), text);
        assert.ok(!isError, text);
        return JSON.parse(text);
    };
    const fails = async (args: Record<string, unknown>, message: RegExp) => {
        const before = await read();
        const { text, isError } = await callToolText('delete_java_symbol', args);
        console.log('delete_java_symbol:', JSON.stringify(args), text);
        assert.ok(isError, text);
        assert.match(text, message);
        assert.strictEqual(await read(), before);
    };
    try {
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(file('Service.java'), SERVICE);
        await fs.writeFile(file('Sub.java'), 'package del;\n\nclass Sub extends Service {\n    protected void hook() {}\n}\n');
        await fs.writeFile(file('Configured.java'), 'package del;\n\nclass Configured {}\n');
        await fs.writeFile(file('Alone.java'), 'package del;\n\nclass Alone {\n    Alone self;\n}\n');
        await fs.writeFile(file('Shape.java'), 'package del;\n\nrecord Shape(int width, int height) {}\n\nenum Color { RED, GREEN }\n');
        await fs.writeFile(file('beans.xml'), '<bean class="del.Configured"/>\n');

        // Search
        const search = async (query: string, more = {}) => (await call('search_java_types', { query, ...more })).types.map((t: any) => t.name);
        assert.strictEqual((await search('ervic'))[0], 'del.Service');
        assert.deepStrictEqual((await search('del.*', { scope: 'workspace' })).sort(), ['del.Alone', 'del.Color', 'del.Configured', 'del.Service', 'del.Shape', 'del.Sub']);
        assert.ok((await search('del.Service.*')).includes('del.Service.Nested'));
        assert.strictEqual((await search('ConcHashM'))[0], 'java.util.concurrent.ConcurrentHashMap');
        assert.ok((await search('java.util.concurrent.*Map')).includes('java.util.concurrent.ConcurrentSkipListMap'));
        assert.deepStrictEqual(await search('ArrayList', { scope: 'workspace' }), []);

        // Refusals
        await fails({ symbols: ['del.Service#used'] }, /used in 1 place[\s\S]*text\.length\(\) \+ used/);
        await fails({ symbols: ['del.Service'] }, /used in 1 place[\s\S]*Sub/);
        await fails({ symbols: ['Service#helper'] }, /used in 1 place/);
        await fails({ symbols: ['Service#hook'] }, /Sub\.java/);
        await fails({ symbols: ['Service#run'] }, /Runnable/);
        await fails({ symbols: ['Sub#hook'] }, /Service/);
        await fails({ symbols: ['del.Configured'] }, /beans\.xml/);
        await fails({ symbols: ['Color#RED'] }, /enum constant/);
        await fails({ symbols: ['Shape#width'] }, /./);
        await fails({ symbols: ['java.util.ArrayList'] }, /library/);

        // Several members, one only used by the other
        const result = await call('delete_java_symbol', { symbols: ['Service#unused', 'Service#helper(String)', 'Service#unusedField', 'Service#old', 'Service.Nested'] });
        assert.deepStrictEqual(result.newErrors, []);
        assert.strictEqual(
            await read(),
            'package del;\n\npublic class Service implements Runnable {\n    /** Used. */\n    static int used = 1;\n\n    public void run() {}\n\n    protected void hook() {}\n}\n',
        );
        const files = await call('delete_java_symbol', { symbols: ['del.Alone', 'del.Sub', 'del.Service'] });
        assert.deepStrictEqual(files.changedFiles.map((f: any) => f.status), ['deleted', 'deleted', 'deleted']);
        assert.deepStrictEqual((await fs.readdir(root)).sort(), ['Configured.java', 'Shape.java', 'beans.xml']);
        await call('delete_java_symbol', { symbols: ['Color'] });
        assert.strictEqual(await fs.readFile(file('Shape.java'), 'utf8'), 'package del;\n\nrecord Shape(int width, int height) {}\n');
        assert.deepStrictEqual((await call('get_java_diagnostics', { severity: 'error' })).diagnostics, []);
        console.log('delete and search OK');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

/** Entry point to run only these checks. */
export async function run(): Promise<void> {
    await checkDeleteAndSearch(process.env.JAVA_MCP_E2E_PROJECT!);
}
