import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getApi, mcpRequest } from '../suite/helpers';
import { callTool } from './callTool';

const AMBIGUOUS = 'package fmt;\nclass Ambiguous{\n  Date   a;\n Map<String,String> m;}\n';
const PLAIN = 'package fmt;\nclass Plain{\n  int   a;}\n';

/** Organizing imports on save asks which class to import. This must not block the tool. */
export async function checkFormatting(project: string): Promise<void> {
    const root = path.join(project, 'src', 'main', 'java', 'fmt');
    const ambiguous = path.join(root, 'Ambiguous.java');
    const plain = path.join(root, 'Plain.java');
    const settings = path.join(project, '.vscode', 'settings.json');
    const settingsBefore = await fs.readFile(settings, 'utf8').catch(() => undefined);
    const set = (key: string, value: unknown) => vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Workspace);
    const visible = () => vscode.window.visibleTextEditors.map(e => path.basename(e.document.fileName));
    try {
        await vscode.extensions.getExtension('redhat.java')!.activate().then(api => api.serverReady());
        await set('editor.formatOnSave', true);
        await set('editor.codeActionsOnSave', { 'source.organizeImports': 'always' });
        await set('java.cleanup.actions', ['renameFileToType', 'organizeImports']);
        await fs.mkdir(root, { recursive: true });
        const pom = await vscode.workspace.openTextDocument(path.join(project, 'pom.xml'));
        await vscode.window.showTextDocument(pom);

        for (const organizeImports of [false, true]) {
            await fs.writeFile(ambiguous, AMBIGUOUS);
            await fs.writeFile(plain, PLAIN);
            const start = Date.now();
            const [first, second] = await Promise.all([
                callTool('format_java_files', { filePaths: [ambiguous], organizeImports }),
                callTool('format_java_files', { filePaths: [plain], organizeImports }),
            ]);
            const elapsed = Date.now() - start;
            console.log('format_java_files with a question:', elapsed, JSON.stringify([first, second]));
            assert.strictEqual(first.files[0].status, 'formatted');
            assert.match(first.files[0].message, /several packages/);
            assert.strictEqual(second.files[0].status, 'formatted');
            assert.strictEqual(second.files[0].message, undefined);
            assert.ok(elapsed < 15_000, `took ${elapsed} ms`);
            const text = await fs.readFile(ambiguous, 'utf8');
            assert.match(text, /import java\.util\.Map;/);
            assert.match(text, /Date a;/);
            assert.doesNotMatch(text, /import .*Date;/);
            assert.match(await fs.readFile(plain, 'utf8'), /int a;/);
            assert.deepStrictEqual(visible(), ['pom.xml'], 'the editors have changed');
        }

        // The same with the files open in tabs, which stay open.
        await fs.writeFile(ambiguous, AMBIGUOUS);
        await fs.writeFile(plain, PLAIN);
        for (const file of [plain, ambiguous]) {
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });
        }
        const open = await callTool('format_java_files', { filePaths: [ambiguous, plain] });
        console.log('format_java_files with a question, open file:', JSON.stringify(open));
        assert.deepStrictEqual(open.files.map((f: any) => [f.status, !!f.message]), [['formatted', true], ['formatted', false]]);
        assert.match(await fs.readFile(plain, 'utf8'), /int a;/);
        assert.deepStrictEqual(visible(), ['Ambiguous.java']);
        const again = await callTool('format_java_files', { filePaths: [plain] });
        assert.strictEqual(again.files[0].status, 'unchanged');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');

        // When the client gives up, the remaining files stay as they are.
        const files = Array.from({ length: 30 }, (_, i) => path.join(root, `C${i}.java`));
        await Promise.all(files.map((f, i) => fs.writeFile(f, PLAIN.replace('Plain', `C${i}`))));
        const info = (await getApi()).getServerInfo();
        const aborter = new AbortController();
        const pending = mcpRequest(info.url!, info.token, 'tools/call', { name: 'format_java_files', arguments: { filePaths: files } }, { signal: aborter.signal }).catch(() => undefined);
        const formatted = async () => (await Promise.all(files.map(f => fs.readFile(f, 'utf8')))).filter(t => /int a;/.test(t)).length;
        for (let i = 0; i < 300 && !(await formatted()); i++) {
            await new Promise(r => setTimeout(r, 50));
        }
        aborter.abort();
        await pending;
        await callTool('format_java_files', { filePaths: [plain] });
        const count = await formatted();
        console.log('formatted before the call was cancelled:', count);
        assert.ok(count > 0 && count < files.length, `${count} files were formatted`);
        console.log('formatting OK');
    } finally {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await fs.rm(root, { recursive: true, force: true });
        await (settingsBefore === undefined ? fs.rm(settings, { force: true }) : fs.writeFile(settings, settingsBefore));
    }
}

/** Entry point to run only these checks. */
export async function run(): Promise<void> {
    await checkFormatting(process.env.JAVA_MCP_E2E_PROJECT!);
}
