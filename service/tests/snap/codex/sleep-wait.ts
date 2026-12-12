import { expect } from "vitest";
import { fixture, send, wait, agentMessages } from "../fixture.ts";

export default fixture({
  description: "codex's own waits: a sleep, and a command that outlives its first wait",
  model: "gpt-6.3-astra",
  steps: [
    send(
      "Do these in order and nothing else. 1) Use your sleep tool to pause for 20 seconds (not a shell sleep). 2) Start the shell command `for i in 1 2 3 4; do echo tick $i; sleep 5; done` with a short initial wait (about 2 seconds), so it keeps running, then wait for it to finish with your wait tool rather than starting another command. 3) Reply with the last line it printed.",
    ),
    wait("idle"),
  ],
  verify(r) {
    const [m] = agentMessages(r);
    const calls = m.events!.filter((e) => e.kind === "tool_use");
    // codex's sleep tool is an item of its own: a card, and the agent's
    // label until it ends.
    expect(calls[0]).toMatchObject({ toolName: "Sleep", content: "**Sleep** 20s" });
    expect(calls[0].durationMs).toBe(20000);
    expect(r.activities).toHaveLength(2);
    expect(r.activities[0]).toMatch(/^sleeping until \d\d:\d\d/);
    expect(r.activities[1]).toBeNull();
    // A command left running and then waited on is one call from start to
    // end: its output whole, the line before item/started included.
    expect(calls[1].toolName).toBe("Bash");
    expect(calls[1].toolResult).toBe("tick 1\ntick 2\ntick 3\ntick 4\n");
    expect(calls[1].durationMs).toBe(19875);
    expect(m.content.trim().endsWith("tick 4")).toBe(true);
  },
});
