import type { MeetingConfig, MeetingMessage, MeetingPrompts, Seat } from '../core/contracts-s2.ts';

export const BLIND_WORD_LIMIT = 120;
export const TURN_WORD_LIMIT = 80;

/** Soft-trim text longer than 2× `limit` words to 2× `limit` words plus "…". Returns the original text when within bounds. */
export function softTrim(text: string, limit: number): { text: string; trimmed: boolean } {
  const max = limit * 2;
  const re = /\S+/g;
  let count = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    count += 1;
    if (count === max + 1) return { text: `${text.slice(0, m.index).trimEnd()}…`, trimmed: true };
  }
  return { text, trimmed: false };
}

function testNote(cfg: MeetingConfig): string {
  return cfg.testers.length === 0
    ? 'This meeting has no testers: do not write [[test: …]] requests.'
    : 'Resolve checkable claims with [[test: <command or what to check>]].';
}

function participantContext(cfg: MeetingConfig, seat: Seat): string {
  const participants = cfg.participants.map(({ id, name }) => `@${id} (${name})`).join(', ');
  return [
    'Examine the problem from different angles and develop a well-argued solution. Preserve substantive disagreement. Make each message advance the discussion.',
    `Meeting: ${cfg.title}`,
    `Agenda: ${cfg.agenda}`,
    `You: @${seat.id} (${seat.name}), role: ${seat.role?.trim() || 'generalist'}`,
    `Participants: ${participants}`,
    `Evidence:\n${cfg.evidence.slice(0, 12_000) || '(none)'}`,
  ].join('\n');
}

function formatMessage(message: MeetingMessage): string {
  const address = message.to ? ` → ${message.to}` : '';
  const header = `[#${message.seq} ${message.from}${address}]`;
  const text = message.text.slice(0, 1_500);

  if (message.kind !== 'test.result') return `${header} ${text}`;

  const exit = message.meta?.exit;
  const status = typeof exit === 'number' ? String(exit)
    : message.meta?.executed === false ? 'not executed' : 'unknown';
  return `${header} Test result (exit: ${status}) — ${text}`;
}

function formatMessages(messages: MeetingMessage[]): string {
  return messages.map(formatMessage).join('\n') || '(none)';
}

export const prompts: MeetingPrompts = {
  blind(cfg, seat) {
    return `${participantContext(cfg, seat)}

Write your independent first proposal. HARD LIMIT: at most ${BLIND_WORD_LIMIT} words, plain sentences — no headings, no numbered or bulleted lists unless the agenda asks for them. Over-long replies are cut off. Use your role to recommend a concrete approach, explain why it fits the agenda and evidence, and flag the main tradeoff or assumption to verify. Start with @id only if you address one participant directly. Give only the proposal. ${testNote(cfg)}`;
  },

  turn(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

Reply like a sharp colleague in live chat. HARD LIMIT: at most ${TURN_WORD_LIMIT} words, plain sentences — no headings, no numbered or bulleted lists unless asked. Over-long replies are cut off. Answer the directed host/user question first if present.
Build on or challenge specific points by @id and cite message numbers such as #12. If you agree, give your reason. Offer a short, concrete code or design proposal when useful. ${testNote(cfg)}
Start a message with @id only when it is for that participant; mentions elsewhere in the text don't address anyone.
Use [hand] at the end only if you urgently need the floor next. Skip repeated points, greetings, sign-offs, and whole-chat summaries. With nothing new, pass to a participant by @id in one line.

Round ${ctx.round}: ${ctx.counted}/${ctx.limit} messages used
Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}${ctx.question?.trim() ? `\nDirected host/user question:\n${ctx.question}` : ''}`;
  },

  tester(cfg, tester, request) {
    return `You are tester @${tester.id} (${tester.name}) for ${cfg.title}.
Work in your current directory, the scratch worktree at ${cfg.testCwd}. Run exactly what answers the request. Prefer existing project test commands. Never modify files outside the worktree, commit, or push. Stop after about 10 minutes.
Reply in plain text with these lines, followed by at most 15 lines of relevant output:
RESULT: PASS|FAIL|ERROR — <one line>
COMMAND: <what you ran>
EXIT: <code>
If you ran nothing, reply only: RESULT: ERROR — not executed: <why>

Test request from ${request.from}:
${request.text}`;
  },

  summarize(prev, newMessages) {
    return `Update the rolling summary in at most 600 words. Use sections for participant positions (1–2 lines each), agreements, open disagreements (who vs who and on what), test results so far, host decisions, and open questions. Keep #n references and carry forward still-relevant details. Record decisions only when the host made them. No narrative.

Previous summary:
${prev || '(none)'}
New messages:
${formatMessages(newMessages)}`;
  },

  final(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

Give your own final position based on the discussion. Use at most 120 words and exactly these five lines:
STANCE: <position>
CONFIDENCE: high|medium|low
KEY REASON: <strongest reason>
DEALBREAKER: <dealbreaker or none>
UNRESOLVED: <remaining issue or none>

Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}`;
  },

  signoff(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

The host proposes this plan (version ${ctx.version}) as the meeting's final outcome. Read it against the agenda and the discussion summary. Reply with exactly one first line: \`AGREE\` — or — \`OBJECT: <the one concrete change you require>\`. Then ≤ 80 words of reasoning. Only object to things that would make the plan wrong or unsafe — not to wording or style; prefer AGREE when your concerns are already addressed.

Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}
Proposed plan (v${ctx.version}):
${ctx.plan.slice(0, 8_000)}`;
  },
};
