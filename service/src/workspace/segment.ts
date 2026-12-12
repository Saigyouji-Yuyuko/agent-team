export interface ConversationSegment {
  workspaceId: string;
  firstId: string;
  lastId: string;
  count: number;
  // The oldest ones left out past SEGMENT_MAX_CHARS.
  omitted: number;
  start: number;
  end: number;
  authors: string[];
}

interface SegmentMessage {
  id: string;
  kind: string;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: string;
  to?: string;
  queuedFor?: string;
  from?: { name: string };
}

export const SEGMENT_MAX_CHARS = 60_000;

const USER = "用户";

const clock = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

// Words only: tool calls and thinking stay out.
export function buildSegment(
  workspaceId: string,
  messages: readonly SegmentMessage[],
  firstId: string,
  lastId: string,
  nameOf: (agentId: string) => string,
): { text: string; segment: ConversationSegment } | null {
  let a = messages.findIndex((m) => m.id === firstId);
  let b = messages.findIndex((m) => m.id === lastId);
  if (a < 0 || b < 0) return null;
  if (a > b) [a, b] = [b, a];

  const author = (m: SegmentMessage, i: number) => {
    if (m.kind === "agent") return m.agentId ? nameOf(m.agentId) : "agent";
    const who = m.from?.name ?? USER;
    // Messages from before `to` was kept: the agent that answered it.
    const to =
      m.to ??
      m.queuedFor ??
      messages.slice(i + 1).find((n) => n.kind === "agent" && n.agentId)?.agentId;
    return to ? `${who} → ${nameOf(to)}` : who;
  };
  let picked = messages
    .map((m, i) => ({ m, i }))
    .slice(a, b + 1)
    .filter(({ m }) => (m.kind === "user" || m.kind === "agent") && m.content.trim())
    .map(({ m, i }) => ({ m, label: author(m, i), body: m.content.trim() }));
  if (!picked.length) return null;

  let omitted = 0;
  const size = () => picked.reduce((n, p) => n + p.body.length + p.label.length + 32, 0);
  while (picked.length > 1 && size() > SEGMENT_MAX_CHARS) {
    picked = picked.slice(1);
    omitted++;
  }

  const start = picked[0].m.timestamp;
  const end = picked[picked.length - 1].m.timestamp;
  const lines = [
    `[附带的对话片段：本对话中的 ${picked.length} 条消息，${clock(start)} – ${clock(end)}` +
      (omitted ? `；超出长度，最早的 ${omitted} 条未附上` : "") +
      "。以下是原文，作为背景资料]",
    "",
  ];
  picked.forEach((p, n) => {
    lines.push(`#### ${n + 1}. ${p.label} · ${clock(p.m.timestamp)}`, fence(p.body), "");
  });
  lines.push("[对话片段结束]");

  const authors = [
    ...new Set(picked.map((p) => (p.m.kind === "agent" ? p.label : (p.m.from?.name ?? USER)))),
  ];
  return {
    text: lines.join("\n"),
    segment: {
      workspaceId,
      firstId: messages[a].id,
      lastId: messages[b].id,
      count: picked.length,
      omitted,
      start,
      end,
      authors,
    },
  };
}

// A fence no backtick run in the body can close.
function fence(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}text\n${body}\n${ticks}`;
}
