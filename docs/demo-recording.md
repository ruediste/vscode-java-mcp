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

## Cutting the pauses

While the agent thinks, only the spinner moves. These commands find such pauses in `recording.webm`, keep the first 1.5 seconds of each so that viewers can read what has just appeared, and cut the rest. Set `end` to the second at which the video should end, for example shortly after `testResult: passed`.

```bash
end=54
cuts=$(ffmpeg -hide_banner -t $end -i recording.webm -vf "scale=960:-1,freezedetect=n=0.001:d=1.5" -f null - 2>&1 | awk -F': ' '
  /freeze_start/ { start = $2 }
  /freeze_end/ && $2 - start > 1.75 { printf "+between(t,%.2f,%.2f)", start + 1.5, $2 - 0.25 }')
ffmpeg -t $end -i recording.webm -vf "select='not(0$cuts)',setpts=N/30/TB" -r 30 -an -crf 18 -pix_fmt yuv420p recording.mp4
```

- The commands expect a recording with 30 frames per second. Otherwise, replace both `30`s in the last line.
- If the result is too long or too fast to read, change the `1.5` in both places, and `1.75` to 0.25 more than that.
- If pauses remain, for example because the spinner is larger, increase `n=0.001`. If steps are missing, decrease it.

Watch the result once and check that every step in the table above is still there.

## Turning the recording into an animated WebP

```bash
ffmpeg -i recording.mp4 -vf "fps=10,scale=1200:-1:flags=lanczos" -c:v libwebp_anim -lossless 0 -q:v 75 -compression_level 6 -loop 0 docs/demo.webp
```

This takes a few minutes. The README shows the file below its first heading:

```markdown
![An agent finds a bug with a breakpoint and fixes it in the running program](docs/demo.webp)
```

The Marketplace loads the image from GitHub, so push it before publishing. `demo` and `docs` are not part of the extension package.

If the image doesn't work somewhere, use a GIF. It is larger and less sharp, but supported everywhere:

```bash
ffmpeg -i recording.mp4 -vf "fps=10,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none" docs/demo.gif
```
