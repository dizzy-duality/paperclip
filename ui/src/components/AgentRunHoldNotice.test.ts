import { describe, expect, it } from "vitest";
import { describeAgentRunHold } from "./AgentRunHoldNotice";

describe("describeAgentRunHold", () => {
  it("describes an off-hours hold with singular and plural run counts", () => {
    expect(describeAgentRunHold({ reason: "off_hours", until: null, heldRuns: 1 }, "codex"))
      .toBe("Held: outside codex's active hours. 1 run waiting.");
    expect(describeAgentRunHold({ reason: "off_hours", until: null, heldRuns: 2 }, "codex"))
      .toBe("Held: outside codex's active hours. 2 runs waiting.");
  });
});
