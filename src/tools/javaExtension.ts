import * as vscode from 'vscode';

export const JAVA_EXTENSION = 'redhat.java';
export const JAVA_TEST_EXTENSION = 'vscjava.vscode-java-test';

/** Waits until the Java language server has started. Returns false on timeout, or if the Java extension is not installed. */
export async function javaServerReady(timeoutMs: number): Promise<boolean> {
    const extension = vscode.extensions.getExtension<{ serverReady?: () => Promise<unknown> }>(JAVA_EXTENSION);
    if (!extension) {
        return false;
    }
    const ready = extension.activate().then(async api => {
        await api?.serverReady?.();
        return true;
    });
    return Promise.race([ready, new Promise<false>(r => setTimeout(() => r(false), timeoutMs))]);
}
