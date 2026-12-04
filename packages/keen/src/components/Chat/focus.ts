// Where focus goes when the controls under it change. The view reads document.activeElement before it applies a
// snapshot (the element is gone afterwards) and calls focusTarget with it. Keen never moves focus for streaming,
// completion, or errors.
export type FocusWhere = "input" | "send" | "stop" | "retry" | "suggestion" | "leading" | "notice" | "other";

export interface ControlsView {
  showsStop: boolean;
  showsRetry: boolean;
  /** ChatSnapshot.noticeShown: the rate-limit notice has actually replaced the input. */
  noticeShown: boolean;
}

/** `before` and `after` describe the controls on each side of one snapshot change; `active` is where focus was. */
export function focusTarget(before: ControlsView, after: ControlsView, active: FocusWhere): "input" | "notice" | null {
  const inComposer = active === "input" || active === "send" || active === "stop" || active === "leading";
  if (!before.noticeShown && after.noticeShown && inComposer) return "notice";
  if (before.noticeShown && !after.noticeShown && active === "notice") return "input";
  if (before.showsStop && !after.showsStop && active === "stop") return "input";
  if (before.showsRetry && !after.showsRetry && active === "retry") return "input";
  return null;
}

/** After a send from the input, Send, or a suggestion focus is in the input; a host's handle.send moves nothing. */
export function focusAfterSend(active: FocusWhere): "input" | null {
  return active === "input" || active === "send" || active === "suggestion" ? "input" : null;
}
