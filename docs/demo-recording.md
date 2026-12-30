# Recording the demo

The project in [`demo`](../demo) is for the recording at the top of the README. An agent looks for a bug with a breakpoint, checks its idea in the stopped program, fixes the code while the program is running, and the test passes in the same session.

The `demo` folder has no hints about the bug, because the agent could read them. Keep it that way.

**The bug:** `Checkout.total` compares two `Integer` objects with `==`. This works for small numbers, which Java caches, but not for the category 1042. So the promotion for tea (category 12) is applied, and the one for coffee is not.

## Preparation

1. Copy the project out of this repository, so that the agent finds neither these instructions nor the Git history:

   ```bash
   cp -r demo ~/checkout-demo && code ~/checkout-demo
   ```

2. Wait until the Java extension has imported the project.
3. Start Claude Code in the integrated terminal and check with `/mcp` that `vscode-java` is connected.
4. Open `Checkout.java` on the left and the terminal on the right. Close other panels and notifications, hide the minimap, and zoom in until the text is readable at a width of 900 pixels.
5. Do a trial run and allow the tools when Claude Code asks, so that no questions appear in the recording. Then restore the code and start a new conversation with `/clear`:

   ```bash
   cp demo/src/main/java/shop/Checkout.java ~/checkout-demo/src/main/java/shop/
   ```

## Prompt

> CheckoutTest.appliesPromotions fails. Debug it: set a breakpoint at the end of the loop in Checkout.total and look at the price of each item. When you see a wrong one, inspect the state there and test your idea with expressions before you change anything. Then fix the code in the running program, go through the loop again, and let the test finish.

## What happens

| Step | What the viewer should notice |
| --- | --- |
| `start_java_debugging` with a breakpoint at `total += price` | VS Code stops in the loop. Tea costs 900, so its promotion was applied |
| `continue_java_debugging` with `count: 2` | One call goes through the other items: Cup 500, Coffee 2000. Coffee should cost 1600 |
| `get_java_debug_state` with expressions | Both categories are 1042, but `==` is `false` and `equals` is `true` |
| The agent edits `Checkout.java` | One changed line |
| `continue_java_debugging` with `changedFiles` and `count: 3` | The method starts again with the new code: 900, 500, 1600 |
| `continue_java_debugging` | `testResult: passed` |

Agents don't always take the same steps. If it takes a detour, restore the code and record again. Cut or speed up waiting times, but don't change what the tools return. The recording should not be longer than 40 seconds.

## Turning the recording into a GIF

```bash
ffmpeg -i recording.mp4 -vf "fps=10,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none" docs/demo.gif
```

Keep it below about 5 MB, and add it below the first heading of the README:

```markdown
![An agent finds a bug with a breakpoint and fixes it in the running program](docs/demo.gif)
```

The Marketplace loads the image from GitHub, so push it before publishing. `demo` and `docs` are not part of the extension package.
