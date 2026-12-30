# Contributing

## Setup

You need Node.js 22+ and VS Code. To try the extension against real projects, you also need a JDK and the Extension Pack for Java.

```bash
git clone git@github.com:ruediste/vscode-java-mcp.git
cd vscode-java-mcp
npm install
npm run compile
```

## Project layout

| Path | Purpose |
| --- | --- |
| `src/extension.ts` | Activation, server lifecycle, status bar, commands, Claude Code auto-registration |
| `src/mcpServer.ts` | `node:http` server on 127.0.0.1, Host/Origin/bearer checks, stateless MCP handler |
| `src/auth.ts` | Token generation and constant-time verification |
| `src/agents.ts` | Configuration to copy for the agents that are connected by hand |
| `src/claudeConfig.ts` | Finding the `claude` CLI and running `claude mcp add` |
| `src/tools/diagnostics.ts`, `javaBuild.ts` | `get_java_diagnostics`, building before returning the diagnostics |
| `src/tools/projects.ts` | `reload_java_projects`, finding projects that are not imported |
| `src/tools/format.ts` | `format_java_files` |
| `src/tools/newFolders.ts` | Watching new nested folders, which VS Code misses on Linux |
| `src/tools/refactorTools.ts`, `moveFiles.ts` | `rename_java_symbol`, `move_java_files` |
| `src/tools/codeActions.ts` | `list_java_code_actions`, `apply_java_code_action`, organizing imports |
| `src/tools/deleteSymbol.ts` | `delete_java_symbol` |
| `src/tools/navigation.ts` | `find_java_references`, `search_java_types`, `get_java_source` |
| `src/tools/debugger.ts` | The debugging tools |
| `src/tools/debugSessions.ts`, `debugState.ts` | Following debug sessions through the debug adapter protocol, reading the stack and variables |
| `src/tools/debugTestResult.ts` | Finding out how a debugged test has ended |
| `src/tools/buildErrors.ts` | Starting tests and programs in spite of compile errors, without a dialog |
| `src/tools/documents.ts` | Opening documents for the language server without leaving them open |
| `src/tools/refactoring.ts`, `textEdits.ts` | Writing changes to disk and finding new compile errors |
| `src/tools/symbols.ts`, `symbolSpec.ts` | Finding symbols by name |
| `src/tools/testRunner.ts`, `testDiscovery.ts`, `singleTests.ts`, `tagFilter.ts`, `testResults.ts`, `junitXml.ts` | `run_java_tests`, finding new tests, single tests, tag filter and result parsing |
| `test/suite/` | Integration tests (Mocha, run inside VS Code) |
| `test/e2e/` | Manual end-to-end check against the real Java extensions |

## Running and debugging

Open the repository in VS Code and press F5. There are three launch configurations, from `.vscode/launch.json`:

- **Run Extension**: opens an Extension Development Host with the extension loaded. Open any Java project in it.
- **Run Extension (sample project)**: the same, opening `test/fixtures/sample-project`.
- **E2E (real Java tooling)**: runs the end-to-end check described below. It prompts for both paths.

Both "Run Extension" configurations start the `npm: watch` task first, so the TypeScript is recompiled while you edit. Reload the development host (`Ctrl+R`) to pick up changes. Logs are in the **Java MCP** output channel.

The development host runs the auto-registration too, so it updates the `vscode-java` entry for the folder you open in your real Claude Code configuration. To prevent that, set `"vscodeJavaMcp.autoRegisterClaude": false` in that folder's settings.

### Calling the server by hand

Copy the URL and token from **Java MCP: Copy 'claude mcp add' Command**, then:

```bash
curl http://127.0.0.1:<port>/health

curl -s http://127.0.0.1:<port>/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-11-25" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_java_diagnostics","arguments":{}}}'
```

### Adding an agent

Add an entry to `AGENT_SETUPS` in `src/agents.ts`, the agent to the tables in the README, and a check to `test/suite/agents.test.ts`. Then verify with the real agent that it connects, for example with its `mcp list` command: the formats differ in details such as `url` and `httpUrl`.

## Tests

```bash
npm test                    # macOS / Windows / Linux desktop
xvfb-run -a npm test        # headless Linux (CI)
```

`npm test` compiles and then runs `@vscode/test-cli` (configured in `.vscode-test.mjs`):

- The first run downloads a VS Code build into `.vscode-test/`.
- The tests run inside it with `test/fixtures/sample-project` as the workspace and all other extensions disabled.
- They use a fake `claude` script, and the fixture sets `autoRegisterClaude: false`, so your Claude Code configuration is never touched.

To run or debug individual tests from the Testing view, install the recommended **Extension Test Runner** extension.

### End-to-end check with the real Java tooling

The integration tests run without the Java extensions. To check the whole chain (JDT LS diagnostics and Test Runner for Java results), use:

```bash
npm run e2e -- <java-project> <extensions-dir>
```

- `<java-project>`: a Maven or Gradle project with exactly two JUnit 5+ tests: a passing one tagged `@Tag("fast")` and a failing one tagged `@Tag("slow")`.
- `<extensions-dir>`: a folder with **copies** of `redhat.java`, `vscjava.vscode-java-test` and `vscjava.vscode-java-debug`, for example copied from `~/.vscode/extensions`.

It waits up to 5 minutes for the project to import. Then it expects `passed: 1, failed: 1` from `run_java_tests`, only the passing test when filtering by tag, newly created test classes to be found, several files to run in one JVM, a temporary file to be formatted, a temporary hanging test (`HangTest.java`) to be stopped on timeout and on cancellation, and correct errors from `get_java_diagnostics` right after files are created, fixed and deleted, also in new nested folders. Finally, it checks turning the project into one with modules and back (`projects.ts`, which changes the `pom.xml` for its duration), formatting with save actions that ask a question (`formatting.ts`), the refactoring, code action and navigation tools (`test/e2e/refactoring.ts`), deleting and searching (`cleanup.ts`), and the debugger (`debugger.ts`) with temporary classes in the packages `fmt`, `refac`, `del` and `dbg`. The debugger check needs a `java` command and a Maven project, and replaces `.vscode/launch.json` for its duration. It doesn't run in CI.

The end-to-end check runs VS Code in test mode, which suppresses some dialogs. For example, `vscode.workspace.applyEdit` asks the user for confirmation when a Java file is renamed, but not in tests. Don't use it for such changes: it would block the agent.

Unless the project's `.vscode/settings.json` sets `"vscodeJavaMcp.autoRegisterClaude": false`, this check also registers the project with your real Claude Code configuration.

## Installing a local build

```bash
npm run package                                    # creates vscode-java-mcp-<version>.vsix
code --install-extension vscode-java-mcp-<version>.vsix
```

To test without affecting your normal setup, use a separate VS Code profile:

```bash
code --profile java-mcp-test --install-extension vscjava.vscode-java-pack
code --profile java-mcp-test --install-extension vscode-java-mcp-<version>.vsix
code --profile java-mcp-test /path/to/java/project
```

Then run `claude mcp list` in the project folder and check that `vscode-java` shows `✔ Connected`.

To uninstall, run `code --uninstall-extension ruediste.vscode-java-mcp`.

Every CI run also uploads the built `.vsix` as the `vsix` artifact of the workflow run.

## Creating a release

Releases are published by `.github/workflows/publish.yml`. It always publishes the `version` from `package.json`:

1. Runs the tests and builds the `.vsix`.
2. Publishes to the VS Code Marketplace and to Open VSX.
3. Creates a GitHub release `v<version>` with the `.vsix` attached.

### Option A: push to the `release` branch (the workflow creates the tag)

```bash
npm version patch --no-git-tag-version              # or minor / major
git commit -am "Release $(node -p "require('./package.json').version")"
git push                                            # main
git push origin main:release
```

If `v<version>` already exists, the run fails. Bump the version first.

### Option B: push a tag yourself

```bash
npm version patch                                   # bumps, commits and tags v<version>
git push --follow-tags
```

The tag must match the version in `package.json`.

### One-time setup

**VS Code Marketplace** (required, otherwise the workflow fails before it creates the release). The workflow uses [Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension), so there is no token to create or renew:

1. Sign in at https://marketplace.visualstudio.com/manage and create the `ruediste` publisher.
2. Open the publisher, select **Trusted Publishing**, expand **Create** and enter:

   | Field | Value |
   | --- | --- |
   | Policy name | any, for example `github-release` |
   | Repository owner | `ruediste` |
   | Repository | `vscode-java-mcp` |
   | Workflow | `publish.yml` |
   | Environment | leave empty |

3. Select **Create**.

If you rename the workflow file or move the repository, update the policy.

**Open VSX** (optional; without the secret, this registry is skipped with a warning):

1. Sign in at https://open-vsx.org and create an access token at https://open-vsx.org/user-settings/tokens.
2. Create the namespace once with `npx ovsx create-namespace ruediste -p <token>`.
3. Add the token as the repository secret `OVSX_PAT` (**Settings → Secrets and variables → Actions**).

You can also start the workflow manually from the Actions tab (`workflow_dispatch`). It then behaves like a branch push.
