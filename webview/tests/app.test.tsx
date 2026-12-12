import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import css from "../src/styles.css?raw";
import { AUTO_RELOAD, type AgentInfo, type Message } from "../src/state/useServer";

// The server end of the socket: the test opens it, feeds frames and reads
// what the app sent.
class FakeSocket {
  static instances: FakeSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  drop() {
    this.readyState = FakeSocket.CLOSED;
    act(() => this.onclose?.());
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const AGENT: AgentInfo = {
  id: "a1",
  name: "Alice",
  model: "claude-opus-5-5",
  avatar: "🤖",
  color: "#888",
  isDefault: true,
};

const settled = (i: number): Message => ({
  id: `s${i}`,
  kind: "agent",
  agentId: "a1",
  content: `done ${i}`,
  timestamp: 1000 + i,
  status: "done",
  events: [{ kind: "tool_use", content: `**Read** f${i}`, toolUseId: `t${i}`, contentOffset: 0 }],
});

const live: Message = {
  id: "live",
  kind: "agent",
  agentId: "a1",
  content: "",
  timestamp: 5000,
  status: "streaming",
  events: [],
};

function openSocket(sock: FakeSocket, agents: AgentInfo[], others: string[] = []) {
  const workspace = (id: string, name: string) => ({
    id,
    name,
    project: "p",
    hostId: "local",
    cwd: "/tmp",
    agents,
    messages: [],
    createdAt: 1,
  });
  act(() => sock.open());
  sock.receive({
    type: "init",
    workspaces: [workspace("w1", "w"), ...others.map((id) => workspace(id, id))],
    config: { presets: [], models: [], commands: [], hosts: {} },
    hosts: [],
  });
}

// App connected to workspace w1 with `messages` as its newest page.
function boot(
  messages: Message[],
  { agents = [AGENT], hasMore = false, others = [] as string[] } = {},
) {
  render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  openSocket(sock, agents, others);
  sock.receive({ type: "workspace_messages", workspaceId: "w1", messages, hasMore });
  frame();
  return sock;
}

const frame = () =>
  act(() => {
    vi.advanceTimersByTime(20);
  });

const delta = (content: string) => ({
  type: "stream_event",
  workspaceId: "w1",
  messageId: "live",
  event: { kind: "text_delta", content },
});

const scroller = () => document.querySelector(".messages") as HTMLElement;
const composer = () => document.querySelector("textarea")!;
const selectWorkspace = (name: string) =>
  fireEvent.click(
    [...document.querySelectorAll(".task-item")].find(
      (el) => el.querySelector(".task-name-text")!.firstChild!.textContent === name,
    )!,
  );

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

// jsdom has no layout: give the scroller fixed geometry.
function fakeGeometry(el: HTMLElement, geo: { top: number; height: number; client: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => geo.height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => geo.client });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => geo.top,
    set: (v: number) => (geo.top = v),
  });
}

let scrollIntoView: MockInstance<(arg?: boolean | ScrollIntoViewOptions) => void>;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  scrollIntoView = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
  Element.prototype.scrollIntoView = scrollIntoView as unknown as Element["scrollIntoView"];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("render cost of a live transcript", () => {
  // MessageItem formats its timestamp once per render.
  const renders = () => {
    const spy = vi.spyOn(Date.prototype, "toLocaleTimeString");
    return () => {
      const n = spy.mock.calls.length;
      spy.mockClear();
      return n;
    };
  };

  it("re-renders only the message that changed", () => {
    const sock = boot([1, 2, 3, 4, 5].map(settled).concat(live));
    const count = renders();
    sock.receive(delta("x"));
    frame();
    expect(count()).toBe(1);

    // The 3 s status broadcast and typing touch no message.
    sock.receive({
      type: "system_status",
      osName: "linux",
      osArch: "x64",
      cpuModel: "cpu",
      cpuCores: 8,
      cpuUsage: 12,
      memTotal: 100,
      memUsed: 50,
      uptime: 1,
      hostname: "h",
      quota: [],
    });
    for (const text of ["f", "fix", "fix @", "fix @Al"]) {
      fireEvent.change(composer(), { target: { value: text, selectionStart: text.length } });
    }
    expect(count()).toBe(0);

    // The activity label ticks every second during a long tool: only the
    // streaming message shows it.
    sock.receive({
      type: "agent_activity",
      workspaceId: "w1",
      agentId: "a1",
      activity: "Bash · 3s",
    });
    expect(count()).toBe(1);
    expect(document.querySelector("#msg-live .activity-label")!.textContent).toBe("Bash · 3s");
  });
});

describe("composer", () => {
  it("names each agent's model in the @ list as the agent cards do", () => {
    const cursor = { ...AGENT, id: "a2", name: "Isla", model: "cursor/composer-2.5" };
    boot([], { agents: [AGENT, cursor] });
    fireEvent.change(composer(), { target: { value: "@", selectionStart: 1 } });
    const models = [...document.querySelectorAll(".mention-model")].map((e) => e.textContent);
    expect(models).toEqual(["opus 5.5", "composer 2.5"]);
  });

  it("keeps the draft when the message could not be sent", async () => {
    const sock = boot([settled(1)]);
    sock.drop();
    fireEvent.change(composer(), { target: { value: "a long prompt" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    expect(composer().value).toBe("a long prompt");
    expect(document.querySelector(".error-toast")!.textContent).toMatch(/not connected/i);
    expect(sock.frames().filter((f) => f.type === "send_message")).toEqual([]);
  });

  it("leaves another workspace's draft alone when a held send completes", async () => {
    const sock = boot([], { others: ["w2"] });
    selectWorkspace("w2");
    fireEvent.change(composer(), { target: { value: "w2 draft" } });
    selectWorkspace("w");
    // The phone wakes: a liveness probe is in flight when send is tapped.
    setVisibility("hidden");
    setVisibility("visible");
    expect(sock.frames().at(-1)).toEqual({ type: "ping" });
    fireEvent.change(composer(), { target: { value: "hello" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    selectWorkspace("w2");
    sock.receive({ type: "pong" });
    await act(async () => {});
    expect(sock.frames()).toContainEqual(
      expect.objectContaining({ type: "send_message", workspaceId: "w1", content: "hello" }),
    );
    expect(composer().value).toBe("w2 draft");
    // The sent text does not come back with its workspace.
    selectWorkspace("w");
    expect(composer().value).toBe("");
  });

  it("keeps what was typed while a send was held", async () => {
    const sock = boot([]);
    setVisibility("visible");
    fireEvent.change(composer(), { target: { value: "hello" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    fireEvent.change(composer(), { target: { value: "hello, and one more thing" } });
    sock.receive({ type: "pong" });
    await act(async () => {});
    expect(composer().value).toBe("hello, and one more thing");
  });

  it("clears the draft once the message is sent", async () => {
    const sock = boot([settled(1)]);
    fireEvent.change(composer(), { target: { value: "go" } });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    expect(composer().value).toBe("");
    expect(sock.frames().filter((f) => f.type === "send_message")).toMatchObject([
      { content: "go" },
    ]);
  });
});

describe("scrolling", () => {
  it("follows a growing reply while the reader is at the bottom", () => {
    const sock = boot([settled(1), live]);
    const geo = { top: 1000, height: 1500, client: 500 };
    fakeGeometry(scroller(), geo);
    fireEvent.scroll(scroller());
    for (let i = 0; i < 3; i++) {
      geo.height += 100;
      sock.receive(delta(`line ${i}\n\n`));
      frame();
      expect(geo.top).toBe(geo.height);
    }
  });

  it("lets a reader drag back up a little while a reply streams", () => {
    const sock = boot([live]);
    const geo = { top: 1000, height: 1500, client: 500 };
    fakeGeometry(scroller(), geo);
    fireEvent.scroll(scroller());
    // One touch-move step up: far less than "scrolled up".
    geo.top = 960;
    fireEvent.scroll(scroller());
    geo.height += 20;
    sock.receive(delta("more "));
    frame();
    expect(geo.top).toBe(960);
    // Back at the bottom, it follows again.
    geo.top = geo.height - geo.client;
    fireEvent.scroll(scroller());
    geo.height += 20;
    sock.receive(delta("again "));
    frame();
    expect(geo.top).toBe(geo.height);
  });

  it("does not pull an opened step box away when its details arrive", () => {
    const last: Message = { ...settled(1), detail: "summary" };
    const sock = boot([last]);
    const geo = { top: 1000, height: 1500, client: 500 };
    fakeGeometry(scroller(), geo);
    fireEvent.scroll(scroller());
    fireEvent.click(document.querySelector(".step-header")!);
    expect(sock.frames()).toContainEqual(
      expect.objectContaining({ type: "load_message_details", messageId: "s1" }),
    );
    // The full body makes the opened box taller.
    geo.height += 800;
    sock.receive({
      type: "message_details",
      workspaceId: "w1",
      messageId: "s1",
      events: [
        {
          kind: "tool_use",
          content: "**Bash**\n```bash\n" + "echo x\n".repeat(40) + "```",
          toolUseId: "t1",
          contentOffset: 0,
        },
      ],
    });
    frame();
    expect(geo.top).toBe(1000);
  });

  it("leaves a reader who scrolled up where they are", () => {
    const sock = boot([settled(1), live]);
    const geo = { top: 200, height: 3000, client: 500 };
    fakeGeometry(scroller(), geo);
    fireEvent.scroll(scroller());
    scrollIntoView.mockClear();
    sock.receive(delta("more"));
    frame();
    expect(geo.top).toBe(200);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("keeps the reader's place and the draft's caret across a reconnect", () => {
    const sock = boot([settled(1)]);
    const geo = { top: 200, height: 3000, client: 500 };
    fakeGeometry(scroller(), geo);
    fireEvent.scroll(scroller());
    fireEvent.change(composer(), { target: { value: "half a thought" } });
    composer().setSelectionRange(4, 4);
    scrollIntoView.mockClear();

    sock.drop();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    const next = FakeSocket.instances.at(-1)!;
    openSocket(next, [AGENT]);
    frame();

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(composer().value).toBe("half a thought");
    expect(composer().selectionStart).toBe(4);
    // The newest page is still resynced on the new socket.
    expect(next.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", workspaceId: "w1" }),
    );
  });
});

describe("search jumps", () => {
  function searchAndOpen(sock: FakeSocket, hit: { messageId: string; timestamp: number }) {
    fireEvent.change(document.querySelector(".search-bar input")!, {
      target: { value: "needle" },
    });
    sock.receive({
      type: "search_results",
      query: "needle",
      hits: [{ workspaceId: "w1", workspaceName: "w", snippet: "needle", ...hit }],
    });
    fireEvent.click(document.querySelector(".search-result-item")!);
    frame();
  }

  const page = (ids: number[]): Message[] =>
    ids.map((i) => ({ ...settled(i), id: `m${i}`, timestamp: i }));

  it("pages back to a hit older than the loaded window, then highlights it", () => {
    const sock = boot(page([100, 101, 102]), { hasMore: true });
    searchAndOpen(sock, { messageId: "m10", timestamp: 10 });
    const asked = sock.frames().filter((f) => f.type === "load_messages" && f.before != null);
    expect(asked).toMatchObject([{ workspaceId: "w1", before: 100 }]);
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      before: 100,
      hasMore: true,
      messages: page([10, 11, 99]),
    });
    frame();
    expect(document.querySelector("#msg-m10")!.classList).toContain("message-highlight");
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });
  });

  it("is dropped when the reader leaves the workspace before it lands", () => {
    const sock = boot(page([100, 101]), { hasMore: true, others: ["w2"] });
    searchAndOpen(sock, { messageId: "m10", timestamp: 10 });
    selectWorkspace("w2");
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      before: 100,
      hasMore: true,
      messages: page([50, 51]),
    });
    frame();
    const olderAsks = () =>
      sock.frames().filter((f) => f.type === "load_messages" && f.before != null).length;
    const asked = olderAsks();
    selectWorkspace("w");
    frame();
    expect(olderAsks()).toBe(asked);
  });

  it("gives up after a bounded number of pages", () => {
    const sock = boot(page([10_000]), { hasMore: true });
    searchAndOpen(sock, { messageId: "ancient", timestamp: 1 });
    let asks = 0;
    for (;;) {
      const older = sock.frames().filter((f) => f.type === "load_messages" && f.before != null);
      if (older.length === asks) break;
      const before = older[asks++].before as number;
      sock.receive({
        type: "workspace_messages",
        workspaceId: "w1",
        before,
        hasMore: true,
        messages: page([before - 2, before - 1]),
      });
      frame();
      if (asks > 50) throw new Error("never gives up");
    }
    expect(asks).toBe(10);
    expect(document.querySelector(".info-toast")!.textContent).toMatch(/no longer/);
  });

  it("says so when the hit is no longer in the history", () => {
    const sock = boot(page([100]), { hasMore: true });
    searchAndOpen(sock, { messageId: "gone", timestamp: 10 });
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      before: 100,
      hasMore: false,
      messages: page([5]),
    });
    frame();
    expect(document.querySelector(".info-toast")!.textContent).toMatch(/no longer/);
  });
});

describe("a conversation segment", () => {
  const said = (i: number, kind: "user" | "agent"): Message => ({
    id: `s${i}`,
    kind,
    agentId: kind === "agent" ? "a1" : null,
    content: `said ${i}`,
    timestamp: 1000 + i * 60_000,
    status: "done",
  });
  const chat = [said(1, "user"), said(2, "agent"), said(3, "user"), said(4, "agent")];
  const segmentButton = (id: string) =>
    document.querySelector(`#msg-${id} .btn-segment`) as HTMLElement;
  const lit = () => [...document.querySelectorAll(".message-in-segment")].map((e) => e.id.slice(4));

  it("attaches the conversation from a message to the latest, or between two, and sends it", async () => {
    const sock = boot(chat);
    fireEvent.click(segmentButton("s2"));
    expect(lit()).toEqual(["s2", "s3", "s4"]);
    expect(document.querySelector(".segment-bar")!.textContent).toMatch(
      /Conversation · 3 messages \(Alice, You\)/,
    );
    fireEvent.click(segmentButton("s3"), { shiftKey: true });
    expect(lit()).toEqual(["s2", "s3"]);
    // Words of the user's own are not needed: the segment goes alone.
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    expect(sock.frames().filter((f) => f.type === "send_message")).toMatchObject([
      { content: "", segment: { firstId: "s2", lastId: "s3" } },
    ]);
    expect(document.querySelector(".segment-bar")).toBeNull();
    expect(lit()).toEqual([]);
  });

  it("lets the attachment go, or drops it on leaving the conversation", () => {
    boot(chat, { others: ["w2"] });
    fireEvent.click(segmentButton("s1"));
    fireEvent.click(document.querySelector('[aria-label="Remove the attached conversation"]')!);
    expect(document.querySelector(".segment-bar")).toBeNull();
    fireEvent.click(segmentButton("s1"));
    selectWorkspace("w2");
    selectWorkspace("w");
    frame();
    expect(document.querySelector(".segment-bar")).toBeNull();
  });

  it("shows what a sent message carried, and leads back to it", () => {
    const sent: Message = {
      ...said(5, "user"),
      content: "look",
      segment: {
        workspaceId: "w1",
        firstId: "s2",
        lastId: "s3",
        count: 2,
        omitted: 0,
        start: 1000 + 2 * 60_000,
        end: 1000 + 3 * 60_000,
        authors: ["Alice", "用户"],
      },
    };
    boot([...chat, sent]);
    const card = document.querySelector(`#msg-s5 .segment-ref`)!;
    expect(card.textContent).toMatch(/Conversation · 2 messages \(Alice, 用户\)/);
    fireEvent.click(card);
    frame();
    expect(document.querySelector("#msg-s2")!.className).toContain("message-highlight");
  });
});

describe("attachments", () => {
  it("takes any file, uploads it as it is, and sends it", async () => {
    const uploads: Array<{ type: string; name: string; body: unknown }> = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      uploads.push({ type: h["Content-Type"], name: h["X-Filename"], body: init.body });
      return Promise.resolve(
        new Response(JSON.stringify({ name: "x", url: `uploads/${uploads.length}` })),
      );
    });
    const sock = boot([settled(1)]);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.getAttribute("accept")).toBeNull();
    const log = new File(["log"], "server.log", { type: "" });
    const png = new File(["png"], "shot.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [log, png] } });
    const chip = document.querySelector(".file-preview-item")!;
    expect(chip.textContent).toContain("server.log");
    expect(document.querySelectorAll(".image-preview-item img")).toHaveLength(1);
    fireEvent.keyDown(composer(), { key: "Enter" });
    await act(async () => {});
    await act(async () => {});
    // As picked: no re-encoding, images included.
    expect(uploads).toEqual([
      { type: "application/octet-stream", name: "server.log", body: log },
      { type: "image/png", name: "shot.png", body: png },
    ]);
    expect(sock.frames().filter((f) => f.type === "send_message")).toMatchObject([
      { images: [{ url: "uploads/1" }, { url: "uploads/2" }] },
    ]);
  });

  it("shows a sent file as a download, an image as itself", () => {
    boot([
      {
        ...settled(1),
        kind: "user",
        agentId: null,
        images: [
          { name: "server.log", url: "uploads/1-a.log" },
          { name: "shot.png", url: "uploads/2-b.png" },
        ],
      },
    ]);
    const file = document.querySelector(".msg-file") as HTMLAnchorElement;
    expect(file.textContent).toContain("server.log");
    expect(file.getAttribute("download")).toBe("server.log");
    expect(document.querySelectorAll(".msg-images img")).toHaveLength(1);
  });
});

describe("agent avatars", () => {
  it("shows the quoted agent's avatar as an image, not its file path", () => {
    boot([settled(1)], { agents: [{ ...AGENT, avatar: "avatars/Alice.jpg" }] });
    fireEvent.click(document.querySelector(".btn-quote")!);
    const who = document.querySelector(".quote-bar-agent")!;
    expect(who.textContent).not.toContain("avatars/");
    expect(who.querySelector("img")!.getAttribute("src")).toBe("avatars/Alice.jpg");
  });
});

describe("a failed turn", () => {
  const failed = (id: string): Message => ({
    ...settled(9),
    id,
    content: "",
    status: "error",
    events: [{ kind: "error", content: "[Codex error] thread t already has an active writer" }],
  });
  const retry = (id: string) => document.querySelector(`#msg-${id} .turn-retry`);

  it("offers a retry on the agent's latest reply, and sends it for that reply", () => {
    const sock = boot([settled(1), failed("f1")]);
    fireEvent.click(retry("f1")!);
    expect(sock.frames().at(-1)).toEqual({
      type: "retry_turn",
      workspaceId: "w1",
      agentId: "a1",
      messageId: "f1",
    });
    expect(retry("s1")).toBeNull();
  });

  it("offers none for an older failure, nor while the agent runs", () => {
    const sock = boot([failed("f1"), settled(2)]);
    expect(retry("f1")).toBeNull();
    sock.receive({ type: "workspace_messages", workspaceId: "w1", messages: [failed("f2")] });
    frame();
    expect(retry("f2")).not.toBeNull();
    sock.receive({ type: "agent_busy", workspaceId: "w1", agentId: "a1" });
    frame();
    expect(retry("f2")).toBeNull();
  });
});

describe("ends of commands", () => {
  it("names the command whose end reached the agent", () => {
    const ended: Message = {
      id: "e1",
      kind: "user",
      agentId: null,
      content: "[agent-team panel] Background task r1-ab12 (`make`) exited with code 0 after 40 s.",
      timestamp: 5000,
      status: "done",
      from: { workspaceId: "w1", name: "r1-ab12", role: "task" },
    };
    boot([settled(1), ended]);
    expect(document.querySelector("#msg-e1 .from-author")!.textContent).toBe("Command · r1-ab12");
    expect(document.querySelector("#msg-e1 .avatar-from")!.textContent).toBe("▸");
  });
});

describe("the sidebar drawer", () => {
  it("takes the second tap of a double tap on a session as it closes", () => {
    boot([settled(1)], { others: ["w2"] });
    fireEvent.click(document.querySelector(".mobile-menu-btn")!);
    selectWorkspace("w2");
    expect(document.querySelector(".sidebar-open")).toBeNull();
    const shield = document.querySelector(".sidebar-overlay.closing")!;
    expect(shield).not.toBeNull();
    // Above the drawer sliding away, not only the page.
    expect(css).toMatch(/\.sidebar-overlay\.closing \{[^}]*z-index: 101;/);
    fireEvent.click(shield);
    expect(document.querySelector(".sidebar-open")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector(".sidebar-overlay")).toBeNull();
  });
});

// A server that pages exactly like index.ts: `limit` messages older than
// `before` plus every message tied at `before`; hasMore when older remain.
describe("search jumps against the server's paging", () => {
  const message = (i: number, ts: number): Message => ({
    id: `m${i}`,
    kind: "agent",
    agentId: "a1",
    content: `needle ${i}`,
    timestamp: ts,
    status: "done",
  });

  function serve(all: Message[], req: Record<string, unknown>) {
    const before = (req.before as number) ?? Infinity;
    const limit = Math.min((req.limit as number) ?? 50, 200);
    const older = before === Infinity ? all : all.filter((m) => m.timestamp < before);
    const tied = before === Infinity ? [] : all.filter((m) => m.timestamp === before);
    return {
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [...older.slice(-limit), ...tied],
      hasMore: older.length > limit,
      before: before === Infinity ? null : before,
    };
  }

  // Answers, in order, every load_messages sent on `sock` and not answered
  // yet, including the ones sent in reaction, until the app stops asking.
  function answerAll(sock: FakeSocket, all: () => Message[]) {
    let answered = 0;
    for (let rounds = 0; ; rounds++) {
      const asks = sock.frames().filter((f) => f.type === "load_messages");
      if (answered === asks.length) return;
      if (rounds > 50) throw new Error("the app never stops paging");
      sock.receive(serve(all(), asks[answered++]));
      frame();
    }
  }

  function searchAndOpen(sock: FakeSocket, hit: Message) {
    fireEvent.change(document.querySelector(".search-bar input")!, {
      target: { value: "needle" },
    });
    sock.receive({
      type: "search_results",
      query: "needle",
      hits: [
        {
          workspaceId: "w1",
          workspaceName: "w",
          snippet: "needle",
          messageId: hit.id,
          timestamp: hit.timestamp,
        },
      ],
    });
    fireEvent.click(document.querySelector(".search-result-item")!);
    frame();
  }

  const renderedIds = () =>
    [...document.querySelectorAll("[id^=msg-]")].map((e) => e.id.slice("msg-".length));

  it("reaches an old hit through tie groups split across pages, with no gap or duplicate", () => {
    // Three messages per millisecond: page edges fall inside groups.
    const all = Array.from({ length: 1000 }, (_, i) => message(i, 1000 + Math.floor(i / 3)));
    render(<App />);
    const sock = FakeSocket.instances.at(-1)!;
    openSocket(sock, [AGENT]);
    answerAll(sock, () => all);
    searchAndOpen(sock, all[5]);
    answerAll(sock, () => all);
    expect(renderedIds()).toEqual(all.map((m) => m.id));
    expect(document.querySelector("#msg-m5")!.classList).toContain("message-highlight");
  }, 30_000);

  it("keeps the history in order when an older page is answered after a resync", () => {
    // Loaded m100..m149; the jump's older-page request goes out, then the
    // socket drops before the reply and 100 more messages are written.
    let all = Array.from({ length: 150 }, (_, i) => message(i, 1000 + i));
    render(<App />);
    const first = FakeSocket.instances.at(-1)!;
    openSocket(first, [AGENT]);
    answerAll(first, () => all);
    searchAndOpen(first, all[10]);
    expect(first.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", before: 1100 }),
    );
    first.drop();
    all = [...all, ...Array.from({ length: 100 }, (_, i) => message(150 + i, 1150 + i))];
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    const next = FakeSocket.instances.at(-1)!;
    openSocket(next, [AGENT]);
    frame();
    // The newest page, then the jump's now stale older page.
    expect(
      next
        .frames()
        .filter((f) => f.type === "load_messages")
        .map((f) => f.before ?? null),
    ).toEqual([null, 1100]);
    answerAll(next, () => all);
    expect(renderedIds()).toEqual(all.map((m) => m.id));
  });
});

describe("files panel", () => {
  const fetchMock = vi.fn((url: string) => {
    const path = new URLSearchParams(url.split("?")[1]).get("path")!;
    const view =
      path === "."
        ? {
            kind: "dir",
            path: "/tmp",
            truncated: false,
            entries: [{ name: "b.ts", dir: false, size: 3 }],
          }
        : { kind: "text", path: `/tmp/${path}`, size: 3, content: "hi\n", truncated: false };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(view) });
  });
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));
  afterEach(() => vi.unstubAllGlobals());

  const panel = () => document.querySelector('aside[aria-label="Files"]');
  const lastFetch = () => fetchMock.mock.calls.at(-1)![0];

  it("opens the workspace folder from the rail, and a file named in a reply", async () => {
    boot([{ ...settled(1), content: "Changed `src/a.ts:3`." }], { others: ["w2"] });
    fireEvent.click(document.querySelector('.side-rail [aria-label="Files"]')!);
    await act(async () => {});
    expect(panel()!.querySelector(".dir-view")).not.toBeNull();
    expect(lastFetch()).toBe("api/file?ws=w1&path=.");
    fireEvent.click(panel()!.querySelector(".side-panel-close")!);
    expect(panel()).toBeNull();

    fireEvent.click(document.querySelector(".message-content .file-ref")!);
    await act(async () => {});
    expect(lastFetch()).toBe("api/file?ws=w1&path=src%2Fa.ts");
    expect(panel()!.querySelector(".code-mark")).not.toBeNull();

    // Another workspace's panel shows that workspace's folder.
    selectWorkspace("w2");
    await act(async () => {});
    expect(lastFetch()).toBe("api/file?ws=w2&path=.");
    expect(panel()!.querySelector(".dir-view")).not.toBeNull();
  });
  it("quotes lines picked in a file into the composer, under their path", async () => {
    boot([{ ...settled(1), content: "Changed `src/a.ts:3`." }]);
    const input = document.querySelector("textarea")!;
    fireEvent.input(input, { target: { value: "context first" } });
    fireEvent.click(document.querySelector(".message-content .file-ref")!);
    await act(async () => {});
    const pickAll = () =>
      act(() => {
        const range = document.createRange();
        range.selectNodeContents(panel()!.querySelector(".code-text")!);
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      });
    pickAll();
    fireEvent.click(panel()!.querySelector(".fp-ask")!);
    expect(input.value).toBe("context first\n\n`src/a.ts:1`\n```typescript\nhi\n```\n");
    expect(document.activeElement).toBe(input);
    expect(panel()).not.toBeNull();

    // A phone's panel covers the composer: it steps aside.
    vi.stubGlobal("matchMedia", (media: string) => ({
      matches: true,
      media,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    fireEvent.input(input, { target: { value: "" } });
    pickAll();
    fireEvent.click(panel()!.querySelector(".fp-ask")!);
    expect(input.value).toBe("`src/a.ts:1`\n```typescript\nhi\n```\n");
    expect(panel()).toBeNull();
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", fetchMock);

    // A panel maximised over the chat covers the composer too.
    fireEvent.click(document.querySelector(".message-content .file-ref")!);
    await act(async () => {});
    fireEvent.click(panel()!.querySelector(".side-panel-max")!);
    expect(panel()!.classList.contains("maximized")).toBe(true);
    pickAll();
    fireEvent.click(panel()!.querySelector(".fp-ask")!);
    expect(panel()!.classList.contains("maximized")).toBe(false);
  });

  it("keeps where the reader went in each session's panel", async () => {
    boot([settled(1)], { others: ["w2"] });
    fireEvent.click(document.querySelector('.side-rail [aria-label="Files"]')!);
    await act(async () => {});
    fireEvent.click(panel()!.querySelector(".dir-entry")!);
    await act(async () => {});
    expect(lastFetch()).toBe("api/file?ws=w1&path=%2Ftmp%2Fb.ts");

    selectWorkspace("w2");
    await act(async () => {});
    expect(lastFetch()).toBe("api/file?ws=w2&path=.");
    selectWorkspace("w");
    await act(async () => {});
    expect(lastFetch()).toBe("api/file?ws=w1&path=%2Ftmp%2Fb.ts");
    expect(panel()!.querySelector(".code-text")!.textContent).toBe("hi\n");
  });
});

describe("changes panel", () => {
  const urls: string[] = [];
  const fetchMock = vi.fn((url: string) => {
    urls.push(url);
    const body = url.startsWith("api/diff/file")
      ? { path: "src/a.ts", binary: false, truncated: false, diff: "@@ -1 +1 @@\n-a\n+b\n" }
      : url.startsWith("api/diff")
        ? {
            top: "/tmp",
            branch: "feature",
            base: "origin/main",
            against: "a".repeat(40),
            truncated: false,
            files: [{ path: "src/a.ts", status: "modified", added: 1, removed: 1 }],
          }
        : { kind: "text", path: "/tmp/src/a.ts", size: 2, content: "b\n", truncated: false };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  });
  beforeEach(() => {
    urls.length = 0;
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const aside = (label: string) => document.querySelector(`aside[aria-label="${label}"]`);

  it("opens the session's changes from the rail, and a changed file in the Files panel", async () => {
    boot([settled(1)], { others: ["w2"] });
    fireEvent.click(document.querySelector('.side-rail [aria-label="Changes"]')!);
    await act(async () => {});
    expect(urls).toEqual(["api/diff?ws=w1&dir=%2Ftmp"]);
    const panel = aside("Changes")!;
    expect(panel.querySelector(".change-entry")).not.toBeNull();
    // Nothing to go back to, nor files to switch to.
    expect(panel.querySelector(".fp-up")).toBeNull();
    expect(panel.querySelector(".fp-toggle")).toBeNull();

    fireEvent.click(panel.querySelector(".change-entry")!);
    await act(async () => {});
    expect(panel.querySelector(".diff-view")).not.toBeNull();
    fireEvent.click(panel.querySelector('[title="Open the file"]')!);
    await act(async () => {});
    expect(aside("Changes")).toBeNull();
    expect(aside("Files")!.querySelector(".code-text")!.textContent).toBe("b\n");
    expect(urls.at(-1)).toBe("api/file?ws=w1&path=%2Ftmp%2Fsrc%2Fa.ts");

    // Another session's changes are its own.
    fireEvent.click(document.querySelector('.side-rail [aria-label="Changes"]')!);
    await act(async () => {});
    selectWorkspace("w2");
    await act(async () => {});
    expect(urls.at(-1)).toBe("api/diff?ws=w2&dir=%2Ftmp");
  });
});

describe("read state shared by every device", () => {
  // jsdom's document never has focus.
  let focused: MockInstance<() => boolean>;
  beforeEach(() => {
    focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  const row = (name: string) =>
    [...document.querySelectorAll(".task-item")].find(
      (el) => el.querySelector(".task-name-text")!.firstChild!.textContent === name,
    )!;
  const marks = (sock: FakeSocket) =>
    sock
      .frames()
      .filter((f) => f.type === "mark_seen")
      .map((f) => f.workspaceId);
  const newMessage = (workspaceId: string, id: string): unknown => ({
    type: "new_message",
    workspaceId,
    message: { ...settled(9), id },
  });

  it("marks the session on screen read, but not from a page in the background", () => {
    const sock = boot([settled(1)], { others: ["w2"] });
    expect(marks(sock)).toContain("w1");
    sock.sent = [];
    setVisibility("hidden");
    sock.receive(newMessage("w1", "n1"));
    expect(marks(sock)).toEqual([]);
    setVisibility("visible");
    expect(marks(sock)).toEqual(["w1"]);
    sock.sent = [];
    focused.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    sock.receive(newMessage("w1", "n2"));
    expect(marks(sock)).toEqual([]);
  });

  it("counts a session's new messages until any device shows it", () => {
    const sock = boot([settled(1)], { others: ["w2"] });
    sock.receive(newMessage("w2", "n1"));
    sock.receive(newMessage("w2", "n2"));
    expect(row("w2").querySelector(".unread-badge")!.textContent).toBe("2");
    sock.receive({ type: "workspace_seen", workspaceId: "w2" });
    expect(row("w2").querySelector(".unread-badge")).toBeNull();
  });

  const reconnect = (sock: FakeSocket) => {
    sock.drop();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    return FakeSocket.instances.at(-1)!;
  };

  it("marks again after a reconnect when a mark went into a dead socket", () => {
    const sock = boot([settled(1)]);
    setVisibility("hidden");
    sock.receive(newMessage("w1", "n1"));
    sock.close();
    setVisibility("visible");
    const next = reconnect(sock);
    act(() => next.open());
    next.receive({
      type: "init",
      workspaces: [
        {
          id: "w1",
          name: "w",
          project: "p",
          hostId: "local",
          cwd: "/tmp",
          agents: [AGENT],
          messages: [],
          createdAt: 1,
          unread: 1,
        },
      ],
      config: { presets: [], models: [], commands: [], hosts: {} },
      hosts: [],
    });
    expect(marks(next)).toContain("w1");
  });

  it("keeps a finished mark across a reconnect", () => {
    const sock = boot([settled(1)], { others: ["w2"] });
    sock.receive({ type: "workspace_seen", workspaceId: "w2" });
    sock.receive(newMessage("w2", "n1"));
    sock.receive({ type: "agent_busy", workspaceId: "w2", agentId: "a1" });
    sock.receive({ type: "agent_idle", workspaceId: "w2", agentId: "a1" });
    openSocket(reconnect(sock), [AGENT], ["w2"]);
    expect(row("w2").querySelector(".task-status")!.className).toContain("done");
  });

  it("reads nothing from a page left untouched for minutes", () => {
    boot([settled(1)]);
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    // The fake server never answers the liveness probe: talk to the socket
    // the app has now.
    const sock = FakeSocket.instances.at(-1)!;
    if (sock.readyState !== FakeSocket.OPEN) openSocket(sock, [AGENT]);
    sock.sent = [];
    sock.receive(newMessage("w1", "n1"));
    expect(marks(sock)).toEqual([]);
    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    expect(marks(sock)).toEqual(["w1"]);
  });

  it("drops a session's finished mark once another device has shown it", () => {
    const sock = boot([settled(1)], { others: ["w2", "w3"] });
    sock.receive(newMessage("w2", "n1"));
    for (const w of ["w2", "w3"]) {
      sock.receive({ type: "agent_busy", workspaceId: w, agentId: "a1" });
      sock.receive({ type: "agent_idle", workspaceId: w, agentId: "a1" });
    }
    expect(row("w2").querySelector(".task-status")!.className).toContain("done");
    // Nothing of w3 unread: a device was showing it as it ended.
    expect(row("w3").querySelector(".task-status")!.className).not.toContain("done");
    sock.receive({ type: "workspace_seen", workspaceId: "w2" });
    expect(row("w2").querySelector(".task-status")!.className).not.toContain("done");
  });

  it("reads nothing after reloading itself for a new build until someone touches the page", () => {
    sessionStorage.setItem(AUTO_RELOAD, "1");
    const sock = boot([settled(1)]);
    expect(marks(sock)).toEqual([]);
    act(() => {
      window.dispatchEvent(new Event("keydown"));
    });
    expect(marks(sock)).toEqual(["w1"]);
  });
});
