import type { SubagentCompletionMode } from "./spawn/subagent-system-prompt.js";

/**
 * Core-owned fact: this child may produce requester-visible channel follow-up.
 * Quiet, collector, and parent-target (private requester turn) runs are silent.
 * Announce and thread-direct runs are public.
 * Missing facts fail closed.
 */
export function resolveSubagentPublicPresentation(params: {
  completionMode?: SubagentCompletionMode;
  completionTarget?: "parent";
  expectsCompletionMessage?: boolean;
}): boolean {
  const { completionMode } = params;
  if (params.completionTarget === "parent") {
    return false;
  }
  if (completionMode === "quiet" || completionMode === "collector") {
    return false;
  }
  return (
    completionMode === "announce" ||
    completionMode === "thread-direct" ||
    params.expectsCompletionMessage === true
  );
}
