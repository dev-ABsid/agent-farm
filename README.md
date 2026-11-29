# Agent Farm

A local dashboard for coding agents. Agent Farm watches your agent sessions across several
subscription accounts and shows them as a live cartoon city. It also tracks how much quota
each account has left, launches extra agents on any provider, and hosts multi-model
"meetings" that end in a plan every participant agrees to.

Everything runs on your machine: one Node daemon (`farmd`) and a browser UI at
`http://localhost:4800/?live`.

## What you get

- **Live city.** Main sessions sit in the Boss Room. Their subagents and launched runs work in
  rooms (Research & Review, Development, Testing Lab), and finished sessions rest in Sleep Pods.
  Status, current tool, files touched and token use are shown per agent.
- **Power grid.** Each account's 5-hour and weekly usage, reset times, and how many more agents
  fit before the next reset.
- **`farm run`.** Hand a task to another model or account: Claude Code, Codex, Antigravity or
  Cursor. Runs appear in the city, stream their progress, and can be cancelled from the UI.
- **Meetings.** Bring a problem and pick two to six agents. They read the repository themselves (read-only, sandboxed),
  argue from evidence, and ask cheap "tester" models to run checks in an isolated git worktree. Testers appear in the
  Testing Lab. When they converge (or the message budget runs out) the host drafts **one document**, a fix, solution,
  plan or decision, and everyone votes AGREE or OBJECT. Objections drive revisions; after a few, it finalizes with
  dissent recorded. The result lands in `.farm/meetings/<id>/outcome.md` with votes, dissent and the test evidence.

## Requirements

- Linux or macOS, Node.js 22 or newer (native TypeScript type-stripping, `node:sqlite`).
- The agent CLIs you want to use, signed in: `claude`, `codex`, `agy`, `cursor-agent`.
- Optional: `clausona` for Claude and Codex quota across several profiles.
- Optional: `bwrap` and `systemd-run` (Linux) to sandbox meeting participants and testers.
- Optional: [`muse-cli`](https://pypi.org/project/muse-cli/) to add Meta Muse (muse.ai): a research seat, and a coding
  agent that works on an uploaded copy of the project inside Muse's own VM and returns a patch for review.

There is no `npm install` step; Agent Farm uses only Node built-ins.

## Quick start

```bash
git clone git@github.com:dev-ABsid/agent-farm.git ~/agent-farm
cd ~/agent-farm

# a tiny launcher so `farm` works from anywhere
printf '#!/usr/bin/env bash\nexec node --no-warnings "%s/src/cli.ts" "$@"\n' "$PWD" > ~/.local/bin/farm
chmod +x ~/.local/bin/farm

farm start                 # runs the daemon on http://localhost:4800
farm hooks install         # adds Agent Farm's HTTP hooks to each Claude Code profile
```

Open `http://localhost:4800/`. It is live on port 4800; add `?demo` to see demo data.

To run it in the background:

```bash
setsid nohup farm start >> ~/.agent-farm/farmd.log 2>&1 < /dev/null &
```

## CLI

```bash
farm start                                     # run the daemon
farm hooks install|uninstall|status [account]  # Claude Code hooks in every clausona profile

farm run --seat sonnet --task .farm/tasks/X.md [--brief .farm/briefs/Y.md] [--wait]
farm run --provider gpt --model <model> --prompt "…" [--account <id>] [--mode text|tools] [--effort low|medium|high|xhigh|max]
farm runs                                      # list runs
farm cancel <runId>

farm meeting start meeting.json                # {title, agenda, participants, testers, evidenceFiles, rounds}
farm meeting watch <id> [--after N]            # blocks until the next digest
farm meeting fact <id> "text" [--cmd "cmd"] [--files a,b]
farm meeting say|hold|resume|continue|wrap|propose|end <id> …
farm meeting show <id> · farm meeting list
```

Seat aliases (`sonnet`, `haiku`, `gpt-terra`, `flash`, `deepseek-low`, …) are listed at
`GET /api/seats` and defined in `src/runs/seats.ts`.

## Accounts

- **Claude and Codex** profiles are discovered through `clausona` (one `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME` per account).
- **Other accounts** (Antigravity, Cursor, API gateways) are listed in
  `~/.agent-farm/accounts.json`, which is created with defaults on first run.
- **Switching an account off:** the board can turn an account off so nothing new launches on it.

## How it works

```
Claude Code hooks ─┐   transcripts (token tail) ─┐   stdout of launched agents ─┐
                   ▼                             ▼                              ▼
             farmd (Node 22) ── SQLite (~/.agent-farm/farm.db) ── SSE ──▶ browser UI
                   ▲
             farm CLI (/api/*)
```

- Hooks are mapped to normalized events, deduplicated, reduced into one record per agent, and
  streamed to the UI over Server-Sent Events with replay.
- Only summaries and token counts are stored, never raw prompts or tool payloads.
- Runs are spawned with argument arrays (no shell) in their own process group, with a minimal
  environment, and their leftover processes are cleaned up when they finish.

## Security model

Agent Farm has no login and is meant for a single user on one machine.

- It listens on `127.0.0.1` only and rejects any `Host` header that isn't localhost, which
  blocks DNS rebinding.
- `/hooks/*` rejects requests with an `Origin` header or a non-JSON body, so web pages can't
  plant events. Session, agent and account ids are validated.
- `/api/*` accepts JSON only, and only from a localhost origin.
- Everything from hooks or models is escaped before it is rendered.
- farmd only ever stops processes it launched itself.

## Development

```bash
node --no-warnings --test 'tests/**/*.test.ts'
```

| Path | What |
|---|---|
| `src/farmd.ts` | daemon wiring |
| `src/server/` | HTTP, SSE, SQLite store |
| `src/ingest/` | hook mapping, reducer, transcript tailer |
| `src/runs/` | `farm run`: argv per provider, runner, stream parsing |
| `src/meeting/` | meeting engine and prompts |
| `src/usage/` | quota readers per provider |
| `ui/` | the city UI (`index.html`, `characters.js`) |
| `design/` | character and boss design sheets |

UI changes apply on the next page load. Server changes need a restart of `farmd`.

## Claude Code skill

`skills/agent-farm/` is a Claude Code skill that starts farmd if needed, reports a compact status, launches runs and
hosts meetings from chat. Install it with:

```bash
cp -r skills/agent-farm ~/.claude/skills/
```

## Uninstall

```bash
farm hooks uninstall
rm -rf ~/.agent-farm
```
