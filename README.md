# Java MCP Bridge for AI agents

A VS Code extension that gives AI coding agents access to VS Code's live Java tooling over a local [MCP](https://modelcontextprotocol.io) server:

| Tool | What it does |
| --- | --- |
| `get_java_diagnostics` | Returns the compiler errors and warnings that the Java language server (JDT LS, from **Extension Pack for Java**) shows in the Problems panel, [including changes made a moment ago](#diagnostics-after-a-change). Faster than a CLI build. Positions are 1-based. |
| `run_java_tests` | Runs tests through VS Code's Test Runner (**Test Runner for Java**) and returns a pass/fail summary with each failing test's file and line. Can be limited to a file or folder, to [single test methods](#running-single-tests) and to [JUnit tags](#filtering-tests-by-tag). |
| `format_java_files` | [Formats Java files](#formatting) with the Java extension and your formatter settings, and saves them. Can also organize the imports. |
| `rename_java_symbol` | [Renames](#refactoring) a class, method, field, parameter or local variable everywhere in the workspace, including overriding methods and the file of a class. |
| `move_java_files` | [Moves classes](#refactoring) to another package and updates the imports and qualified names. |
| `find_java_references` | Finds the usages of a symbol, each with the method that contains it, or its implementations and overriding methods. |
| `list_java_code_actions`, `apply_java_code_action` | [Quick fixes and code generators](#quick-fixes-and-generated-code) of the Java extension: add an import, implement missing methods, generate getters and constructors, and more. |
| `get_java_source` | Returns the [API or source](#looking-up-classes) of a class in the workspace, its dependencies or the JDK. |

The server runs inside the VS Code extension host, listens only on `127.0.0.1`, and handles each request statelessly using the MCP TypeScript SDK v2. Both 2025-era and 2026-era MCP clients are supported.

## Supported agents

| Agent | Connection |
| --- | --- |
| [Claude Code](https://claude.com/claude-code) (CLI and VS Code extension) | Automatic, see [Connecting Claude Code](#connecting-claude-code) |
| GitHub Copilot in VS Code, and other agents that use the MCP servers of VS Code | Automatic, see [Connecting GitHub Copilot in VS Code](#connecting-github-copilot-in-vs-code) |
| GitHub Copilot CLI, OpenAI Codex, Gemini CLI, opencode | Copy the configuration, see [Connecting other agents](#connecting-other-agents) |
| Any other agent that supports MCP servers over HTTP | Copy the generic configuration, or let the agent configure itself |

## Requirements

- VS Code 1.101+
- `redhat.java` (Language Support for Java) and `vscjava.vscode-java-test` (Test Runner for Java), for example via the Extension Pack for Java.
- The Claude Code CLI (`claude`), only for the automatic registration with Claude Code.

## Connecting Claude Code

You don't have to configure anything. When you open a Java project, the extension:

1. Starts the MCP server. The status bar shows `Java MCP: :<port>`.
2. Runs this command in each workspace folder, if the `claude` CLI is installed:

   ```bash
   claude mcp add --scope local --transport http vscode-java http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <token>"
   ```

   It first removes an older `vscode-java` entry. The `local` scope means the server is available only to Claude Code sessions started in that project folder.

Check the connection from the project folder with `claude mcp list`. It should show `vscode-java: ... ✔ Connected`.

The extension looks for the CLI on `PATH` and in the usual install locations (`~/.claude/local`, `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, and `%APPDATA%\npm` on Windows). If yours is elsewhere, set `vscodeJavaMcp.claudePath`.

To register manually, use **Java MCP: Register with Claude Code**. To get the command for a terminal, use **Java MCP: Copy 'claude mcp add' Command**. Both are also in the status bar menu.

The token is stored per workspace in VS Code's SecretStorage, and the port is remembered per workspace. So the registration usually stays valid across restarts, and it is refreshed on every start anyway.

## Connecting GitHub Copilot in VS Code

You don't have to configure anything. The extension offers the server to VS Code, which lists it as `vscode-java` under **MCP: List Servers**. The tools are available in agent mode. To turn this off, disable `vscodeJavaMcp.autoRegisterCopilot`.

## Connecting other agents

Run **Java MCP: Connect an AI Agent...** (also in the status bar menu) and pick your agent. This copies its configuration, including the access token, to the clipboard. If the agent has a configuration file in the project, you can open it from the notification. Then paste, save and restart the agent.

| Agent | File in the project |
| --- | --- |
| GitHub Copilot CLI | `.mcp.json` |
| OpenAI Codex | `.codex/config.toml` (only read in trusted projects) |
| Gemini CLI | `.gemini/settings.json` |
| opencode | `opencode.json` |

If the file already has content, merge the `vscode-java` entry into it.

For any other agent, there are two choices:

- **JSON configuration** copies an `mcpServers` entry, the format most agents use. Some agents name the fields differently, so check their documentation.
- **Let the agent do it** copies a prompt. Paste it into the chat, and the agent adds the server to its own configuration. The prompt contains the access token, so the agent's model provider sees it. The token only works on your computer.

Keep in mind:

- **Don't commit the token.** Add the configuration file to `.gitignore`, or keep the entry out of your commits.
- **Every project has its own port and token**, so use the configuration of the project and not the global one of the agent.
- **The configuration is not updated automatically.** The port only changes if it is taken when VS Code starts. To rule that out, set a fixed `vscodeJavaMcp.port` in the settings of the workspace.
- **VS Code must be running** with the project open.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `vscodeJavaMcp.port` | `0` | Fixed port. `0` reuses the workspace's last port if it is free, otherwise picks a free one. |
| `vscodeJavaMcp.autoStart` | `true` | Start the server when the extension activates. |
| `vscodeJavaMcp.requireAuth` | `true` | Require `Authorization: Bearer <token>` on `/mcp`. |
| `vscodeJavaMcp.autoRegisterClaude` | `true` | Run `claude mcp add` when the server starts. |
| `vscodeJavaMcp.autoRegisterCopilot` | `true` | Offer the server to GitHub Copilot and other agents that use the MCP servers of this VS Code window. |
| `vscodeJavaMcp.claudePath` | `""` | Path to the `claude` CLI. Empty means search automatically. |

## Security

- The server binds to `127.0.0.1` only.
- Every request must have a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`, which protects against DNS rebinding. Requests with a non-loopback `Origin` are rejected.
- `/mcp` requires a random 256-bit bearer token, compared in constant time. Claude Code stores the token in its local configuration (`~/.claude.json`). For agents you connect yourself, it is in the file you pasted it into.
- `GET /health` returns `{ "status": "ok", "workspace": "<name>" }` without authentication and reveals no secrets.

## Diagnostics after a change

An agent often asks for the errors right after writing a file, before VS Code has noticed the change. `get_java_diagnostics` therefore waits until the change has arrived, compiles the workspace incrementally and waits for the resulting diagnostics. This typically takes about 2 seconds, or less than a second if nothing has changed.

Agents should pass the files they have edited in `changedFiles`. The tool then waits for exactly these files instead of a fixed time. It doesn't limit the result: errors that the change causes in other files are returned too. Use `filePath` to get the diagnostics of a single file.

On Linux, VS Code misses changes in nested folders that are created at once, as for a new package. The extension watches such folders itself, and tells VS Code and the Java language server about the changes.

If the result may be incomplete, for example because the build takes longer than `timeoutSeconds` (default 60), the `note` field says so.

## Running single tests

Pass `testNames` together with the `.java` file in `filePath`, for example `{"filePath": "src/test/java/com/example/CalculatorTest.java", "testNames": ["addsNumbers"]}`. Names must match the method name exactly; all overloads and all methods with that name in nested classes run.

Unlike other runs, the result includes the failure messages and stack traces. This uses the `runTests` tool built into VS Code. In versions that don't have it, the call returns an explanation instead.

## Filtering tests by tag

`run_java_tests` accepts a `tags` list, for example `["fast", "!db"]`. It runs the tests that have at least one of the listed `@Tag`s and none of those prefixed with `!`. It can be combined with `scope` and `filePath`.

- Tags work for JUnit 5 and later. Test Runner for Java ignores them for JUnit 4 and TestNG, so those tests still run.
- Test Runner for Java only reads tags from its `java.test.config` setting. The extension therefore changes `.vscode/settings.json` for the duration of the run and restores it afterwards (on the next start, if VS Code was closed during the run). `filters.tags` in your own configuration is replaced for that run.
- While a filtered run is in progress, other `run_java_tests` calls are refused. Tests you start yourself in VS Code during that time are filtered too.

## Refactoring

Agents usually rename with search and replace, which needs many steps and confuses overloads and unrelated symbols with the same name. `rename_java_symbol` and `move_java_files` use the Java language server instead and need one call.

Symbols are addressed by name: `com.acme.Foo`, `Foo.Inner`, `Foo#field` or `Foo#method(String, int)`. The package and the parameter types are only needed if the name is not unique. For local variables and parameters, the agent passes the file and line.

Both tools, as well as `apply_java_code_action`:

- compile afterwards, and return the changed files and the compile errors that are **new**, including those in other files.
- change nothing if a file has unsaved changes in VS Code, if a file outside of the workspace would change, or if the new name is taken.
- write the files directly. Your save actions, such as formatting, don't run, so the changes stay small. Use your version control to review or undo them.

Not changed are strings, comments that don't link to the symbol, and other files such as XML configuration.

Changing a method signature and extracting methods are not available, because the Java extension only offers them through dialogs.

## Quick fixes and generated code

`list_java_code_actions` returns what the light bulb in VS Code offers for a line, for example `Import 'BigDecimal' (java.math)`, `Add unimplemented methods` or `Generate Getter for 'size'`. `apply_java_code_action` applies one of them by its title. Actions that would open a dialog are left out.

To add all missing imports and remove the unused ones, `format_java_files` has the option `organizeImports`. Classes whose name exists in several packages are not imported.

## Looking up classes

`get_java_source` prevents agents from guessing the API of a library or unpacking JAR files. `java.util.List` returns an outline with all accessible members, and `java.util.List#of` the source of a member with its documentation. The result matches the versions that your project uses. Classes without attached sources are decompiled.

## Formatting

Changes that an agent writes to disk bypass VS Code's format on save. `format_java_files` formats the given files with the Java extension and saves them, so your save actions (such as organizing imports) run as well. Files are left alone if they have unsaved changes in VS Code.

If other extensions can format Java files as well, such as clang-format, set `editor.defaultFormatter` to `redhat.java` for Java and enable `editor.formatOnSave`. VS Code does not let extensions choose the formatter, so without format on save, any of them could be used.

The agent is told about the tool and decides when to call it. To have files formatted every time, add an instruction to your project's `CLAUDE.md` or `AGENTS.md`, for example: "After editing Java files, run `format_java_files` on them."

## Cancelling a test run

A run started by `run_java_tests` is cancelled when:

- `timeoutSeconds` (default 120) expires. The call then returns `status: "timeout"` with the results so far.
- The agent cancels the call, for example when you interrupt it, or the connection drops.

VS Code can't cancel a single run before it has finished, so this cancels **all** test runs in that VS Code window, including those you started yourself.

## How test results are collected

The Test Runner for Java extension has no public API for reading results, and VS Code's `vscode.tests.testResults` is a proposed API. The extension therefore runs tests through VS Code's `testing.run.uri` / `testing.runCurrentFile` commands. Once the run finishes, these commands return its result with each test's state and location.

- **New files:** Test Runner for Java misses test classes that were created on disk while VS Code is running. If files changed since the last run contain tests that VS Code doesn't know, the extension refreshes the tests first.
- **Failure messages:** VS Code leaves the failure messages out of this result, except when [running single tests](#running-single-tests). If fresh JUnit XML reports exist (Maven Surefire `TEST-*.xml`, Gradle `test-results/**/*.xml`, configurable through `reportGlob`), their messages and shortened stack traces are added to the matching failures.
- **No results:** if VS Code returns no result, the tool falls back to `testing.runAll` and the JUnit XML reports, and says so in the `note` field.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing, installing a local build and creating releases.

## License

MIT
