<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Sending the pilot a screenshot every turn

Measured 2026-12-19 on Henri's MacBook Pro (M5 Max, 128 GB), Max tier,
Qwen4-35B-A3B UD-Q4_K_XL + mmproj, `maxImageTokens` 2048, with
`eval/live/run.ts`: 8 real tasks, 3 tries per mode.

Modes: **text** (no screenshots), **look** (screenshot only when the pilot asks;
today's default), **always** (Settings › General › "Show the model the screen
every step", `alwaysSendScreen`; only the newest screenshot is kept in the prompt).

## Result

Every turn costs about 3× more with a screenshot. It only helps when the answer
is in the pixels but not in the accessibility tree. Keep it off by default.

| | text | look (today) | always |
|---|---|---|---|
| Tasks passed | 15/24 | 21/24 | 24/24 |
| Median time per pilot turn | 481 ms | 588 ms | 1,729 ms |
| Median prefill per turn | 178 ms | 246 ms | 1,378 ms |
| Median prompt / evaluated tokens per turn | 2,474 / 115 | 2,747 / 329 | 3,094 / 1,551 |
| Mean turns per task | 7.6 | 3.5 | 2.9 |
| Median task time | 5.5 s | 3.8 s | 8.1 s |
| Ordinary app tasks passed / median time | 14/15, 5.6 s | 15/15, 6.0 s | 15/15, 10.4 s |
| Picture-only tasks passed / median time | 1/9, 5.4 s | 6/9, 2.4 s | 9/9, 1.8 s |

Screen capture itself is ~70–80 ms. Nearly all of the extra ~1.1 s per turn is
the model prefilling the image (≈1,200 more evaluated tokens per turn: the image
changes every turn, so the prompt cache can't reuse it).

| Task | text | look | always |
|---|---|---|---|
| Type in TextEdit | 3/3, 4.4 s | 3/3, 6.0 s | 3/3, 11.8 s |
| Calculator 1234×56 | 2/3, 13.5 s | 3/3, 17.3 s | 3/3, 9.1 s |
| New Finder folder | 3/3, 5.2 s | 3/3, 4.5 s | 3/3, 10.4 s |
| Read appearance in System Settings | 3/3, 8.4 s | 3/3, 8.4 s | 3/3, 11.6 s |
| Fill in a web form | 3/3, 3.5 s | 3/3, 3.2 s | 3/3, 8.1 s |
| Read a code drawn on a canvas | 0/3 | **0/3** | 3/3, 1.8 s |
| Click a drawn green circle | 0/3 | 3/3, 3.0 s | 3/3, 4.1 s |
| Name a square's colour | 1/3, 21.3 s | 3/3, 2.4 s | 3/3, 1.8 s |

## The one failure that matters

In look mode the pilot failed the canvas door code every time: it never used
`look` and answered "Today's door code is 1", made up from the tree. In the other
two picture tasks it did look and passed. Next step worth trying: attach a
screenshot automatically when the tree doesn't seem to hold what the request asks
about (e.g. a question about the screen whose answer isn't in any label/value),
instead of on every turn. Not built yet.

## Caveats

- 3 tries per task; the picture tasks are simple local Safari pages. Calculator
  times vary a lot.
- Only the Max tier was measured. Compact uses `maxImageTokens` 768 (smaller
  images) but a slower machine; the setting is off by default, so Compact is
  unchanged unless the user turns it on.
- Speculative first turns (started while the user is still speaking) can't be
  reused in always mode, since the screenshot differs between the two calls.
- The first full run's cleanup could leave leftovers that pass TextEdit, Finder
  and web-form tries falsely; those three were rerun after fixing cleanup, and
  the tables use the rerun. Those cleanup fixes are in `eval/live/run.ts`.
- Run with `WAYWARD_LLAMA_DIR` pointing at Wayward.app's bundled llama.cpp and a
  scratch `WAYWARD_DATA_DIR`.
