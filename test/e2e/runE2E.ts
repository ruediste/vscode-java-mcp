/**
 * Manual end-to-end check against the real Java tooling (not part of `npm test`).
 *
 *   npm run e2e -- <java-project-dir> <extensions-dir>
 *
 * <java-project-dir>: a Maven/Gradle project with exactly one passing and one failing
 * JUnit 5+ test, tagged 'fast' and 'slow' respectively (see CONTRIBUTING). <extensions-dir>: a folder containing redhat.java,
 * vscjava.vscode-java-test and vscjava.vscode-java-debug (e.g. copied from ~/.vscode/extensions).
 */
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
    const [project, extensionsDir] = process.argv.slice(2);
    if (!project || !extensionsDir) {
        console.error('usage: npm run e2e -- <java-project-dir> <extensions-dir>');
        process.exit(2);
    }
    const root = path.resolve(__dirname, '../../..');
    await runTests({
        extensionDevelopmentPath: root,
        extensionTestsPath: path.join(__dirname, 'index.js'),
        launchArgs: [path.resolve(project), '--extensions-dir', path.resolve(extensionsDir), '--disable-workspace-trust'],
        extensionTestsEnv: { JAVA_MCP_E2E_PROJECT: path.resolve(project) },
    });
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
