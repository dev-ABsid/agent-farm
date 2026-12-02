# Agent Farm: working on this repo

For *using* the farm (status, `farm run`, meetings) follow the `agent-farm` skill in `skills/agent-farm/`.
This file is for changing the farm itself.

## Layout

- `src/`: the daemon `farmd` (TypeScript run directly by Node 22+, no build, no npm deps). Entry `src/cli.ts`.
- `ui/index.html`: the whole board in one file (CSS, markup, JS). `ui/characters.js` holds the character art,
  `ui/use-score.js` the "best backup to use" scoring (also loaded by `skills/agent-farm/scripts/status.mjs`).
- `skills/agent-farm/`: the Claude Code skill. `~/.claude/skills/agent-farm` is a symlink to it, so edit it here.
  Machine-specific notes (account names, profiles, ports) live in `~/.agent-farm/local-notes.md`, never in the repo.
- `tests/`: `node --no-warnings --test 'tests/**/*.test.ts'`.
- Logs for debugging the farm itself (`src/logging/`): `~/.agent-farm/logs/farmd-YYYY-MM-DD.jsonl` (one JSON line per event,
  kept 14 days: `run.phase`, `run.end`, `loop`, `ui.error` from the board, `note`, `farmd.crash`, …), the same lines with
  timestamps in `~/.agent-farm/farmd.log`, and the `run_history` + `notes` tables in `~/.agent-farm/farm.db` (kept for good).
  Start any farm bug hunt there. Log labels, ids, statuses and timings only, never prompt text or replies.

## Running and checking

- `node` is often not on PATH. Use the node path from `~/.local/bin/farm`.
- UI changes are live on the next page load; farmd reads `ui/` from disk on every request. **Don't restart farmd for UI work.**
- Server changes need a restart: only `skills/agent-farm/scripts/safe-restart.sh`, which refuses while runs or meetings are active.
- Before saying a UI change works:
  1. Syntax-check the inline scripts: extract every `<script>…</script>` body to a temp `.js` file and run `node --check` on it.
  2. Load `http://localhost:4800/` (live on port 4800, `?demo` for demo data), check the console has no errors, and look at a screenshot.
  3. Check all three themes: set `document.documentElement.dataset.theme` to `pitch`, `midnight`, `disco` in the page.
- `ui/index.html` is large and other sessions may have uncommitted edits in it: run `git status`/`git diff` first and make
  targeted edits; never rewrite the file wholesale. No commits or pushes unless the user asks.

## UI rules

- **Themes:** `html[data-theme]` is `pitch` (default), `midnight` or `disco`, chosen in the top-bar switcher and stored in
  `localStorage["af-theme"]`. All colours come from the tokens set per theme near the end of the `<style>` block
  (`--bg`, `--sky-1..4`, `--panel`, `--line`, `--line-2`, `--text`, `--muted`, `--dim`, surfaces `--s1..--s4`, `--dot`,
  `--cardbg`, `--edge`, provider colours `--claude` etc., usage `--use5h/--useWk/--use80/--use90`, room accents, `--sign`).
  New UI uses these tokens; don't add hex colours outside the theme blocks.
- **Fonts:** `--fun` = Chakra Petch (headings, names, big numbers), `--font` = Atkinson Hyperlegible Next (body),
  `--mono` = Atkinson Hyperlegible Mono (times, numbers in text).
- **Times:** 12-hour (`hhmm`/`hhmmss`). Reset times show as a clock time under 20h, a weekday under ~6.5 days, otherwise a date.

## Design decisions to keep (agreed with the user)

- **Power Grid main card** is a battery bank: Weekly · 5h · Fable (scoped) from left to right, with an animated bus.
- **Batteries fill with USAGE** (lit cells = used, from the bottom / from the left), not with what's left.
- **Backup cells** are mini batteries: label + % on the left, reset time on the right. No blinking cells; only a subtle
  right-to-left light sweep.
- **Main battery card:** no blinking or breathing cells (not even above 90%); only the slow scan and bus animations.
  No "Backup cells feeding in" row. Header summary and headroom line stay one short line each, full text in the hover title.
- Meeting **Dissent** under a final plan is amber-labelled white text, not red: objections are normal votes, not errors.
- **Best backup:** only one small outlined "★ best" tag on a single backup cell. No ranking panel, no #2/#3 badges.
  The score lives in `ui/use-score.js` so the board and `status.mjs` always agree.
- Reset times are bold, white, 12.5px, and turn orange under one hour.
- Meeting chat: no participant strip and no meeting tabs in the header (`#chat-seats`, `#chat-mlist` hidden), agent messages preview 5 lines before
  "view more", the composer is one row (message box, recipient, ⚡ interrupt toggle, Send), and the meeting status is a thin
  progress line plus one row: round/phase text and icon-only controls (⏸ ✓ ■, labels in the tooltip).
- **Worker species (8, 4 per row):** Lantern, Jelly, Axolotl, Bunny, Crab, Snail, Mug, Cloud. The user dropped Rocket,
  Cactus, Comet, Gem and Moth, and the earlier round set. Each has a distinct silhouette; the new ones use the Lantern's
  lit look (gradient, rim light, glow). The old round bodies live on only as `BOSS_BASES` for the themed bosses.
- **Boss Room:** the 4 most recently active open chats always stay (`BOSS_ROOM_KEEP`); any other boss, and every closed
  chat, goes to the sleep pods after 10 minutes idle (`BOSS_DOCK_AFTER`).
- Hovering a worker makes its boss react (card glows in the team colour, the boss hops once, a spotlight under the chair; same glow on a sleeping boss's pod). No connecting line: the user found lines too busy with several agents working.
- Boss Room header counts `working · idle · asleep`, not "awake" (idle sessions still sit in the room).
- Boss cards show tool activity in plain English (`humanTool`); the raw command is in the hover title.
- No "AGENT CITY / N projects" heading on the board. The top-left label reads "multi-agent city · V1". The logo is the
  barn-with-skyline mark (also the favicon, inline SVG).
