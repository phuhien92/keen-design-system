// Chat. Its parts, states, props, and token bindings are in docs/components/chat.json. The state machine, the send
// gates, and the live-region text are in controller.ts and focus.ts; this file draws a snapshot and forwards events.
import {
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Icon } from "../../icons/Icon.tsx";
import { type ChatController, type ChatSnapshot, createChatController } from "./controller.ts";
import { type FocusWhere, focusAfterSend, focusTarget } from "./focus.ts";
import {
  type ChatAdapter,
  type ChatErrorDescription,
  type ChatLabels,
  type ChatMessage,
  type ChatRateLimit,
  defaultLabels,
} from "./types.ts";

export interface ChatHandle {
  send(text: string, detail?: string): boolean;
  append(message: Omit<ChatMessage, "id"> & { id?: string }): void;
  setDraft(text: string): void;
  focus(): void;
}

export interface ChatProps {
  adapter: ChatAdapter;
  initialMessages?: readonly ChatMessage[];
  onMessagesChange?: (messages: readonly ChatMessage[]) => void;
  onError?: (error: unknown) => void;
  labels?: Partial<ChatLabels>;
  suggestions?: readonly string[];
  online?: boolean;
  rateLimit?: ChatRateLimit | null;
  describeError?: (error: unknown) => ChatErrorDescription;
  showNames?: boolean;
  disabled?: boolean;
  header?: ReactNode;
  empty?: ReactNode;
  notice?: ReactNode;
  content?: (message: ChatMessage) => ReactNode;
  actions?: (message: ChatMessage) => ReactNode;
  leading?: ReactNode;
}

const sixLines = 6;
const disposal = new WeakMap<ChatController, ReturnType<typeof setTimeout>>();

function whereOf(element: Element | null): FocusWhere {
  const mark = element?.closest("[data-keen-where]")?.getAttribute("data-keen-where");
  return (mark as FocusWhere | null) ?? "other";
}

function clock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// A retryAt that does not change keeps the same limit object, so a host that builds the object inline each render
// does not reconfigure the controller (which would render again) on every pass.
function useStableLimit(limit: ChatRateLimit | null | undefined): ChatRateLimit | null | undefined {
  const kept = useRef(limit);
  const same = limit && kept.current && limit.retryAt?.getTime() === kept.current.retryAt?.getTime();
  if (!same) kept.current = limit;
  return kept.current;
}

function ChatView(
  {
    adapter,
    initialMessages,
    onMessagesChange,
    onError,
    labels: labelOverrides,
    suggestions = [],
    online = true,
    rateLimit = null,
    describeError,
    showNames = false,
    disabled = false,
    header,
    empty,
    notice,
    content,
    actions,
    leading,
  }: ChatProps,
  ref: Ref<ChatHandle>,
) {
  const labels: ChatLabels = { ...defaultLabels, ...labelOverrides };
  const labelKey = JSON.stringify(labelOverrides ?? {});
  const limit = useStableLimit(rateLimit);
  const inputId = useId();

  // The controller calls these wrappers, which read the newest props, so a changing callback never reconfigures it.
  const latest = useRef({ adapter, onMessagesChange, onError });
  latest.current = { adapter, onMessagesChange, onError };
  const [controller] = useState<ChatController>(() =>
    createChatController({
      adapter: { send: (request, signal) => latest.current.adapter.send(request, signal) },
      initialMessages,
      onMessagesChange: (list) => latest.current.onMessagesChange?.(list),
      onError: (error) => latest.current.onError?.(error),
      labels: labelOverrides,
      online,
      rateLimit: limit,
      disabled,
    }),
  );

  // Dispose is final, and StrictMode runs cleanup then setup again on the same instance, so dispose waits a tick.
  useEffect(() => {
    const timer = disposal.get(controller);
    if (timer !== undefined) clearTimeout(timer);
    return () =>
      void disposal.set(
        controller,
        setTimeout(() => controller.dispose(), 0),
      );
  }, [controller]);

  // Host signals reach the controller when their value changes; the key keeps an inline labels object from
  // reconfiguring (and so rendering again) on every pass.
  const configured = useRef("");
  useEffect(() => {
    const key = `${labelKey}|${online}|${disabled}|${limit?.retryAt?.getTime() ?? limit}`;
    if (key === configured.current) return;
    configured.current = key;
    controller.configure({ labels: labelOverrides, online, rateLimit: limit, disabled });
  });

  // Focus is read in the subscriber, before React removes the focused element, and applied after the DOM updates.
  const captured = useRef<FocusWhere>("other");
  const subscribe = useCallback(
    (listener: () => void) =>
      controller.subscribe(() => {
        captured.current = whereOf(document.activeElement);
        listener();
      }),
    [controller],
  );
  const snap = useSyncExternalStore(subscribe, controller.getSnapshot, controller.getSnapshot);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const before = useRef<ChatSnapshot>(snap);

  useLayoutEffect(() => {
    const target = focusTarget(before.current, snap, captured.current);
    before.current = snap;
    captured.current = "other";
    if (target === "input") inputRef.current?.focus();
    if (target === "notice") noticeRef.current?.focus();
  }, [snap]);

  // Say each announcement once: set its text into the live region, then tell the controller it was said.
  useEffect(() => {
    const last = snap.announcements.at(-1);
    if (!last) return;
    const region = liveRef.current;
    if (region) region.textContent = snap.announcements.map((a) => a.text).join(" ");
    controller.acknowledgeAnnouncements(last.id);
  }, [snap.announcements, controller]);

  // The input grows with its text to six lines, then scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the draft is what changes the height.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight) || el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight, lineHeight * sixLines)}px`;
  }, [snap.draft, snap.noticeShown]);

  // The log follows new content while it sits at the bottom, and stays put once the user scrolls up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: new messages and the pending reply trigger the follow.
  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [snap.messages, snap.phase]);

  const afterSend = (sent: boolean, from: FocusWhere) => {
    if (!sent) return;
    stuck.current = true;
    if (focusAfterSend(from)) inputRef.current?.focus();
  };

  useImperativeHandle(
    ref,
    () => ({
      send: (text, detail) => {
        stuck.current = true;
        return controller.send(text, detail);
      },
      append: (message) => controller.append(message),
      setDraft: (text) => controller.setDraft(text),
      focus: () => inputRef.current?.focus(),
    }),
    [controller],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && snap.showsStop) {
      controller.stop();
      return;
    }
    if (event.currentTarget !== inputRef.current || event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    afterSend(controller.submitDraft(), "input");
  };

  let errorText: ChatErrorDescription | null = null;
  if (snap.showsRetry) {
    errorText =
      snap.phase === "error-mid-stream"
        ? { title: labels.interruptedTitle, detail: labels.interruptedDetail }
        : { title: labels.errorTitle, detail: labels.errorDetail };
    if (describeError) {
      try {
        errorText = describeError(snap.error);
      } catch {
        // The default labels stay.
      }
    }
  }

  const last = snap.messages.at(-1);
  const streamingId = snap.phase === "streaming" ? last?.id : undefined;
  const stoppedBare = snap.phase === "stopped" && last?.role === "user";
  const aria = snap.disabled ? true : undefined;

  const nameLine = (who: string, detail?: string) =>
    showNames ? (
      <span className="keen-chat-name">{detail ? `${who} · ${detail}` : who}</span>
    ) : (
      <span className="keen-chat-visually-hidden">{who}</span>
    );

  const send = (text: string) => afterSend(controller.send(text), "suggestion");

  return (
    <section data-keen-root="" className="keen-chat" aria-label={labels.title}>
      <header className="keen-chat-header">{header ?? <span className="keen-chat-title">{labels.title}</span>}</header>

      {!snap.online && (
        <div className="keen-chat-offline" role="status">
          <Icon name="wifi-off" size="sm" />
          <div>
            <div className="keen-chat-offline-title">{labels.offlineTitle}</div>
            <div className="keen-chat-offline-detail">{labels.offlineDetail}</div>
          </div>
        </div>
      )}

      {/* biome-ignore lint/a11y/useSemanticElements: the contract names the log a div > ol region. */}
      <div
        className="keen-chat-log"
        ref={logRef}
        role="region"
        aria-label={labels.conversation}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the log.
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
        }}
      >
        {snap.messages.length === 0 && snap.phase === "idle" && (
          <div className="keen-chat-empty">
            {empty ?? (
              <>
                <div className="keen-chat-empty-icon">
                  <Icon name="sparkles" />
                </div>
                <div className="keen-chat-empty-title">{labels.emptyTitle}</div>
                <div className="keen-chat-empty-body">{labels.emptyBody}</div>
              </>
            )}
            {suggestions.length > 0 && (
              <div className="keen-chat-suggestions">
                {suggestions.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="keen-chat-suggestion"
                    data-keen-where="suggestion"
                    aria-disabled={snap.sendBlocked ? true : undefined}
                    onClick={() => send(text)}
                  >
                    {text}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <ol className="keen-chat-messages">
          {snap.messages.map((message) => {
            const user = message.role === "user";
            const who = user ? labels.userName : labels.assistantName;
            return (
              <li key={message.id} className={`keen-chat-message keen-chat-message-${message.role}`}>
                {nameLine(who, message.detail)}
                <div className="keen-chat-bubble" aria-busy={message.id === streamingId ? true : undefined}>
                  {content ? content(message) : message.content}
                </div>
                {message.status === "stopped" && <div className="keen-chat-status">{labels.stopped}</div>}
                {!user && message.id !== streamingId && message.status !== "stopped" && message.status !== "error" && actions && (
                  <div className="keen-chat-actions">{actions(message)}</div>
                )}
              </li>
            );
          })}
          {snap.phase === "loading" && (
            <li className="keen-chat-message keen-chat-message-pending">
              <div className="keen-chat-bubble">
                <span className="keen-chat-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                {labels.thinking}
              </div>
            </li>
          )}
          {stoppedBare && (
            <li className="keen-chat-message keen-chat-message-assistant">
              <div className="keen-chat-status">{labels.stopped}</div>
            </li>
          )}
          {errorText && (
            <li className="keen-chat-error-item">
              <div className="keen-chat-error" role="alert">
                <Icon name="circle-alert" />
                <div className="keen-chat-error-text">
                  <div className="keen-chat-error-title">{errorText.title}</div>
                  {errorText.detail && <div className="keen-chat-error-detail">{errorText.detail}</div>}
                </div>
                <button
                  type="button"
                  className="keen-chat-retry"
                  data-keen-where="retry"
                  aria-disabled={snap.sendBlocked ? true : undefined}
                  onClick={() => void controller.retry()}
                >
                  <Icon name="rotate-ccw" size="sm" />
                  {labels.retry}
                </button>
              </div>
            </li>
          )}
        </ol>
      </div>

      {notice ? <div className="keen-chat-notice">{notice}</div> : null}

      <form
        className="keen-chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          afterSend(controller.submitDraft(), whereOf(document.activeElement));
        }}
      >
        {snap.noticeShown ? (
          <div className="keen-chat-limit" role="status" tabIndex={-1} ref={noticeRef} data-keen-where="notice">
            <Icon name="clock-4" />
            <div>
              <div className="keen-chat-limit-title">{labels.rateLimitTitle}</div>
              {snap.remainingMs === null ? (
                <div>{labels.rateLimitDetail}</div>
              ) : (
                <>
                  <div aria-hidden="true">{labels.rateLimitCountdown.replace("{time}", clock(snap.remainingMs))}</div>
                  <div className="keen-chat-visually-hidden">
                    {labels.rateLimitUntil.replace(
                      "{time}",
                      limit?.retryAt?.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) ?? "",
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="keen-chat-field">
            {leading ? (
              <div className="keen-chat-leading" data-keen-where="leading">
                {leading}
              </div>
            ) : null}
            <label className="keen-chat-visually-hidden" htmlFor={inputId}>
              {labels.input}
            </label>
            <textarea
              id={inputId}
              ref={inputRef}
              className="keen-chat-input"
              data-keen-where="input"
              rows={1}
              value={snap.draft}
              placeholder={labels.placeholder}
              aria-disabled={aria}
              onChange={(event) => controller.setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            {snap.showsStop ? (
              <button
                type="button"
                className="keen-chat-stop"
                data-keen-where="stop"
                onClick={() => controller.stop()}
                onKeyDown={onKeyDown}
              >
                <Icon name="square" size="sm" />
                {labels.stop}
              </button>
            ) : (
              <button
                type="submit"
                className="keen-chat-send"
                data-keen-where="send"
                aria-label={labels.send}
                disabled={snap.draft.trim() === ""}
                aria-disabled={snap.sendBlocked ? true : undefined}
              >
                <Icon name="arrow-up" />
              </button>
            )}
          </div>
        )}
      </form>

      <div className="keen-chat-visually-hidden" aria-live="polite" ref={liveRef} />
    </section>
  );
}

export const Chat = forwardRef(ChatView);
