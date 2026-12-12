import { expect } from "vitest";
import { fixture, send, wait, agentMessages } from "../fixture.ts";

export default fixture({
  description: "a subagent's card: its spawn, its work and its answer, and the wait for it",
  model: "gpt-6.3-astra",
  steps: [
    send(
      "Spawn exactly one subagent with the task name `counter`. Its task: run the shell command `ls /etc | wc -l`, then read the first line of /etc/hostname, and answer with both results in one sentence. Wait for it to finish, then reply to me with its answer in one short sentence. Do not run any command yourself.",
    ),
    wait("idle"),
  ],
  verify(r) {
    const [m] = agentMessages(r);
    expect(agentMessages(r)).toHaveLength(1);
    // codex reports the spawn as the subagent's activity, not a call: the
    // card is named by its task, its model and effort where Claude puts the
    // agent's type.
    const card = m.events!.find((e) => e.kind === "subagent_start")!.subagent!;
    expect(card).toMatchObject({
      description: "counter",
      agentType: "gpt-6.3-astra · low",
      status: "completed",
    });
    // Its own thread: every call, as the agent's would show, and its answer.
    const calls = card.events!.filter((e) => e.kind === "tool_use");
    expect(calls.map((e) => e.toolName)).toEqual(["Bash"]);
    expect(calls[0].toolResult).toContain("242");
    expect(card.summary).toContain("242 listed entries");
    expect(card.usage).toMatchObject({ toolUses: 1 });
    expect(card.usage!.totalTokens).toBeGreaterThan(0);
    expect(card.usage!.inputTokens).toBeGreaterThanOrEqual(card.usage!.totalTokens);
    // The agent's wait is a card of its own, and its label while it lasts.
    const wait = m.events!.find((e) => e.kind === "tool_use" && e.toolName === "Wait");
    expect(wait?.content).toBe("**Wait** for subagents");
    expect(r.activities).toEqual(["waiting on subagents", null]);
  },
});
