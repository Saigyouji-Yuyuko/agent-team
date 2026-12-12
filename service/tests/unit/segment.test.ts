import { describe, it, expect } from "vitest";
import { buildSegment, SEGMENT_MAX_CHARS } from "../../src/workspace/segment";
import { Workspace, type Message } from "../../src/workspace/workspace";
import { HostRegistry } from "../../src/session/host";
import { FakeHost, type FakeSession } from "./fakes";

const T = Date.UTC(2026, 11, 11, 6, 0);
const names: Record<string, string> = { a1: "Claude", a2: "Codex" };
const nameOf = (id: string) => names[id] ?? id;

const user = (id: string, content: string, over: Record<string, unknown> = {}) => ({
  id,
  kind: "user",
  agentId: null,
  content,
  timestamp: T,
  status: "done",
  ...over,
});
const agent = (id: string, agentId: string, content: string) => ({
  id,
  kind: "agent",
  agentId,
  content,
  timestamp: T + 60_000,
  status: "done",
});

const chat = [
  user("m1", "first question", { to: "a1" }),
  agent("m2", "a1", "Claude's answer"),
  user("m3", "older message, no recipient kept"),
  agent("m4", "a2", "Codex's answer\n```ts\nx\n```"),
  { ...agent("m5", "a1", "   "), kind: "agent" },
  user("m6", "from the lead", { from: { name: "lead" }, to: "a2" }),
];

describe("a conversation segment", () => {
  it("takes the words between its ends, either way round, each under who wrote it to whom", () => {
    const built = buildSegment("w1", chat, "m6", "m2", nameOf)!;
    expect(built.segment).toMatchObject({
      workspaceId: "w1",
      firstId: "m2",
      lastId: "m6",
      count: 4,
      omitted: 0,
      authors: ["Claude", "用户", "Codex", "lead"],
    });
    expect(built.text).toContain("本对话中的 4 条消息");
    expect(built.text).toContain("#### 1. Claude ·");
    // No recipient kept: the agent that answered.
    expect(built.text).toContain("#### 2. 用户 → Codex ·");
    expect(built.text).toContain("#### 4. lead → Codex ·");
    expect(built.text).not.toContain("first question");
    // A code block in a message cannot end the fence around it.
    expect(built.text).toContain("````text\nCodex's answer\n```ts\nx\n```\n````");
    expect(built.text.trimEnd().endsWith("[对话片段结束]")).toBe(true);
  });

  it("leaves the oldest out past the length cap, and says so", () => {
    const long = "x".repeat(SEGMENT_MAX_CHARS / 2);
    const many = [user("a", long), user("b", long), user("c", long), user("d", "last")];
    const built = buildSegment("w1", many, "a", "d", nameOf)!;
    expect(built.segment.count).toBe(2);
    expect(built.segment.omitted).toBe(2);
    expect(built.text).toContain("最早的 2 条未附上");
  });

  it("is nothing when an end is gone or nothing between has words", () => {
    expect(buildSegment("w1", chat, "m1", "gone", nameOf)).toBeNull();
    expect(buildSegment("w1", chat, "m5", "m5", nameOf)).toBeNull();
  });
});

describe("a message with a conversation segment", () => {
  it("hands the agent the segment ahead of the user's words, and keeps what went", async () => {
    const registry = new HostRegistry();
    const host = new FakeHost();
    registry.register(host);
    const w = new Workspace("w1", "w1", "p", "local", "/repo", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    w.addAgent("Claude", "claude-opus-5-5", "a", "c", { backend: "claude" });
    const claude = [...w.agents.values()][0].info.id;
    w.addAgent("Codex", "gpt-5", "b", "d", { backend: "claude" });
    const codex = host.lastSession as FakeSession;
    w.setMessages([
      user("m1", "why does it leak?", { to: claude }) as Message,
      agent("m2", claude, "the fd is never closed") as Message,
    ]);
    await w.sendMessage("check this", "Codex", undefined, undefined, {
      firstId: "m1",
      lastId: "m2",
    });
    expect(codex.sent).toHaveLength(1);
    const prompt = codex.sent[0];
    expect(prompt.indexOf("the fd is never closed")).toBeLessThan(prompt.indexOf("check this"));
    expect(prompt).toContain("#### 1. 用户 → Claude ·");
    const sent = w.getMessages().find((m) => m.content === "check this")!;
    expect(sent).toMatchObject({
      content: "check this",
      to: [...w.agents.values()][1].info.id,
      segment: { firstId: "m1", lastId: "m2", count: 2 },
    });
    await expect(
      w.sendMessage("again", "Codex", undefined, undefined, { firstId: "gone", lastId: "m2" }),
    ).rejects.toThrow("no longer there");
  });
});

describe("a message with attached files", () => {
  it("names each file by its own name and where it was saved; images go to the Read tool", async () => {
    const registry = new HostRegistry();
    const host = new FakeHost();
    registry.register(host);
    const w = new Workspace("w1", "w1", "p", "local", "/repo", registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    w.addAgent("Claude", "claude-opus-5-5", "a", "c", { backend: "claude" });
    const claude = host.lastSession as FakeSession;
    await w.sendMessage("see these", undefined, [
      { name: "日志.txt", url: "uploads/1-a.txt", path: "/up/1-a.txt" },
      { name: "shot.png", url: "uploads/2-b.png", path: "/up/2-b.png" },
    ]);
    const prompt = claude.sent[0];
    expect(prompt).toContain("[User attached file(s), saved at:\n日志.txt: /up/1-a.txt]");
    expect(prompt).toContain("Use the Read tool to view:\n/up/2-b.png]");
    expect(prompt).not.toContain("/up/1-a.txt\n/up/2-b.png");
    expect(prompt.trimEnd().endsWith("see these")).toBe(true);
  });
});
