<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# OpenAI Skydive: research notes

Compiled 2026-12-17 from press coverage and OpenAI posts, three days after launch. Most figures are OpenAI's own and unaudited. Where sources disagree, both are noted.

## Summary

Skydive is a computer-control mode in the ChatGPT macOS desktop app, launched **2026-12-14**. You speak or type a request; it sees the screen, moves its own cursor, clicks, types, switches apps and edits files.

## Inputs

- **Voice:** streamed into the model as audio tokens. There is no separate speech-to-text step. Cmd+D switches between voice and text.
- **Screen:** a continuous live video stream of the desktop, not per-action screenshots. The frame rate is not published.
- **macOS permissions:** Screen Recording and Accessibility. Whether it reads the AX tree or only pixels is not disclosed.

## Model

GPT‑6.1 "Terra" per the system card appendix (DataCamp, Founderz). TechCrunch implies an "Astra"-class model; The Decoder says only "GPT‑6 family". No source mentions a dedicated small model.

## Speed

- **"Over 10×"** faster than ChatGPT's earlier computer use (OpenAI).
- **17× (Default) and 26× (Fastest)** faster on response time, measured from the model recognizing new on-screen information to the click. The baseline is GPT‑6.1 Terra in the earlier computer use. TechCrunch instead says the 17× is against the existing Voice offering.
- **"300 clicks per minute"** in Fastest mode (TechCrunch).
- **OSWorld 2.1:** about 2 minutes per task instead of 11, at "similar" accuracy (no number published). The human baseline is 1.6 hours.
- **Speed settings:** Deliberate / Balanced (default) / Fast; pointer speed is adjustable.
- **Known slowdowns:** it waits on slow apps and sites, and some apps rate-limit input.

## Actions and UI

- **Actions:** pointer movement, click, type, switch apps, navigate; it can also draw circles, highlights and notes on screen.
- **Panel:** a small window at the top center of the screen, opened with Ctrl+Space. It has its own cursor, separate from the user's.
- **Stopping:** the Stop button, or Esc twice within 1 s. Moving the mouse pauses it, though the Help Center says "some actions may continue".
- **Mid-task:** new instructions are accepted, and the user's input takes priority.

## Safety and privacy

- **Two-tier monitor:** fast probes on internal activations escalate to a reasoning monitor. It can block an action before it happens.
- **Review pause:** a few seconds before sending messages or permanently deleting files.
- **System card figures** (via DataCamp):
  - 0% prohibited-action completion in auto-review tests.
  - 4,598 candidate jailbreaks were found; "critical" ones were mitigated.
  - In human red teaming, 6 of 24 findings still reproduced harm after updates.
- **Retention:** screen video and mic audio are not retained, and not used for training. When a safety check fires, a request log, a text summary of the screen and an action record are kept.

## Availability and cost

- macOS only. Windows is "soon". Pro outside the EEA, UK and Switzerland; Business Premium worldwide.
- It draws on the shared ChatGPT/Codex weekly allowance. Maximum weekly hours if the whole allowance goes to Skydive:

| Plan | Weekly hours |
|---|---|
| Pro $100 | 5 h |
| Pro $200 | 10 h |
| Pro $500 | 25 h (2.7 h in Fastest mode) |
| Business Premium | 5 h |

## What this means for Wayward

- Skydive's speed comes from three things: no screenshot round trips, audio straight into the model, and short action outputs. Wayward gets the equivalent locally through:
  - AX-first perception;
  - streaming STT with speculative prefill;
  - a grammar-constrained action language;
  - fast paths and routines.
- Skydive's weak spots are the cloud, usage caps, region locks, being closed, no memory, and pixel-first perception. These are Wayward's openings.

## Sources

- TechCrunch: https://techcrunch.com/2026/12/14/openais-skydive-offers-high-speed-voice-controlled-computer-use/
- The Decoder: https://the-decoder.com/openai-launches-skydive-to-let-chatgpt-control-computers-via-live-video/
- DataCamp: https://www.datacamp.com/blog/openai-skydive
- OpenAI Developer Community: https://community.openai.com/t/meet-skydive-use-your-computer-at-the-speed-of-thought/1431315
- Founderz: https://founderz.com/blog/openai-skydive/
- Computerworld: https://www.computerworld.com/article/4261810/chatgpts-new-skydive-computer-control-agent-raises-cost-and-privacy-concerns.html
- Local model landscape:
  - https://offstage.cloud/blog/open-weight-macos-cua-2026
  - https://arxiv.org/html/2611.35786 (GUI‑JEV)
  - https://platform.simular.ai/compare/open-source-computer-use-agents
