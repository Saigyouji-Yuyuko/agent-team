import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "a message sent while a turn runs joins it: agy answers the prompt it ran and goes on under the new one, the reply so far ending there",
  // The recording account's agy offers no Flash.
  model: "agy/gemini-4-carbon",
  steps: [
    send(
      "Do these steps in order, one tool call each: 1) Create the file a.txt containing exactly the line `one`. 2) Create the file b.txt containing exactly the line `two`. 3) Run the shell command `cat a.txt b.txt` in the foreground with run_command. Then reply with the words it printed, separated by spaces, and nothing else.",
    ),
    wait({ frame: `"name":"write_file"` }),
    send("One more thing for the same reply: after the words, add the word banana."),
    wait("idle"),
  ],
  verify(r) {
    expect(r.messages.map((m) => `${m.kind} ${m.status}`)).toEqual([
      "system done",
      "user done",
      "agent done",
      "user done",
      "agent done",
    ]);
    const [before, after] = agentMessages(r);
    // The call running as the message came stays with the reply it began in.
    expect(before.events!.some((e) => e.kind === "tool_use" && e.toolName === "Write")).toBe(true);
    expect(after.content.trim()).toBe("one two banana");
    // Both are prompts of agy's: it answers the first, end_turn, as the
    // second goes in, and the turn goes on under that one.
    const prompts = r.sent.filter((s) => s.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(r.sent.some((s) => s.method === "session/cancel")).toBe(false);
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].usage.turns).toBe(1);
    // Idle once: the first prompt's answer ended no turn.
    expect(r.states).toEqual(["idle"]);
  },
});
