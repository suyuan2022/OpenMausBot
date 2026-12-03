import { describe, expect, it } from "vitest";
import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import { slimTailPage } from "./slim-tail.ts";

describe("slimTailPage", () => {
  it("drops plain activity tool.output and marks clipped while preserving relay, comm, and workflow outputs", () => {
    const page = {
      activeLeafId: "m6",
      hasMore: true,
      messages: [
        { id: "m1", role: "user", kind: "text", text: "hi" },
        { id: "m2", role: "bot", kind: "activity", tool: { name: "Bash", input: "ls", output: "a".repeat(900), ok: true } },
        { id: "m3", role: "bot", kind: "activity", relay: true, tool: { name: "Relay", output: "keep relay", ok: true } },
        { id: "m4", role: "bot", kind: "activity", comm: { peer: "b" }, tool: { name: "Ask", output: "keep comm", ok: true } },
        { id: "m5", role: "bot", kind: "activity", tool: { name: "run_step", input: JSON.stringify({ [RUN_STEP_MARK]: "r1", step: "s1", name: "w" }), output: JSON.stringify({ state: "not_taken" }), ok: true } },
        { id: "m6", role: "bot", kind: "activity", tool: { name: "agents__workflow_edit", input: JSON.stringify({ name: "w" }), output: 'updated; undo "12345678-1234-1234-1234-1234567890ab"', ok: true } },
      ],
    };
    const slim = slimTailPage(page);
    expect(slim.messages.map((m: any) => m.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect((slim.messages[1] as any).tool).toEqual({ name: "Bash", input: "ls", output: "", clipped: true, ok: true });
    expect((slim.messages[2] as any).tool.output).toBe("keep relay");
    expect((slim.messages[3] as any).tool.output).toBe("keep comm");
    expect((slim.messages[4] as any).tool.output).toBe(JSON.stringify({ state: "not_taken" }));
    expect((slim.messages[5] as any).tool.output).toContain("12345678-1234-1234-1234-1234567890ab");
  });

  it("returns the original page untouched when no row has a trimmable tool output", () => {
    const page = {
      activeLeafId: "m1",
      messages: [{ id: "m1", role: "bot", kind: "text", text: "done" }],
    };
    expect(slimTailPage(page)).toBe(page);
  });
});
