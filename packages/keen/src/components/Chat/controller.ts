// Chat's behavior without a view: the state machine in docs/components/chat.json, the adapter run with Stop and Retry,
// the send gates (online, rate limit, disabled), and what the live region says. The view subscribes to snapshots
// (useSyncExternalStore-shaped) and renders them.
import { type Announcer, createAnnouncer } from "./announcer.ts";
import { type ChatAdapter, type ChatLabels, type ChatMessage, type ChatRateLimit, defaultLabels } from "./types.ts";

export type ChatPhase = "idle" | "loading" | "streaming" | "error" | "error-mid-stream" | "stopped";
export type ChatState = ChatPhase | "empty" | "completed" | "rate-limited" | "offline";

export interface Announcement {
  id: number;
  text: string;
}

export interface ChatSnapshot {
  messages: readonly ChatMessage[];
  /** The conversation's own phase; rate limit and offline are signals laid over it. */
  phase: ChatPhase;
  /** The contract state: rate-limited, then offline, win over an idle or finished phase. */
  state: ChatState;
  draft: string;
  /** The adapter error behind error and error-mid-stream, for describeError. */
  error: unknown;
  online: boolean;
  rateLimited: boolean;
  /** True while the rate-limit notice replaces the input: a limit applies and no reply is running. */
  noticeShown: boolean;
  /** Time left until retryAt, refreshed about every second while the limit applies; null without a retryAt. */
  remainingMs: number | null;
  disabled: boolean;
  /** True when the controls that send are inert: offline, rate limited, or disabled. */
  sendBlocked: boolean;
  showsStop: boolean;
  showsRetry: boolean;
  /** Not yet said. The view says each entry once, then passes its id to acknowledgeAnnouncements. */
  announcements: readonly Announcement[];
}

export interface ChatControllerOptions {
  adapter: ChatAdapter;
  initialMessages?: readonly ChatMessage[];
  onMessagesChange?: (messages: readonly ChatMessage[]) => void;
  onError?: (error: unknown) => void;
  labels?: Partial<ChatLabels>;
  online?: boolean;
  rateLimit?: ChatRateLimit | null;
  disabled?: boolean;
}

export interface ChatController {
  getSnapshot(): ChatSnapshot;
  subscribe(listener: () => void): () => void;
  /** Sends as the user. False, doing nothing, while a reply runs or a gate applies, or when the text is blank. */
  send(text: string, detail?: string): boolean;
  /** Sends the draft and clears it on success. */
  submitDraft(): boolean;
  setDraft(text: string): void;
  stop(): void;
  retry(): boolean;
  /** Drops the announcements the view has said, through the given id. */
  acknowledgeAnnouncements(throughId: number): void;
  /** Adds a message to the log without calling the adapter. */
  append(message: Omit<ChatMessage, "id"> & { id?: string }): void;
  /** Takes new props: callbacks, adapter, labels, and the host signals. */
  configure(options: Partial<Omit<ChatControllerOptions, "initialMessages">>): void;
  dispose(): void;
}

// A host callback that throws must not undo or skip a transition that is already committed, nor count as an adapter
// failure. The error surfaces on its own tick instead.
function host(call: (() => void) | undefined) {
  try {
    call?.();
  } catch (thrown) {
    queueMicrotask(() => {
      throw thrown;
    });
  }
}

// One reply in flight. `request` is what the adapter was given, kept so Retry resends exactly it.
interface Run {
  abort: AbortController;
  announcer: Announcer;
  request: readonly ChatMessage[];
  assistantId?: string;
}

export function createChatController(initial: ChatControllerOptions): ChatController {
  let options = { ...initial };
  let messages: readonly ChatMessage[] = initial.initialMessages ?? [];
  let phase: ChatPhase = "idle";
  let draft = "";
  let error: unknown;
  let failed: { request: readonly ChatMessage[]; partialId?: string } | undefined;
  let announcements: readonly Announcement[] = [];
  let announced = 0;
  let run: Run | null = null;
  let wasLimited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let snapshot: ChatSnapshot;
  const listeners = new Set<() => void>();

  const labels = (): ChatLabels => ({ ...defaultLabels, ...options.labels });
  const online = () => options.online ?? true;
  const disabled = () => options.disabled ?? false;
  const running = () => phase === "loading" || phase === "streaming";

  function remaining(): number | null {
    const retryAt = options.rateLimit?.retryAt;
    return retryAt ? retryAt.getTime() - Date.now() : null;
  }

  function limitApplies(): boolean {
    if (!options.rateLimit) return false;
    const left = remaining();
    return left === null || left > 0;
  }

  function say(text: string | null) {
    if (text) announcements = [...announcements, { id: ++announced, text }];
  }

  function build(): ChatSnapshot {
    const rateLimited = limitApplies();
    let state: ChatState;
    if (running()) state = phase;
    else if (rateLimited) state = "rate-limited";
    else if (!online()) state = "offline";
    else if (phase === "idle") state = messages.length === 0 ? "empty" : "completed";
    else state = phase;
    return {
      messages,
      phase,
      state,
      draft,
      error,
      online: online(),
      rateLimited,
      noticeShown: rateLimited && !running(),
      remainingMs: rateLimited ? remaining() : null,
      disabled: disabled(),
      sendBlocked: !online() || rateLimited || disabled(),
      showsStop: running(),
      showsRetry: phase === "error" || phase === "error-mid-stream",
      announcements,
    };
  }

  // Every change goes through here, so the limit's lift announcement and its clock stay in step. The timer fires at
  // most a second ahead and publishes again, which both refreshes the countdown and keeps any delay far below the
  // runtime's timer ceiling.
  function publish() {
    const limited = limitApplies();
    if (wasLimited && !limited) say(labels().rateLimitLifted);
    wasLimited = limited;
    clearTimeout(timer);
    const left = remaining();
    if (limited && left !== null) timer = setTimeout(publish, Math.min(1000, left + 1));
    snapshot = build();
    for (const listener of listeners) listener();
  }

  function newId(): string {
    for (;;) {
      const id = `keen-message-${++nextId}`;
      if (!messages.some((m) => m.id === id)) return id;
    }
  }

  function canSend(): boolean {
    return !running() && online() && !limitApplies() && !disabled();
  }

  function assistantText(current: Run): string {
    return messages.find((m) => m.id === current.assistantId)?.content ?? "";
  }

  function patchAssistant(current: Run, patch: Partial<ChatMessage>) {
    messages = messages.map((m) => (m.id === current.assistantId ? { ...m, ...patch } : m));
  }

  // Commits the transition to loading before any host code runs, so a callback that sends or stops sees a run in
  // flight and cannot start a second one.
  function begin(request: readonly ChatMessage[]): Run {
    const current: Run = { abort: new AbortController(), announcer: createAnnouncer(), request };
    run = current;
    phase = "loading";
    error = undefined;
    failed = undefined;
    say(labels().thinking);
    publish();
    return current;
  }

  async function execute(current: Run) {
    if (run !== current) return;
    let failure: { thrown: unknown } | undefined;
    try {
      for await (const chunk of options.adapter.send({ messages: current.request }, current.abort.signal)) {
        if (run !== current) return;
        if (chunk === "") continue;
        const first = current.assistantId === undefined;
        if (first) {
          current.assistantId = newId();
          messages = [...messages, { id: current.assistantId, role: "assistant", content: chunk }];
          phase = "streaming";
        } else {
          patchAssistant(current, { content: assistantText(current) + chunk });
        }
        say(current.announcer.chunk(assistantText(current)));
        publish();
        if (first) host(() => options.onMessagesChange?.(messages));
      }
    } catch (thrown) {
      failure = { thrown };
    }
    if (run !== current) return;
    run = null;

    if (failure) {
      error = failure.thrown;
      phase = current.assistantId === undefined ? "error" : "error-mid-stream";
      failed = { request: current.request, partialId: current.assistantId };
      if (current.assistantId) patchAssistant(current, { status: "error" });
    } else {
      say(current.announcer.finish(assistantText(current)));
      patchAssistant(current, { status: "complete" });
      phase = "idle";
    }
    publish();
    if (current.assistantId) host(() => options.onMessagesChange?.(messages));
    if (failure) host(() => options.onError?.(failure.thrown));
  }

  function send(text: string, detail?: string): boolean {
    const content = text.trim();
    if (!content || !canSend()) return false;
    const message: ChatMessage = { id: newId(), role: "user", content, ...(detail === undefined ? {} : { detail }) };
    messages = [...messages, message];
    const current = begin(messages);
    host(() => options.onMessagesChange?.(messages));
    void execute(current);
    return true;
  }

  const controller: ChatController = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send,
    submitDraft() {
      if (!send(draft)) return false;
      draft = "";
      publish();
      return true;
    },
    setDraft(text) {
      draft = text;
      publish();
    },
    stop() {
      if (!run || !running()) return;
      const stopping = run;
      stopping.abort.abort();
      run = null;
      phase = "stopped";
      if (stopping.assistantId) patchAssistant(stopping, { status: "stopped" });
      say(labels().stopped);
      publish();
      if (stopping.assistantId) host(() => options.onMessagesChange?.(messages));
    },
    retry() {
      if (!failed || !canSend()) return false;
      const { request, partialId } = failed;
      const dropped = partialId !== undefined;
      if (dropped) messages = messages.filter((m) => m.id !== partialId);
      const current = begin(request);
      if (dropped) host(() => options.onMessagesChange?.(messages));
      void execute(current);
      return true;
    },
    acknowledgeAnnouncements(throughId) {
      const rest = announcements.filter((a) => a.id > throughId);
      if (rest.length === announcements.length) return;
      announcements = rest;
      publish();
    },
    append(message) {
      messages = [...messages, { ...message, id: message.id ?? newId() }];
      publish();
      host(() => options.onMessagesChange?.(messages));
    },
    configure(next) {
      const wasOnline = online();
      options = { ...options, ...next };
      if (!wasOnline && online()) say(labels().backOnline);
      publish();
    },
    dispose() {
      run?.abort.abort();
      run = null;
      clearTimeout(timer);
      listeners.clear();
    },
  };

  publish();
  return controller;
}
