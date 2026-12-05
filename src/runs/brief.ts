// One line on what a run was asked to do, shown on the board: the "# Task:" line, else the first heading, else the first sentence.
const TASK_LINE = /^#{0,3}\s*(task|goal|objective|job)\s*[:—–-]\s*/i;

export function briefOf(prompt: string, max = 160): string {
  const lines = prompt.split('\n').map((l) => l.trim()).filter((l) => l && !/^(---+|```.*|<[^>]+>)$/.test(l));
  const task = lines.find((l) => TASK_LINE.test(l));
  const heading = lines.find((l) => /^#{1,3}\s+\S/.test(l));
  let t = (task ?? heading ?? lines[0] ?? '').replace(TASK_LINE, '').replace(/^#+\s*/, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  if (!task && !heading) t = t.split(/(?<=[.!?])\s/)[0];
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
