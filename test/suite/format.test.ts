import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { detectIndentation } from '../../src/tools/format';
import { EXTENSION_ID, getApi, mcpRequest } from './helpers';

suite('format_java_files', () => {
    const file = () => path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'FormatMe.java');
    let formatter: vscode.Disposable | undefined;

    /** Fake formatter: collapses runs of spaces. */
    setup(() => {
        formatter = vscode.languages.registerDocumentFormattingEditProvider(
            { pattern: '**/*.java' },
            {
                provideDocumentFormattingEdits: doc => {
                    const text = doc.getText();
                    const formatted = text.replace(/ +/g, ' ');
                    return text === formatted ? [] : [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), formatted)];
                },
            },
        );
    });

    teardown(async () => {
        formatter?.dispose();
        await fs.rm(file(), { force: true });
    });

    async function format(filePath: string) {
        const info = (await getApi()).getServerInfo();
        const { body } = await mcpRequest(info.url!, info.token, 'tools/call', { name: 'format_java_files', arguments: { filePaths: [filePath] } });
        return JSON.parse(body.result.content[0].text).files[0];
    }

    test('formats and saves, also right after changes on disk', async () => {
        for (const name of ['A', 'B', 'C']) {
            await fs.writeFile(file(), `class   ${name} {}\n`);
            assert.strictEqual((await format('FormatMe.java')).status, 'formatted');
            assert.strictEqual(await fs.readFile(file(), 'utf8'), `class ${name} {}\n`);
        }
    });

    /**
     * Registers a second formatter, which VS Code prefers as it was registered later. Verifies that the
     * default formatter of the user is used nevertheless if files are formatted on save.
     */
    test('uses the default formatter when formatting on save', async () => {
        const config = () => vscode.workspace.getConfiguration('editor', { languageId: 'java' });
        const set = async (key: string, value: unknown) => config().update(key, value, vscode.ConfigurationTarget.Global, true);
        const other = await vscode.extensions.getExtension<{ register(): vscode.Disposable }>('test.other-formatter')!.activate();
        const registration = other.register();
        try {
            await set('defaultFormatter', EXTENSION_ID);
            await set('formatOnSave', true);
            await fs.writeFile(file(), 'class   A {}\n');
            assert.strictEqual((await format('FormatMe.java')).status, 'formatted');
            assert.strictEqual(await fs.readFile(file(), 'utf8'), 'class A {}\n');
            // without the Java extension, a file which is formatted already is reported as an error
            assert.match((await format('FormatMe.java')).message, /No Java formatter/);
            assert.strictEqual(await fs.readFile(file(), 'utf8'), 'class A {}\n');
        } finally {
            registration.dispose();
            await set('formatOnSave', undefined);
            await set('defaultFormatter', undefined);
        }
    });

    test('does not touch files with unsaved changes', async () => {
        await fs.writeFile(file(), 'class   A {}\n');
        await new Promise(r => setTimeout(r, 1000)); // until VS Code has noticed the change
        const doc = await vscode.workspace.openTextDocument(file());
        await vscode.window.showTextDocument(doc);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(doc.uri, new vscode.Position(0, 0), '// mine\n');
        assert.ok(await vscode.workspace.applyEdit(edit));
        assert.match(doc.getText(), /mine/);
        const result = await format(file());
        assert.strictEqual(result.status, 'error');
        assert.match(result.message, /unsaved changes/);
        assert.strictEqual(await fs.readFile(file(), 'utf8'), 'class   A {}\n');
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    });

    test('reports missing files and a missing formatter', async () => {
        assert.strictEqual((await format('Missing.java')).status, 'error');
        formatter!.dispose();
        await fs.writeFile(file(), 'class   A {}\n');
        assert.match((await format(file())).message, /No Java formatter/);
    });

    test('detects the indentation', () => {
        const defaults = { tabSize: 4, insertSpaces: true };
        assert.deepStrictEqual(detectIndentation('class A {\n\tint a;\n}', defaults), { tabSize: 4, insertSpaces: false });
        assert.deepStrictEqual(detectIndentation('class A {\n  /**\n   * x\n   */\n  void a() {\n    b();\n  }\n}', defaults), { tabSize: 2, insertSpaces: true });
        assert.deepStrictEqual(detectIndentation('class A {}', defaults), defaults);
    });
});
