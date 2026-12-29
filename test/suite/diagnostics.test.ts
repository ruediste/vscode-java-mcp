import * as assert from 'node:assert';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { collectJavaDiagnostics } from '../../src/tools/diagnostics';
import { getApi, mcpRequest } from './helpers';

function helloUri(): vscode.Uri {
    const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
    return vscode.Uri.file(path.join(root, 'src', 'main', 'java', 'com', 'example', 'Hello.java'));
}

suite('get_java_diagnostics', () => {
    let collection: vscode.DiagnosticCollection;

    setup(() => {
        collection = vscode.languages.createDiagnosticCollection('java-mcp-test');
        const error = new vscode.Diagnostic(new vscode.Range(4, 8, 4, 14), "Syntax error, insert ';' to complete BlockStatements", vscode.DiagnosticSeverity.Error);
        error.source = 'Java';
        error.code = '1610612976';
        const warning = new vscode.Diagnostic(new vscode.Range(2, 13, 2, 18), 'The value of the field is not used', vscode.DiagnosticSeverity.Warning);
        warning.source = 'Java';
        collection.set(helloUri(), [warning, error]);
        // must be ignored: not a .java file
        collection.set(vscode.Uri.file(path.join(path.dirname(helloUri().fsPath), 'notes.txt')), [error]);
    });

    teardown(() => collection.dispose());

    test('maps 0-based positions to 1-based and counts severities', () => {
        const report = collectJavaDiagnostics(vscode.languages.getDiagnostics(), { filePath: helloUri().fsPath });
        assert.strictEqual(report.totalErrors, 1);
        assert.strictEqual(report.totalWarnings, 1);
        const [first, second] = report.diagnostics;
        assert.deepStrictEqual(
            { line: first.line, column: first.column, endLine: first.endLine, endColumn: first.endColumn, severity: first.severity, code: first.code, source: first.source },
            { line: 5, column: 9, endLine: 5, endColumn: 15, severity: 'error', code: '1610612976', source: 'Java' },
        );
        assert.strictEqual(second.severity, 'warning');
        assert.strictEqual(second.line, 3);
    });

    test('filters by severity and relative path', () => {
        const folders = vscode.workspace.workspaceFolders!.map(f => f.uri.fsPath);
        const errors = collectJavaDiagnostics(vscode.languages.getDiagnostics(), {
            filePath: 'src/main/java/com/example/Hello.java',
            severity: 'error',
            workspaceFolders: folders,
        });
        assert.strictEqual(errors.diagnostics.length, 1);
        const none = collectJavaDiagnostics(vscode.languages.getDiagnostics(), { filePath: 'Other.java', workspaceFolders: folders });
        assert.strictEqual(none.diagnostics.length, 0);
    });

    test('is served over MCP', async () => {
        const info = (await getApi()).getServerInfo();
        const { status, body } = await mcpRequest(info.url!, info.token, 'tools/call', {
            name: 'get_java_diagnostics',
            arguments: { filePath: 'src/main/java/com/example/Hello.java', settleMs: 0 },
        });
        assert.strictEqual(status, 200, JSON.stringify(body));
        const report = JSON.parse(body.result.content[0].text);
        assert.strictEqual(report.totalErrors, 1);
        assert.strictEqual(report.diagnostics[0].line, 5);
        assert.strictEqual(report.diagnostics[0].file, helloUri().fsPath);
    });
});
