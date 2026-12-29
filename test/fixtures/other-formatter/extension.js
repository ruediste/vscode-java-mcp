const vscode = require('vscode');

/** A second formatter for Java files, like the one of the clang-format extension. Marks the files it has formatted. */
exports.activate = () => ({
    register: () =>
        vscode.languages.registerDocumentFormattingEditProvider(
            { pattern: '**/*.java' },
            { provideDocumentFormattingEdits: () => [vscode.TextEdit.insert(new vscode.Position(0, 0), '// other\n')] },
        ),
});
