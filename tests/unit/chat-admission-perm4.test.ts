import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  admitChatStructure,
  ChatAdmissionController,
  CHAT_HEAVY_TOOL_COUNT,
} from "../../src/shared/middleware/chatBodyAdmission.ts";

function toolDefinitions(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_value, index) => ({
    name: `tool_${index}`,
    description: "d",
    input_schema: { type: "object", properties: {} },
  }));
}

function bodyWithTools(count: number): Record<string, unknown> {
  return {
    messages: [{ role: "user", content: "hi" }],
    tools: toolDefinitions(count),
  };
}

describe("PERM-4 heavy classification by tool count", () => {
  it("raises the default tool threshold to 200", () => {
    assert.equal(CHAT_HEAVY_TOOL_COUNT, 200);
  });

  it("admits six concurrent 142-tool requests without a queue_timeout 503", async () => {
    const controller = new ChatAdmissionController(6, 4 * 1024 * 1024, 2, () => {});
    const body = bodyWithTools(142);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => admitChatStructure(body, null, { controller, queueMs: 0 }))
    );
    for (const result of results) {
      assert.equal(result.admit, true, "142-tool request must not be shed");
      if (result.admit) {
        assert.equal(result.lease, null, "142-tool request must not consume a heavy lease");
        result.lease?.release();
      }
    }
    assert.equal(controller.activeHeavy, 0);
  });

  it("still classifies a realistic 142-tool payload above 32k tokens as heavy", async () => {
    const controller = new ChatAdmissionController(1, 4 * 1024 * 1024, 0, () => {});
    const tools = Array.from({ length: 142 }, (_value, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(1_200),
      input_schema: { type: "object", properties: {} },
    }));
    const body = { messages: [{ role: "user", content: "hi" }], tools };
    const result = await admitChatStructure(body, null, { controller, queueMs: 0 });
    assert.equal(result.admit, true);
    assert.ok(result.admit && result.lease, "large tool schemas must still take a heavy lease");
    if (result.admit && result.lease) result.lease.release();
  });

  it("still classifies a 201-tool request as heavy", async () => {
    const controller = new ChatAdmissionController(1, 4 * 1024 * 1024, 0, () => {});
    const first = await admitChatStructure(bodyWithTools(201), null, { controller, queueMs: 0 });
    assert.equal(first.admit, true);
    assert.ok(first.admit && first.lease, "201-tool request must acquire a heavy lease");

    const second = await admitChatStructure(bodyWithTools(201), null, {
      controller,
      queueMs: 0,
      heapPressureCheck: () => true,
    });
    assert.equal(second.admit, false, "capacity is exhausted, so the second request must shed");

    if (first.admit && first.lease) first.lease.release();
    assert.equal(controller.activeHeavy, 0);
  });
});
