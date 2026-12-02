import assert from "node:assert/strict";
import { test } from "node:test";
import nameRootSpan from "./name_root_span.mjs";

const root = {
  span_id: "root",
  root_span_id: "root",
  name: "claude-code",
  metadata: { source: "claude-code", session_id: "session-1" },
};
const context = {
  operation: "insert",
  env: {
    BT_TRACE_ROOT_NAME: "provider/model · run 1",
    BT_TRACE_PROJECT: "add-new-model-agent-logs",
  },
};

test("adds the session field used for counting and preserves trace metadata", () => {
  const span = {
    ...root,
    metadata: { ...root.metadata, metadata: { workflow: "catalog" } },
  };
  assert.deepEqual(nameRootSpan(span, context), {
    ...span,
    name: context.env.BT_TRACE_ROOT_NAME,
    metadata: {
      ...span.metadata,
      metadata: { workflow: "catalog", user_id: "session-1" },
    },
  });
  assert.deepEqual(span.metadata.metadata, { workflow: "catalog" });
});

test("creates nested metadata even when there is no root name to set", () => {
  const env = { BT_TRACE_PROJECT: context.env.BT_TRACE_PROJECT };
  assert.deepEqual(nameRootSpan(root, { ...context, env }), {
    ...root,
    metadata: { ...root.metadata, metadata: { user_id: "session-1" } },
  });
});

test("keeps the existing session field or skips spans lacking a native ID", () => {
  for (const metadata of [
    { ...root.metadata, metadata: { user_id: "existing-session" } },
    { metadata: { user_id: "older-session" } },
    { session_id: "" },
    { ...root.metadata, metadata: "unexpected nested value" },
  ]) {
    const span = { ...root, metadata };
    assert.deepEqual(nameRootSpan(span, context), {
      ...span,
      name: context.env.BT_TRACE_ROOT_NAME,
    });
  }
});

test("leaves child spans and merges untouched and still renames other roots", () => {
  const child = { ...root, span_id: "child", parent_span_ids: ["root"] };
  assert.equal(nameRootSpan(child, context), child);
  assert.equal(nameRootSpan(root, { ...context, operation: "merge" }), root);
  const env = {
    BT_TRACE_PROJECT: "sync-models",
    BT_TRACE_ROOT_NAME: "Other workflow",
  };
  assert.deepEqual(nameRootSpan(root, { ...context, env }), {
    ...root,
    name: env.BT_TRACE_ROOT_NAME,
  });
});
