const catalogPath = /(^|\/)packages\/proxy\/schema\/model_list\.json$/;

export default function nameRootSpan(span, ctx) {
  const name = ctx.env.BT_TRACE_ROOT_NAME;
  const isRoot =
    span.span_id === span.root_span_id && !span.parent_span_ids?.length;

  // An edit can arrive as a merge with only the output and span IDs.
  const output = span.output;
  if (
    !isRoot &&
    span.error == null &&
    typeof output?.originalFile === "string" &&
    typeof output.filePath === "string" &&
    catalogPath.test(output.filePath) &&
    Array.isArray(output.structuredPatch)
  ) {
    const { originalFile, ...editOutput } = output;
    return { ...span, output: editOutput };
  }

  if (!name || !isRoot || ctx.operation !== "insert") {
    return span;
  }
  return { ...span, name };
}
