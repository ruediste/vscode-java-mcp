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
| `src/tools/diagnostics.ts` | `get_java_diagnostics` |
| `src/tools/format.ts` | `format_java_files` |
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

It waits up to 5 minutes for the project to import. Then it expects `passed: 1, failed: 1` from `run_java_tests`, only the passing test when filtering by tag, newly created test classes to be found, a temporary file to be formatted, a temporary hanging test (`HangTest.java`) to be stopped on timeout and on cancellation, and an injected compile error at line 4 from `get_java_diagnostics`. It doesn't run in CI.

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
