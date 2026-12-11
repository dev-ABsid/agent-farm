---
name: agent-farm
description: Use Agent Farm, the local multi-agent dashboard on localhost:4800 (repo ~/agent-farm, CLI `farm`). Use when the user says "agent farm", "farm", "open the farm", "show the board", "who's working / who needs me", "how much quota is left", "launch an agent on <model/account>", "farm run", "start a meeting", or wants work handed to other models or accounts (other Claude or GPT accounts, Antigravity, Cursor, Muse) and watched on the board. Starts farmd if needed, gives a compact status, launches runs and hosts meetings.
---

# Agent Farm

Agent Farm is the user's own local daemon (`farmd`, Node 22, repo `~/agent-farm`) plus a cartoon-city UI.

- **Board:** `http://localhost:4800/`. It is live on port 4800; add `?demo` for demo data.
- **Data sources:** Claude Code HTTP hooks from both Claude profiles, transcript tails for tokens, and the stdout of the agents it launches.
- **Quotas:** comes from `clausona` plus per-provider readers.
- **CLI:** `farm` (`~/.local/bin/farm` pins its own node, so it works without nvm on PATH).

**First, if `~/.agent-farm/local-notes.md` exists, read it:** this machine's account names, profiles, ports and data rules.

Scripts: `~/.claude/skills/agent-farm/scripts/`. Scratch files go in a temp folder such as `${TMPDIR:-/tmp}/agent-farm/`.

## 1. Make sure it's up, then report

```bash
S=~/.claude/skills/agent-farm/scripts
$S/ensure-farmd.sh                         # reuse :4800 or start it detached (log: ~/.agent-farm/farmd.log)
"$(grep -oE '"/[^"]*/bin/node"' ~/.local/bin/farm | tr -d '"')" $S/status.mjs   # add --all for idle subagents
```

`status.mjs` prints bosses, who is waiting on the user, busy subagents and runs, account quota (5-hour and weekly % used, reset time), the **best backup to use now** (the same pick as the ★ best badge on the board) and open meetings. Relay what matters. Lead with anything **waiting on you** (captchas first: they hold work), then low quota. Give the board link. Never paste raw `/state` JSON into the chat.

## 2. Hand work to another model or account (`farm run`)

```bash
farm run --seat sonnet-ir --task .farm/tasks/X.md [--brief .farm/briefs/Y.md] [--label X] [--summary "one line"] [--wait]
farm run --provider claude --account claude:ir --model claude-sonnet-5-5 --prompt "…" --wait
farm run --provider gpt --account gpt:default --model gpt-6.1-terra --prompt "…" --mode text --wait
farm runs   ·   farm loops   ·   farm cancel <runId | loopId>
farm say <runId | loopId> "text" [--now]   ·   farm pause <id> [--now]   ·   farm resume <id> ["text"]
```

- **Summary line:** the board shows one line on what the agent was asked to do (under CURRENT TASK). It comes from the
  task's `# Task:` line, else its first heading, else its first sentence; pass `--summary "…"` (API: `brief`) to set it.
- **Boss link:** a run started from a Claude Code chat shows under that chat's boss on the board (the CLI sends
  `CLAUDE_CODE_SESSION_ID`). Use `--boss-session <uuid>` to file it under another chat, `--bossKey` to set it exactly.

- **Long jobs: keep going until done.** GPT models often end a turn early and say "not complete". Add a done
  condition and the farm sends "continue, you are not done" into the **same session** (`codex exec resume`,
  `claude --resume`, agy `--conversation`, cursor `--resume`) until it is met:
  ```bash
  farm run --seat gpt-terra --task X.md --until "PHASE B COMPLETE" --done-file PHASEB_NOTES.md \
           --max-turns 12 --stop-at-quota 65 --timeoutMs 3600000 --wait
  ```
  Done = `--until` text in `--done-file` (or in the final message without a file), and/or `--done-cmd "npm test"`
  exits 0. `--max-turns` defaults to 8. `--stop-at-quota N` stops when the account's 5h or weekly use reaches N%,
  checked before each turn and every 2 minutes during one. The loop never switches account unless
  `--allow-fallback`. Each turn still has the normal `--timeoutMs` (10 min default); a timed-out turn is continued.
  The board shows "turn 3/12 · waiting for … · quota %" and the stop reason (done / quota / turn-limit / error /
  cancelled). Don't write your own restart loops for this. With a `--done-file` (and no `--done-cmd`) the farm also
  checks the file during a turn: once it holds the marker, the agent gets 2 minutes to finish, then the farm ends the
  turn and the loop stops as done.
- **Talk to a working agent: don't cancel and start over.** `farm cancel` kills the session and the half-done work; to
  steer, pause or redirect an agent use these instead (the farm resumes the same provider session, nothing is lost):
  - `farm say <id> "text"`: a **loop** gets it at the start of its next turn ("Message from the user: …", several
    together, in order); a **plain run** gets it as a follow-up run when it ends. `--now` ends the current turn first
    (a loop carries on at once in the same session and the turn still counts; a plain run is stopped and a follow-up run
    resumes it; the reply prints the follow-up id: `farm wait <that id>`). A **finished** run (or a stopped loop) gets a
    follow-up run in its session with the same account, model, cwd, mode, boss and label "… · follow-up".
  - `farm pause <id>`: a loop finishes its turn, then waits (board: ⏸ paused, no new turn, no turn used up);
    `--now` interrupts the turn first. A plain run is always interrupted, its session kept.
    `farm resume <id> ["text"]` carries on in the same session (a plain run: a follow-up run, "You were paused; carry on
    where you stopped."); the optional text goes with it. No SIGSTOP: the session is interrupted and resumed.
  - `<id>` is a run id or a loop id (a loop's turn id works too). Claude chat-only runs (`--mode text`), Muse and other agents that
    can't resume answer "this agent can't take messages; start a new run". Say so to the user; don't cancel and respawn.
  - The board's agent drawer has the same: a message box with Send / Send now and Pause / Resume.
- **Waiting:** `farm wait <run-, loop- or idea- id>` (also what `--wait` does). It returns early with **exit 3** and a
  `CAPTCHA HOLD` message when a captcha puts the work on hold (section 3d). Run it in the background and tell the user
  as soon as it returns.

- **Seats** (`curl -s localhost:4800/api/seats`) include:

  | Seat | Model |
  |---|---|
  | `sonnet`, `opus`, `haiku` | Claude, `claude:default` |
  | `sonnet-ir` | Claude, second profile |
  | `gpt-luna`, `gpt-terra`, `gpt-sol` | GPT, `gpt:default` |
  | `gpt-ir-*` | GPT, second account |
  | `hydrogen`, `flash` | Antigravity AGY |
  | `hydrogen2`, `flash2` | Antigravity AGY2 |
  | `deepseek`, `deepseek-low` | Cursor |
  | `terra`, `luna`, `sol` | Mirai (API gateway) |
  | `muse` | Meta Muse (web agent, research only) |

  Mirai is text-only.
- **Who picks the team:** the user chooses models and accounts. If they name an account, pass `--account` explicitly. Check its quota in `status.mjs` first and warn if it is low.
- **Modes:** `--mode tools` (the default) lets the agent edit files in `cwd`, run commands and search the web (Claude
  included). `--mode research` is the same but never flagged as "spinning" for searching a lot; `--mode read` is read-only;
  `--mode text` (no tools) for reviews and questions. Any other mode is refused.
- **Effort:** `--effort low|medium|high|xhigh|max`. Claude gets `--effort`, GPT/Codex `model_reasoning_effort`; for
  Antigravity and Cursor the farm switches to the model's effort variant (`gemini-4-hydrogen-high`,
  `deepseek-v41-flash-1017-max`; max steps down to xhigh/high). A model without effort variants is refused with what it offers.
- **Effort via the raw CLIs** (only when you need flags `farm run` doesn't expose):
  - Claude: `env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_MESSAGING_TOKEN -u CLAUDE_CODE_CHILD_SESSION CLAUDE_CONFIG_DIR=<profile dir> claude -p "<prompt>" --model … --effort high --permission-mode acceptEdits --allowedTools "…"`. Put the prompt **before** `--allowedTools`, or the flag swallows it. Allow `Bash(node:*)` and put node on PATH so test commands aren't blocked.
  - Codex: `codex exec -m gpt-6.1-terra -c model_reasoning_effort=medium -s workspace-write -C <repo>`. Its sandbox cannot bind sockets, so run HTTP tests yourself afterwards.
- **Brief properly:** give builders a task file with what they own (files), the fixes, the tests and the definition of done, and ask for a short handoff note. Parallel builders must own separate files.
- **Verify:** review the diff and run the tests yourself before reporting success.

## 3. Host a meeting (it runs itself and ends in one document)

The user brings a problem and picks the agents; they argue freely, read the code, run tests, and the meeting ends in
**one document**: `<cwd>/.farm/meetings/<id>/outcome.md`. You (the boss) only draft that document when asked.

```json
{ "title": "…", "outcome": "fix | solution | plan | decision",
  "agenda": "problem, success criteria, constraints (e.g. keep tests small)",
  "evidenceFiles": ["src/…"],                      // pointers: participants read the repo themselves
  "participants": [{ "alias": "haiku", "role": "simplicity" }, { "alias": "deepseek-low", "role": "edge cases" }],
  "testers": ["haiku"],                             // tool-capable seats only (not mirai/muse)
  "rounds": [40], "checkpointEvery": 10,           // chat messages only; tests/notes don't count
  "fallbackDrafter": "sonnet-ir",                   // default; false = wait for the boss
  "draftTimeoutMs": 600000, "maxRevisions": 3, "cwd": "/abs/project" }
```

```bash
farm meeting start meeting.json
farm meeting watch <id> --after <seq>     # run in the background; returns at each digest
farm meeting propose <id> <document.md>   # answer a DRAFT NEEDED digest (v1 and every revision)
farm meeting say|hold|resume|end <id> …   ·   farm meeting show <id> [--last N]   ·   farm meeting list
```

Flow (automatic): first takes → open discussion (participants read the repo **read-only** in a sandbox, request
`[[test: …]]`, end a message with `[ready]` when converged) → all ready or budget used → final positions →
**DRAFT NEEDED** digest → you write the document (Outcome · Why with #refs and test results · Alternatives rejected ·
Risks/open questions · for a fix: the change and how it is verified) and `propose` it → everyone votes AGREE/OBJECT →
objections come back as a new DRAFT NEEDED (address each one) → after `maxRevisions` it finalizes with dissent recorded.
If you don't answer before the deadline, the fallback drafter writes it. A failed vote turn counts as **no vote**, not dissent.

- Testers run in a `git worktree` (current uncommitted state, no ignored files like `.env`) inside a bwrap sandbox with a
  4 GB memory cap; they appear in the **Testing Lab**. The worktree is removed when the meeting ends.
- Prompts are a light charter (no word limits); only runaway output over ~3,000 words is cut.
- Laptop suspend freezes meetings; turns that fail across a suspend show as failed/no vote.

### Muse (Meta's muse.ai web agent)

- Seat/provider `muse`: research and small tasks, **text-only** (it can't see local files; never a tester).
  `farm run --provider muse --mode text --prompt "…" --wait`.
- Each request uses its own Muse side chat ("Agent Farm · <label>"), archived afterwards. A reply like "I'm researching,
  I'll bring back a report" is treated as a status note: the farm keeps waiting (up to 8 quiet minutes) for the real
  answer. Muse runs default to a 30-minute timeout.
- Login lives in `~/.config/muse-cli/cookies.txt` (copied from Firefox, profile in `~/.config/mozilla/firefox`). On
  "muse login expired", ask the user to sign in at muse.ai in Firefox, then re-export the `muse.ai` cookies from that
  profile's `cookies.sqlite` (only `muse.ai` rows, file mode 600).
- Its VM sleeps when idle (gateway 502); the wrapper wakes it and retries once.
- Usage (weekly % + token pack) comes from the muse.ai settings server action; its id is `usageAction` on the `muse`
  entry in `~/.agent-farm/accounts.json`. When the card says "usage action changed (HTTP 409)", muse.ai has shipped a
  new build and the id changed (runs still work). Fix it without the user:
  1. With muse-cli's Python (`~/.local/share/uv/tools/muse-cli/bin/python`, it has `curl_cffi`), GET
     `https://muse.ai/settings` with the cookies from `~/.config/muse-cli/cookies.txt` (`impersonate='firefox'`), then
     download its `/_next/static/immutable/chunks/*.js` and the chunk files those name (the settings code loads lazily).
  2. Search them for `fetchSubscriptionAction`: the 42-character hex string just before that name is the new id.
  3. Test it: `<that python> -I ~/agent-farm/src/usage/muse-usage.py <id>` must print `"ok": true`.
  4. Replace `usageAction` in `accounts.json`. farmd rereads the file on each usage check, so no restart is needed.
  Never print the cookies. Fallback: the user copies the `next-action` header of the POST to `/settings` from the
  network tab in muse.ai Settings.
- Muse sees the user's Muse Mail/tasks and sends everything to Meta: never route confidential or regulated data to it.
- **Coding in Muse's VM:** `farm run --provider muse --mode tools --task X.md --timeoutMs 1800000 --wait` packs the
  project (tracked + untracked, no ignored files, no `.env*`/keys/`node_modules`, ≤ 2 MB per file, ≤ 25 MB archive),
  uploads it to `/home/hatch/agent-farm-jobs/<run>` on Muse's VM, Muse edits and runs the tests there, and the farm
  downloads `result.patch` + `summary.md` to `<cwd>/.farm/muse-runs/<run>/` and checks it applies. **Never applied
  automatically**: review it, then `git apply <patch>`. Projects under `codeDenyPaths` (list them on the `muse` entry in `accounts.json`)
  are refused. Code goes to Meta: only use it on projects the user has cleared for that.

## 3b. Moonshot room (idea sessions: use this, not a meeting, when the user wants new ideas)

Meetings converge on the safe answer; the Moonshot room is built to diverge. In a test on four problems (2026-12-04) it
beat the meeting room on novelty every time, and almost none of the "crazy but right" ideas survived a meeting.

```json
{ "title": "Bring people back to the library",
  "problem": "the problem in a few lines, with any hard constraints",
  "participants": ["hydrogen", "deepseek", "sonnet-ir", { "alias": "opus-ir", "effort": "medium" }, { "alias": "gpt-terra", "effort": "medium" }],
  "places": ["library trade journals", "Reddit r/Libraries"],   // optional suggestions, never a limit
  "web": true, "collideRounds": 2, "writer": "sonnet-ir", "cwd": "/abs/project" }
```

```bash
farm idea start session.json [--wait]   ·   farm idea list   ·   farm idea show <id> [--doc]   ·   farm idea wait <id>   ·   farm idea cancel <id>
```

Flow (automatic): **scout** (each agent searches alone with its own tools, reads real pages, uses the suggested places
only as extras, notes sites it could not open, turns sparks into ideas through its own lens) → **collide** ×N (two random
ideas from others, combine or mutate, no criticism; if everyone cited the same sites, round 1 must search elsewhere first)
→ **champion** (2 best bets + 3 ranked wild cards each; every agent ends up with a different wild card) → **shortlist**
(one writer: 3 solid, 3 wild, 1 long shot with sources and a test for this week; every other idea gets a reason).
Wild cards skip any vote. Output: `<cwd>/.farm/ideas/<id>/outcome.md` (Shortlist · Wild cards · Graveyard · Sources by
agent · Best bets). The agents sit in the **Moonshot** room; its header shows ideas and phase, click it for the document.
The user picks the team. A session of 5 agents is about 16 runs and 5–15 minutes.

## 3b2. Farm browser (meeting and Moonshot agents)

Agents in meetings and Moonshot sessions get a real browser as two tools, `browser_search` (Google or Bing) and
`browser_open` (reads any public page, including Reddit and YouTube), on top of their own web search. It is one shared
Brave with its own profile, so logins persist: `farm browser show` opens it visibly to log in (only when no agent tab is
open), `farm browser hide` hides it again, `farm browser status` shows tabs and memory. Each agent keeps one tab for the
session; tabs close when the meeting ends or the session finishes. Pass `"browser": false` in a meeting or idea config
for anything that touches SmileShape case data. Plain `farm run` can opt in with `"browser": true` in the API body.

## 3d. Captchas: hold the work, ask the user

Any farm agent that meets a captcha or bot check (in the farm browser, or with its own tools during development,
testing, a meeting or Moonshot) stops instead of working around it. The farm browser detects them itself; every other
agent is told to end its turn with `[[captcha: <url>]]`. The farm then holds the work and tells you, the host:

| Work | Hold | How you hear about it | After it is solved |
|---|---|---|---|
| meeting | `on_hold` with a captcha reason | `farm meeting watch` returns a HOLD digest | resumes by itself, agents are told to carry on |
| Moonshot | next steps wait; that seat's step re-runs | `farm wait <idea-id>` exits 3 | carries on by itself |
| loop (`--until`) | no next turn | `farm wait <loop-id>` exits 3 | next turn says "carry on"; the held turn doesn't count |
| plain run | the run ends | `farm wait <run-id>` exits 3 | re-run it yourself |

**When you see a captcha hold, tell the user straight away** (site, what is held) and ask them to solve it: board →
Waiting on you → **Open to solve** (restarts the farm browser visible on that page), then **Solved**. Same from the CLI:
`farm captcha list`, `farm captcha open <id>`, `farm captcha solved <id>`. Never mark one solved yourself. The user also
gets a desktop notification. One captcha per site: every agent that meets it joins it. Unsolved captchas expire after
2 hours and the held work goes on without that site.

## 3c. Watchtower (always-on watchers, no boss)

The second building (top-bar `Farm | Watchtower`, key `B`). Free scripts check GitHub (notifications every 5 min, your
stale PRs hourly) and make cards. **Slack** (mentions, DMs and group DMs, replies in threads you are in) is checked by one
small read-only Haiku run on `claude:default` (the profile with the claude.ai Slack connector), every 10–15 min in the
Pakistan day (08:00–23:00) and 15–20 min at night, at random; Slack wakes use `sonnet` (same profile). Slack cards
never hold message text on disk; mentions and review requests wake one text-only agent (default `sonnet-ir`, low) that
writes a summary and a draft reply. Nothing is posted or marked read. API: `GET /api/watch`, `POST /api/watch/check`,
`POST /api/watch/cards/:id/wake|dismiss|sent`. Settings in `~/.agent-farm/watch/config.json` (`enabled`, `githubEveryMs`,
`staleAfterHours`, `wakeCap`, `agentSeat`, `autoWake`).

## 4. Hooks, usage, restart

- `farm hooks status|install|uninstall [account]` manages hooks in every clausona Claude profile (e.g. `~/.claude` and a second `CLAUDE_CONFIG_DIR`).
- `curl -s -X POST -H 'content-type: application/json' localhost:4800/api/usage/refresh -d '{}'` forces a quota refresh. The normal interval is 5 minutes.
- Turn an account off or on: `POST /api/accounts/<id>/enabled {"enabled":false}`.
- **Restart only with** `$S/safe-restart.sh`. Runs and meetings live in farmd's memory, so it refuses while any are active. Claude sessions are unaffected by a restart: their hooks just fail fast meanwhile.
- UI edits (`ui/index.html`) are live on the next page load without a restart. Server code changes need a restart.
- Changing the farm's own code or UI: follow `~/agent-farm/CLAUDE.md` (how to check UI changes, theme tokens, design decisions to keep).

## 5. Logs, run history and friction notes

- `farm history [--limit N] [--failed]`: finished runs (seat, status, duration, why it stopped). Kept across restarts.
- `farm note "what went wrong"`: when the user complains about the farm ("quota looks wrong", "board froze"), save it as a
  note right away, then carry on. `farm notes` lists them.
- Debugging the farm: read `~/.agent-farm/logs/farmd-<today>.jsonl` (run phases and ends, loops, board JS errors as
  `ui.error`, crashes) before guessing.

## Gotchas

- **Hook endpoint rule:** `/hooks/*` rejects any request with an `Origin` header or a non-JSON body. This blocks web pages from planting fake agents. To test with curl, send `-H 'content-type: application/json'` and no Origin header.
- A new session appears at its first prompt, not at start. HTTP `SessionStart` hooks never fire.
- **Ports:** for a throwaway test instance use `FARM_HOME=/tmp/agent-farm-test/home FARM_PORT=4820`, with `{"accounts":[]}` in its `accounts.json` so it doesn't poll every provider.
- `node` is not on PATH in plain shells. Use `farm`, or the node path from `~/.local/bin/farm`.
- Tests: `cd ~/agent-farm && <node> --no-warnings --test 'tests/**/*.test.ts'`.
- No git commits or pushes in `~/agent-farm` unless the user asks.
