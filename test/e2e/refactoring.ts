import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { callToolText } from './callTool';

/** Checks the refactoring, code action and navigation tools with temporary classes in the package 'refac'. */
export async function checkRefactoring(project: string): Promise<void> {
    const root = path.join(project, 'src', 'main', 'java', 'refac');
    const file = (name: string) => path.join(root, `${name}.java`);
    const read = (name: string) => fs.readFile(file(name), 'utf8');
    const write = async (name: string, text: string) => {
        await fs.mkdir(path.dirname(file(name)), { recursive: true });
        await fs.writeFile(file(name), text);
    };
    const call = async (name: string, args: Record<string, unknown>) => {
        const started = Date.now();
        const { text, isError } = await callToolText(name, args);
        console.log(`${name} (${Date.now() - started} ms):`, JSON.stringify(args), text);
        assert.ok(!isError, text);
        return name === 'get_java_source' ? text : JSON.parse(text);
    };
    const fails = async (name: string, args: Record<string, unknown>, message: RegExp) => {
        const { text, isError } = await callToolText(name, args);
        console.log(`${name}:`, JSON.stringify(args), text);
        assert.ok(isError, text);
        assert.match(text, message);
    };
    const names = (files: Array<{ file: string }>) => files.map(f => path.relative(root, f.file).replace(/\\/g, '/')).sort();
    const noErrors = (result: any) => assert.deepStrictEqual(result.newErrors, []);

    try {
        await write('a/Named', 'package refac.a;\n\npublic interface Named {\n    String name();\n}\n');
        await write('a/Helper', 'package refac.a;\n\npublic class Helper {\n    public static int two() { return 2; }\n}\n');
        await write(
            'a/Greeter',
            `package refac.a;

public class Greeter implements Named {
    public String greet(String who) { return "greet " + who; }
    public String greet(String who, int times) { int count = times * Helper.two(); return greet(who).repeat(count); }
    @Override public String name() { return "Greeter"; }
}
`,
        );
        await write('a/Same', 'package refac.a;\n\nclass Same {\n    Greeter g = new Greeter();\n}\n');
        await write(
            'b/Main',
            'package refac.b;\n\nimport refac.a.Greeter;\n\npublic class Main {\n    String a = new Greeter().greet("x", 2);\n    String b() { return new refac.a.Greeter().greet("greet"); }\n}\n',
        );

        // Navigation, right after the files were created.
        const callers = await call('find_java_references', { symbol: 'refac.a.Greeter#greet(String)' });
        assert.deepStrictEqual(
            callers.results.map((r: any) => r.in),
            ['Greeter#greet(String, int)', 'Main#b()'],
        );
        assert.strictEqual(callers.declaration.line, 4);
        const implementations = await call('find_java_references', { symbol: 'Named#name', kind: 'implementations' });
        assert.deepStrictEqual(names(implementations.results), ['a/Greeter.java']);
        assert.match(await call('get_java_source', { symbol: 'Greeter' }), /4: {5}public String greet\(String who\)\n/);
        assert.match(await call('get_java_source', { symbol: 'java.util.ArrayList' }), /public class ArrayList<E>[\s\S]*public boolean add\(E e\)/);
        assert.match(await call('get_java_source', { symbol: 'java.util.Map.Entry#getKey' }), /K getKey\(\);/);
        await fails('get_java_source', { symbol: 'java.util.List#of(Object)' }, /no such parameters.*of\(E\)/);
        assert.match(await call('get_java_source', { symbol: 'org.junit.jupiter.api.Test' }), /public @interface Test/);
        assert.ok((await call('find_java_references', { symbol: 'java.lang.String#repeat' })).total >= 1);

        // Rename: only one overload, a local variable, and a class with its file.
        await fails('rename_java_symbol', { symbol: 'Greeter#greet', newName: 'hello' }, /ambiguous.*greet\(String\).*greet\(String, int\)/);
        await fails('rename_java_symbol', { symbol: 'Greeter', newName: 'Named' }, /already exists/);
        await fails('rename_java_symbol', { symbol: 'java.util.List', newName: 'Named' }, /library/);
        let result = await call('rename_java_symbol', { symbol: 'Greeter#greet(String)', newName: 'hello' });
        noErrors(result);
        assert.deepStrictEqual(names(result.changedFiles), ['a/Greeter.java', 'b/Main.java']);
        assert.match(await read('a/Greeter'), /hello\(String who\) \{ return "greet "[\s\S]*greet\(String who, int times\)[\s\S]*return hello\(who\)/);
        assert.match(await read('b/Main'), /\.greet\("x", 2\)[\s\S]*\.hello\("greet"\)/);
        noErrors(await call('rename_java_symbol', { filePath: file('a/Greeter'), line: 5, symbol: 'count', newName: 'n' }));
        assert.match(await read('a/Greeter'), /int n = times[\s\S]*repeat\(n\)/);
        // An interface method, renamed together with its implementation.
        result = await call('rename_java_symbol', { symbol: 'Named#name', newName: 'title' });
        assert.deepStrictEqual(names(result.changedFiles), ['a/Greeter.java', 'a/Named.java']);
        result = await call('rename_java_symbol', { symbol: 'Greeter', newName: 'Welcomer' });
        noErrors(result);
        assert.deepStrictEqual(names(result.changedFiles), ['a/Same.java', 'a/Welcomer.java', 'b/Main.java']);
        assert.match(await read('a/Welcomer'), /class Welcomer implements[\s\S]*return "Greeter"/);
        await assert.rejects(fs.access(file('a/Greeter')));

        // Move, both ways and several files at once.
        result = await call('move_java_files', { filePaths: [file('a/Welcomer')], targetPackage: 'refac.c.d' });
        noErrors(result);
        assert.match(await read('c/d/Welcomer'), /^package refac\.c\.d;\n\nimport refac\.a\.Helper;\nimport refac\.a\.Named;\n/);
        assert.match(await read('a/Same'), /import refac\.c\.d\.Welcomer;/);
        assert.match(await read('b/Main'), /import refac\.c\.d\.Welcomer;[\s\S]*new refac\.c\.d\.Welcomer\(\)/);
        result = await call('move_java_files', { filePaths: [file('a/Named'), file('a/Helper')], targetPackage: 'refac.c.d' });
        noErrors(result);
        assert.doesNotMatch(await read('c/d/Welcomer'), /import/);
        await fails('move_java_files', { filePaths: [file('b/Main')], targetPackage: 'refac.b' }, /already in/);

        // Code actions: missing import, unimplemented method, generator.
        await write('b/Todo', 'package refac.b;\n\npublic class Todo implements Runnable {\n    private int size;\n    BigDecimal d;\n}\n');
        const listed = await call('list_java_code_actions', { filePath: file('b/Todo'), line: 5 });
        const addImport = listed.actions.find((a: any) => /^Import 'BigDecimal'/.test(a.title));
        assert.ok(addImport);
        await fails('apply_java_code_action', { filePath: file('b/Todo'), line: 5, title: 'nope' }, /Import 'BigDecimal'/);
        noErrors(await call('apply_java_code_action', { filePath: file('b/Todo'), line: 5, title: addImport.title }));
        assert.match(await read('b/Todo'), /import java\.math\.BigDecimal;/);
        noErrors(await call('apply_java_code_action', { filePath: file('b/Todo'), line: 5, title: 'Add unimplemented methods' }));
        assert.match(await read('b/Todo'), /public void run\(\)/);
        const sizeLine = (await read('b/Todo')).split('\n').findIndex(l => l.includes('int size')) + 1;
        noErrors(await call('apply_java_code_action', { filePath: file('b/Todo'), line: sizeLine, title: "Generate Getter for 'size'" }));
        assert.match(await read('b/Todo'), /int getSize\(\)/);
        // An action that creates a file.
        await write('b/Uses', 'package refac.b;\n\nclass Uses {\n    Fresh f;\n}\n');
        result = await call('apply_java_code_action', { filePath: file('b/Uses'), line: 4, title: "Create class 'Fresh'" });
        noErrors(result);
        assert.deepStrictEqual(names(result.changedFiles), ['b/Fresh.java']);
        assert.match(await read('b/Fresh'), /package refac\.b;[\s\S]*class Fresh/);

        // Organize imports while formatting.
        await write('b/Imports', 'package refac.b;\n\nimport java.util.Map;\n\nclass Imports {\nBigDecimal d;\n}\n');
        const formatted = await call('format_java_files', { filePaths: [file('b/Imports')], organizeImports: true });
        assert.strictEqual(formatted.files[0].status, 'formatted');
        assert.strictEqual(await read('b/Imports'), 'package refac.b;\n\nimport java.math.BigDecimal;\n\nclass Imports {\n    BigDecimal d;\n}\n');

        const errors = await call('get_java_diagnostics', { severity: 'error' });
        assert.deepStrictEqual(errors.diagnostics, []);
        assert.deepStrictEqual(
            vscode.workspace.textDocuments.filter(d => d.isDirty).map(d => d.uri.fsPath),
            [],
        );
        console.log('refactoring OK');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

/** Entry point to run only these checks. */
export async function run(): Promise<void> {
    await checkRefactoring(process.env.JAVA_MCP_E2E_PROJECT!);
}
