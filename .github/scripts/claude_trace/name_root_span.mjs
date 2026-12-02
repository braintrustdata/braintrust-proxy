export default function nameRootSpan(span, ctx) {
  const isRoot =
    span.span_id === span.root_span_id && !span.parent_span_ids?.length;
  if (!isRoot || ctx.operation !== "insert") {
    return span;
  }

  const name = ctx.env.BT_TRACE_ROOT_NAME;
  const renamedSpan = name ? { ...span, name } : span;
  if (ctx.env.BT_TRACE_PROJECT !== "add-new-model-agent-logs") {
    return renamedSpan;
  }

  const sessionId = span.metadata?.session_id;
  const nestedMetadata = span.metadata?.metadata ?? {};
  if (
    typeof sessionId !== "string" ||
    !sessionId.trim() ||
    typeof nestedMetadata !== "object" ||
    Array.isArray(nestedMetadata) ||
    nestedMetadata.user_id != null
  ) {
    return renamedSpan;
  }

  // The catalog project reads this legacy path for session grouping.
  return {
    ...renamedSpan,
    metadata: {
      ...span.metadata,
      metadata: { ...nestedMetadata, user_id: sessionId },
    },
  };
}
