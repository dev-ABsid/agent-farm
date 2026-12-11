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
- **Model limits on Claude backup cells:** a scoped weekly limit (e.g. Fable) gets its own third row under 5h and Week. It is not used for the "★ best" score.
- **Send a boss home:** hovering a boss seat or a boss sleep pod shows a small door (top right); clicking it swings the door open, the boss shrinks out through it, and farmd removes the boss and its finished workers (`POST /api/bosses/:key/dismiss`). Running farm runs stay. farmd drops that chat's stray events until the user types in it again (or 12 h pass), so it does not pop straight back. No confirm step: the user wanted one click.
- **Watchtower** is the second building (top-bar switch `Farm | Watchtower`, key `B`, `html[data-building]`). The main building is unchanged; the sky, Power Grid and sidebar stay. Watchers are free scripts in farmd (`src/watch/`: GitHub notifications every 5 min, stale PRs hourly, a janitor watching both), every `gh` call read-only (`assertReadOnly`), never marks anything read. Mentions and review requests **wake an agent automatically** (the user chose script-woken, not click): one text-only run (`room: "watchtower"`, no boss, no tools) that writes a summary and a draft; nothing is posted. First run makes cards only for the last 24 h and wakes nobody; one card per thread and kind; a mention needs `@login` in the comment; 20 wakes/day. Comment text stays in memory, never in `~/.agent-farm/watch/state.json` or logs. Design by Opus (`.farm/watchtower/design/`): dark lighthouse that lights amber/red only when needed, grey `SCRIPT` clerks vs coloured agents riding up from the on-call bench, the Dock of cards. UI in `ui/watchtower.js` + `ui/watchtower.css`, token `--watch`.
- **Slack watcher** (`src/watch/slack.ts`, user decision 2026-12-09): farmd cannot call the claude.ai Slack connector, so each check is one Haiku run (`slackTools`: only the read tools; argv passes `--tools ""`, allows those and denies every Slack write tool). It finds @mentions, DMs/group DMs and replies in threads the user is in (`with:<@me> is:thread`), returns JSON, and the engine makes one card per conversation (later messages join the unread card). Checks come at random gaps: 10–15 min in the Pakistan day (08:00–23:00), 15–20 min at night, in their own lane so GitHub checks never wait. First check: last 24 h, no wakes. Mentions and DMs auto-wake `slackWakeSeat` (sonnet on claude:default; claude:ir has no Slack connector). Message text lives only in memory (`slackMem`); card titles are "<sender> in <channel>". The Slack floor's tag says AGENT, not SCRIPT, because it costs quota.
- **Dock read marks:** each card has its own read mark (`readAt`; Open, Mark read, Mark all read; an agent's result makes it unread again). Opening the Watchtower clears only the switch badge (`seenAt`), never the cards. Tabs Unread · Read · All (Unread by default, remembered), 12 cards a page, a source icon per card (GitHub now, Slack ready).
- **Watchtower courier** (`ui/courier.js`): Watchtower Lane runs along the bottom of the farm (the vertical roads end on it, it leaves on the right with a WATCHTOWER LN sign). When cards arrive that changed since you last opened the Watchtower, a courier rides in along it and leaves one cute letter per card at the Boss Room door, 3 at most then "+N"; hover shows who/what, click opens that card. No ride on page load or with reduced motion; letters go when you open the Watchtower.
- **Farm browser** (`src/web/`, `farm browser show|hide|status`): one long-lived Brave with its own profile (`~/.config/brave-agent-farm`, CDP 127.0.0.1:9333, hidden on Xvfb) that meeting and Moonshot agents use through the `farmweb` MCP tools `browser_search` (Google/Bing, seats alternate) and `browser_open`. The user wanted every agent to have it and one persistent session so they can log in once (e.g. YouTube); `farm browser show` opens a visible window for that. One tab per agent per session (owner `mtg:<id>:<seat>` / `idea:<id>:<seat>` / `run:<id>`), revoked and closed when the meeting finalizes/ends or the Moonshot session finishes/cancels; a janitor and a startup sweep close leftovers; tabs the user opened are never touched. Read-only (no clicks, typing or forms), local and private addresses blocked, tokens per run. Per CLI: Claude `--mcp-config`, codex `-c mcp_servers.farmweb…` with approve, agy via its MCP config + `--settings` allow rule (not in plan/text mode), Cursor via a farm workspace `.cursor/mcp.json` + token file + `--approve-mcps` with the user's other servers disabled for that workspace. Tools are named browser_* because codex already has a built-in `web_search`. Antigravity chat-only (text) runs that have the browser leave plan mode (plan mode cannot call tools) and get a chat-only instruction instead. Each agent gets 40 browser calls per session (agents like Grok and DeepSeek otherwise made 90+); the farm records every page an agent opens and adds "Pages read in the browser" to Moonshot and meeting outcomes, so sources survive agents that ignore the reply format. YouTube pages come back with description, comments and the transcript; the farm clicks "Show transcript" itself (agents stay read-only). Search tries the agent's engine, then the other of Google/Bing, then DuckDuckGo's HTML page when one finds nothing; a captcha stops the search and holds the work instead (see Captchas; heavy testing got both Google and Bing captchas on 2026-12-06). Only real content pages are recorded as read (no search pages, login walls or bot checks). Logs and the board never show search words. Plan reviewed with GPT Sol (`.farm/browser/PLAN.md`).
- **Captchas hold the work** (`src/captcha/`, user decision 2026-12-08): an agent that meets a captcha or bot check stops instead of working around it (the deepseek-in-a-meeting case: redlib mirrors, r.jina.ai). The farm browser detects them (`isBotCheck`, search `blocked`) and answers the agent with `CAPTCHA HOLD`; every agent with tools or the browser gets `CAPTCHA_NOTE` and reports one with `[[captcha: <url>]]`. One captcha per site, owners join it: meetings go `on_hold` (hold digest to the boss), Moonshot steps and loop turns wait at a gate (`metBy`/`gate`), plain runs just end. The boss is told by `farm meeting watch` / `farm wait` (exit 3); the user also gets a desktop notification (gdbus) and a Waiting on you card (`ui/needs.js`: Open to solve restarts the farm browser visible on the page, Solved hides it and releases everyone). No engine fallback while a captcha is open. Unsolved captchas expire after 2 h. A worker whose run a captcha holds stays on its room's floor as "needs you!" (not sent to the pods although its turn ended); its sidebar card and drawer show Open browser to solve · Solved (user decision 2026-12-09: put it on hold, not stopped).
- **Talk to working agents** (`src/runs/agents.ts`, `farm say|pause|resume`, `POST /api/agents/:id/message|pause|resume`; user decision 2026-12-11: a boss chat had to cancel a loop and lose its half-done work because it could not message or pause it). Loops queue messages for the next turn or `--now` end the turn without stopping (`interrupt`, never `cancel`); a pause waits between turns and `--now` cuts the turn (a pause-cut turn is not counted). Plain runs resume their provider session as a follow-up run ("· follow-up" label). Claude runs outside `--mode text` now keep their session on disk; never SIGSTOP. The drawer has a message box and Pause/Resume; messages are never logged.
- **Moonshot** replaced Development 2 (room id `moonshot`, accent `--moon`, rocket icon; the user first chose "Think Tank" but voice mode kept mishearing it). Idea sessions (`src/ideas/`) run scout → collide → champion → shortlist with no group vote: the user's tests showed meetings drop the crazy-but-right ideas. The shortlist is 3 solid, 3 wild and 1 **long shot** (not "moonshot", to avoid clashing with the room name). Wild cards are protected (one per agent, all different); agents search with their own tools, and the boss's `places` are suggestions, never limits. The room header is one compact chip (ideas · phase · a single row of notes); the document opens in a modal (`ui/moonshot.js`). When Development is full, workers overflow into Moonshot.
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
