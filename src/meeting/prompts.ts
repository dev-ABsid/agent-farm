import type { MeetingConfig, MeetingMessage, MeetingPrompts, Seat } from '../core/contracts-s2.ts';

// Runaway-output guard only (cut above 2x); prompts set no length limits.
export const SAFETY_WORD_LIMIT = 1500;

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

function participantContext(cfg: MeetingConfig, seat: Seat): string {
  const participants = cfg.participants.map(p => `@${p.id} (${p.role?.trim() || 'generalist'})`).join(', ');
  return [
    `Meeting: ${cfg.title}`,
    `Agenda: ${cfg.agenda}`,
    `Outcome: ${cfg.outcome ?? 'plan'}`,
    `Participants: ${participants}`,
    `You: @${seat.id} (${seat.role?.trim() || 'generalist'})`,
    `You can read the repository at ${cfg.cwd} with read-only tools (read files, search, list). Start from: ${cfg.evidenceFiles?.length ? cfg.evidenceFiles.join(', ') : 'wherever you judge relevant'}. Cite file:line.`,
    ...(cfg.evidence ? [`Host notes:\n${cfg.evidence}`] : []),
    `Argue from evidence (code you read, test results); challenge others by @id and #message number. ${cfg.testers.length ? 'Request a check with [[test: <what to run or check>]].' : 'There are no testers.'} Address someone by starting with @id. End with [ready] when discussion has converged and you have nothing new. Keep messages focused, usually under ~200 words.`,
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

Give your independent first take on the problem.`;
  },

  turn(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

${ctx.question?.trim() ? `Directed host/user question (answer it first):\n${ctx.question}\n` : ''}Round ${ctx.round}: ${ctx.counted}/${ctx.limit} messages used
Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}`;
  },

  tester(cfg, tester, request) {
    return `You are tester @${tester.id} (${tester.name}) for ${cfg.title}.
You are confined to the worktree at ${cfg.testCwd}; do not write anywhere else. Prefer existing test commands. Keep resource use modest: no multi-GB inputs; scale reproductions down. Stop after about 10 minutes.
Reply in plain text with these lines, followed by at most 15 lines of relevant output:
RESULT: PASS|FAIL|ERROR — <one line>
COMMAND: <what you ran>
EXIT: <code>
If you ran nothing, reply only: RESULT: ERROR — not executed: <why>

Test request from ${request.from}:
${request.text}`;
  },

  summarize(prev, newMessages) {
    return `Update the rolling summary in at most 600 words. Use sections for participant positions (1–2 lines each), agreements, open disagreements (who vs who and on what), test results so far, host decisions, and open questions. Keep #n references and carry forward still-relevant details. No narrative.

Previous summary:
${prev || '(none)'}
New messages:
${formatMessages(newMessages)}`;
  },

  final(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

State your final position in your own words: what you would do, why, what would change your mind, and anything unresolved.

Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}`;
  },

  signoff(cfg, seat, ctx) {
    return `${participantContext(cfg, seat)}

The host proposes this plan (version ${ctx.version}) as the meeting's final outcome. Read it against the agenda and the discussion summary. Reply with exactly one first line: \`AGREE\` — or — \`OBJECT: <the one concrete change you require>\`. Then give short reasoning. Only object to things that would make the plan wrong or unsafe — not to wording or style; prefer AGREE when your concerns are already addressed.

Rolling summary:
${ctx.summary || '(none)'}
Recent messages:
${formatMessages(ctx.recent)}
Proposed plan (v${ctx.version}):
${ctx.plan.slice(0, 8_000)}`;
  },

  draft(cfg, seat, { request, summary }) {
    return `${participantContext(cfg, seat)}

Write the ${request.outcome} outcome document in markdown with sections: Outcome; Why (evidence and test results with #refs); Alternatives considered and why rejected; Risks / open questions.${request.outcome === 'fix' ? ' Include the concrete change (files and diff-level description) and how it was or should be verified.' : ''}
${request.previous && request.objections.length ? `Revise the previous version and explicitly address each objection.\nPrevious version:\n${request.previous}\nObjections:\n${request.objections.map(o => `@${o.seat}: ${o.note}`).join('\n')}` : ''}
Rolling summary:
${summary || '(none)'}
Final positions:
${request.finals.map(f => `@${f.seat}: ${f.text}`).join('\n') || '(none)'}
Tests:
${request.tests.map(t => `#${t.seq} @${t.tester}: ${t.request} — ${t.result}`).join('\n') || '(none)'}
Output only the document.`;
  },

};
