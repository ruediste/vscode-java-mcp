import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getApi, mcpRequest } from './helpers';

/** Uses a fake test controller with one quick test and one that hangs until the run is cancelled. */
suite('cancelling run_java_tests', () => {
    let controller: vscode.TestController;
    let onHanging: () => void;
    let onCancelled: () => void;
    let hanging: Promise<void>;
    let cancelled: Promise<void>;

    setup(async () => {
        hanging = new Promise(r => (onHanging = r));
        cancelled = new Promise(r => (onCancelled = r));
        controller = vscode.tests.createTestController('fake', 'Fake');
        const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'src/main/java/com/example/Hello.java');
        const quick = controller.createTestItem('quick', 'quick', uri);
        const hang = controller.createTestItem('hang', 'hang', uri);
        controller.items.replace([quick, hang]);
        controller.createRunProfile(
            'Run',
            vscode.TestRunProfileKind.Run,
            async (request, token) => {
                const run = controller.createTestRun(request);
                run.passed(quick);
                run.started(hang);
                onHanging();
                await new Promise<void>(r => token.onCancellationRequested(() => r()));
                run.end();
                onCancelled();
            },
            true,
        );
        // VS Code sends new test items to the workbench with a delay.
        await new Promise(r => setTimeout(r, 1000));
    });

    teardown(() => controller.dispose());

    async function call(args: Record<string, unknown>, options: { id?: number; signal?: AbortSignal } = {}) {
        const info = (await getApi()).getServerInfo();
        return mcpRequest(info.url!, info.token, 'tools/call', { name: 'run_java_tests', arguments: args }, options);
    }

    test('on timeout, with the results so far', async () => {
        const { body } = await call({ timeoutSeconds: 3 });
        const summary = JSON.parse(body.result.content[0].text);
        assert.strictEqual(summary.status, 'timeout', JSON.stringify(summary));
        assert.strictEqual(summary.passed, 1);
        assert.match(summary.note, /was cancelled.*incomplete/);
        await cancelled;
    });

    test('when the client sends notifications/cancelled', async () => {
        const info = (await getApi()).getServerInfo();
        const aborter = new AbortController();
        const pending = call({}, { id: 4711, signal: aborter.signal }).catch(() => undefined);
        await hanging;
        await mcpRequest(info.url!, info.token, 'notifications/cancelled', { requestId: 4711 }, { notification: true });
        await cancelled;
        aborter.abort();
        await pending;
    });

    test('when the client drops the connection', async () => {
        const aborter = new AbortController();
        const pending = call({}, { signal: aborter.signal }).catch(() => undefined);
        await hanging;
        aborter.abort();
        await cancelled;
        await pending;
    });
});
