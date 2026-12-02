import { expect } from "vitest";
import { agentMessages, end, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "a turn of file edits, a command and a panel tool call; after a server restart the conversation resumes in a new dsh, the panel's instructions not given again",
  tools: [
    {
      name: "report",
      description: "Report a line of text to the user.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      reply: "Reported.",
    },
  ],
  instructions: "The panel's code word is quokka.",
  steps: [
    send(
      "Do these steps in order, one tool call each: 1) Create the file notes.txt containing exactly the line `hello`. 2) Edit notes.txt so that `hello` becomes `world`. 3) Run the shell command `cat notes.txt` in the foreground. 4) Call the report tool of the panel MCP server with the text `checked`. Then reply with the single word notes.txt now contains, nothing else.",
    ),
    wait("idle"),
    end(),
    send(
      "Which word does notes.txt contain now, and what is the panel's code word? Answer from memory as the two words separated by a space, nothing else; use no tool.",
    ),
    wait("idle"),
  ],
  verify(r) {
    const [first, second] = agentMessages(r);
    // The model opened with a line of its own; a message's text after tool
    // calls is a new paragraph.
    expect(first.content).toBe("I'll do these in order.\n\nworld");
    const calls = first.events!.filter((e) => e.kind === "tool_use");
    expect(calls.map((c) => c.toolName)).toEqual(["Write", "Edit", "Bash", "mcp__panel__report"]);
    expect(calls[2].content).toContain("cat notes.txt");
    expect(calls[2].toolResult).toBe("world");
    expect(calls[3].toolResult).toBe("Reported.");
    expect(second.content.trim().toLowerCase()).toBe("world quokka");
    // The restarted server's dsh resumes the conversation by id.
    expect(r.sessions).toHaveLength(2);
    expect(r.sessions[1].sessionId).toBe(r.sessions[0].sessionId);
    expect(r.sent.filter((s) => s.method === "session/resume")).toHaveLength(1);
    // dsh takes no instructions beside its own: the panel's go with the
    // first prompt, and not again with one of the same conversation.
    const prompts = r.sent
      .filter((s) => s.method === "session/prompt")
      .map((s) => JSON.stringify(s.params));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("<panel_instructions>");
    expect(prompts[1]).not.toContain("<panel_instructions>");
    // The context is dsh's last usage_update; a prompt's answer has no usage.
    expect(first.context?.window).toBe(1048576);
    expect(first.context!.tokens).toBeGreaterThan(0);
  },
});
