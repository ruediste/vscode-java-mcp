import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
    files: 'out/test/suite/**/*.test.js',
    workspaceFolder: './test/fixtures/sample-project',
    launchArgs: ['--disable-extensions'],
    mocha: { ui: 'tdd', timeout: 30000 },
});
