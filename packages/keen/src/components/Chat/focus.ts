// Where focus goes when the controls under it change. The view reads document.activeElement and calls focusTarget
// after each snapshot; Keen never moves focus for streaming, completion, or errors.
export type FocusWhere = "input" | "send" | "stop" | "retry" | "suggestion" | "notice" | "other";

export interface ControlsView {
  showsStop: boolean;
  showsRetry: boolean;
  rateLimited: boolean;
}

/** `before` and `after` describe the controls on each side of one snapshot change; `active` is where focus is now. */
export function focusTarget(before: ControlsView, after: ControlsView, active: FocusWhere): "input" | "notice" | null {
  const inComposer = active === "input" || active === "send" || active === "stop";
  if (!before.rateLimited && after.rateLimited && inComposer) return "notice";
  if (before.rateLimited && !after.rateLimited && active === "notice") return "input";
  if (before.showsStop && !after.showsStop && active === "stop") return "input";
  if (before.showsRetry && !after.showsRetry && active === "retry") return "input";
  return null;
}

/** After a send from the input, Send, or a suggestion focus is in the input; a host's handle.send moves nothing. */
export function focusAfterSend(active: FocusWhere): "input" | null {
  return active === "input" || active === "send" || active === "suggestion" ? "input" : null;
}
