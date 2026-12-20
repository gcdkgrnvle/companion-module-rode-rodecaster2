# Handover: RØDECaster Companion module

Last updated: 2026-12-13 by Claude (proposal adds the 2026-12-20 branch line)

## What it is

Lets Tony control his RØDECaster Pro II audio desk from Stream Deck through Bitfocus Companion on Linux. Buttons follow changes made on the desk itself.

## Where things stand

- Controls, individual headphone mute, the browser routing page and saved routing setups are implemented.
- The current branch is `codex/desk-api`; it adds a key-protected web interface for other apps, including full desk-state replies.
- 2026-12-13: `main` now holds both versions (merge `acd6dff`, 551 tests and the format check pass): every desk write, including the web interface, routing page, saved setups and Bluetooth mute, runs on one write queue, and pad presses use the press/release transactions. Not yet on the desk: the checkout on claude stays on `codex/desk-api` so the developer module on cachyos keeps running the tested code until a desk check.
- 2026-12-20 (Gemini, branch `gemini/fix-routing-2026-12-20`, not merged): routing cell edits, preset saves and loads wait on the shared queue and reject borrowed channels (409); routing `mixMute` writes reconcile `headphoneMutes` (560 tests pass per its own HANDOFF; not re-run here).
- Notes record this branch running as a Companion developer module on cachyos, with Stream Deck buttons using it (unverified).
- A startup repair no longer relinks a send that was borrowed again while the repair was running. The fix has a test and is on `main` (`ed9c451`) and on `codex/desk-api` (`7b41f19`, 2026-11-23). Companion on cachyos loaded it on 2026-11-23 at 05:05 (module log: initialized, desk opened, 9 strips, no error; the routing endpoint answers). No hardware test was done.
- It is not in the Companion module store. Duo, macOS and Windows support remain untested; linked routing-level changes still need hardware checks.

## Decided

- 2026-12-13, Tony: join the two module versions now.
- 2026-10-04, Tony: reproduce the paid Mix Companion controls in Bitfocus Companion for Linux (project memory).
- 2026-10-08, Tony: make the Stream Deck buttons use the desk's web interface (project memory).

## Next

1. Confirm the documented USB freeze-prevention protection is active before further desk testing; keep the read loop running.
2. Check routing setups, linked levels, returning control to the desk's physical sliders, navigation and sound-pad playback with Tony, one hardware check at a time (waits for Tony).
3. Switch the checkout to `main` (the developer module reloads from it) and check on the desk: monitor level with the encoder setting (buttons now move only when the desk reports the level), a long preset load with panic pressed in the middle, and pad press/release and bank steps after a failed write. Then delete `codex/desk-api`.
4. Prepare module-store submission after the remaining hardware checks; keep untested platforms clearly labelled.

## Where to look

- `README.md`: features, routing page, web-interface use and development setup.
- `companion/HELP.md`: controls, installation and the USB freeze hazard.
- `docs/DESIGN.md`, `src/routing.js`, `test/`: verified desk behavior, saved setups and checks.
- Project memory: `/home/tony/.claude/memory/companion-module-rodecaster-project.md`.
