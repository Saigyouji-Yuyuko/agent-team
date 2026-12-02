import { expect } from "vitest";
import { agentMessages, fixture, interrupt, send, wait } from "../fixture.ts";

export default fixture({
  description: "Stop cancels the running turn and its command; the next turn runs on",
  steps: [
    send(
      "Run the shell command `sleep 30 && echo late` in the foreground, then reply with the single word done.",
    ),
    wait({ frame: `"title":"bash"` }),
    wait(2000),
    interrupt(),
    wait("result"),
    send("Reply with the single word ok."),
    wait("idle"),
  ],
  verify(r) {
    expect(agentMessages(r)).toHaveLength(2);
    const [stopped, next] = agentMessages(r);
    expect(stopped.content).toContain("interrupted");
    const call = stopped.events!.find((e) => e.kind === "tool_use");
    expect(call?.content).toContain("sleep 30");
    // dsh fails the call ("Error: tool call aborted") before it answers
    // the prompt cancelled.
    expect(call?.toolResult).toBe("Interrupted");
    expect(r.sent.some((s) => s.method === "session/cancel")).toBe(true);
    expect(next.content.trim().toLowerCase()).toBe("ok");
  },
});
