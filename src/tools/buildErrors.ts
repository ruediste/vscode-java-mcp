import * as vscode from 'vscode';

/** The Java files with compile errors. */
export const filesWithErrors = () =>
    vscode.languages
        .getDiagnostics()
        .filter(([uri, diagnostics]) => uri.path.endsWith('.java') && diagnostics.some(d => d.severity === vscode.DiagnosticSeverity.Error))
        .map(([uri]) => uri.fsPath);

/**
 * Lets programs and tests start although there are compile errors somewhere in the workspace. Debugger for Java, which
 * also starts the tests, would ask the user and wait for an answer.
 */
export async function allowBuildErrors<T>(run: () => Promise<T>): Promise<T> {
    const config = vscode.workspace.getConfiguration('java.debug.settings');
    if (!filesWithErrors().length || config.get<boolean>('onBuildFailureProceed') !== false) {
        return run();
    }
    const previous = config.inspect('onBuildFailureProceed')?.globalValue;
    await config.update('onBuildFailureProceed', true, vscode.ConfigurationTarget.Global);
    try {
        return await run();
    } finally {
        await config.update('onBuildFailureProceed', previous, vscode.ConfigurationTarget.Global);
    }
}
