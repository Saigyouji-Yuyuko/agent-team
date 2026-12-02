import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description: "at high effort dsh sends its thoughts, each whole; a command that fails",
  effort: "high",
  steps: [
    send(
      "Run the shell command `cat no-such-file.txt` in the foreground. Then work out what 17 times 23 is and reply with the product alone, nothing else.",
    ),
    wait("idle"),
  ],
  verify(r) {
    const [reply] = agentMessages(r);
    expect(reply.content).toContain("391");
    expect(reply.events!.some((e) => e.kind === "thinking")).toBe(true);
    const call = reply.events!.find((e) => e.kind === "tool_use");
    expect(call?.toolName).toBe("Bash");
    expect(call?.toolResult).toContain("no-such-file.txt");
  },
});
