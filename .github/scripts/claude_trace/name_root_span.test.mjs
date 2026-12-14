import assert from "node:assert/strict";
import { test } from "node:test";
import transformSpan from "./name_root_span.mjs";

const catalogPath =
  "/home/runner/work/braintrust-proxy/braintrust-proxy/packages/proxy/schema/model_list.json";
const edit = {
  span_id: "edit",
  root_span_id: "root",
  parent_span_ids: ["root"],
  output: {
    filePath: catalogPath,
    oldString: '"max_input_tokens": 8192',
    newString: '"max_input_tokens": 4096',
    structuredPatch: [{ lines: ["-8192", "+4096"] }],
    originalFile: "a".repeat(1_790_203),
  },
};

for (const operation of ["insert", "merge"]) {
  test(`drops the original catalog from an edit ${operation}`, () => {
    const { originalFile, ...expectedOutput } = edit.output;
    const result = transformSpan(edit, { operation, env: {} });

    assert.equal(Object.hasOwn(result.output, "originalFile"), false);
    assert.deepEqual(result, { ...edit, output: expectedOutput });
    assert.equal(edit.output.originalFile, originalFile);
  });
}

test("preserves failed edits, edits to other files, and spans without output", () => {
  const ctx = { operation: "merge", env: {} };
  const failedEdit = { ...edit, error: "edit failed" };
  const otherEdit = {
    ...edit,
    output: { ...edit.output, filePath: "/tmp/model_list.json" },
  };
  const partialEdit = { ...edit, output: undefined };

  for (const span of [failedEdit, otherEdit, partialEdit]) {
    assert.equal(transformSpan(span, ctx), span);
  }
});

test("renames the root span on insert", () => {
  const root = { span_id: "root", root_span_id: "root", name: "Claude Code" };
  const env = { BT_TRACE_ROOT_NAME: "Update model catalog" };

  assert.deepEqual(transformSpan(root, { operation: "insert", env }), {
    ...root,
    name: env.BT_TRACE_ROOT_NAME,
  });
  assert.equal(transformSpan(root, { operation: "merge", env }), root);
  assert.equal(transformSpan(root, { operation: "insert", env: {} }), root);
});
