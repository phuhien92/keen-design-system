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
  disabled: boolean;
  /** True when the controls that send are inert: offline, rate limited, or disabled. */
  sendBlocked: boolean;
  showsStop: boolean;
  showsRetry: boolean;
  /** Append-only; the view says each new entry once. */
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
  /** Adds a message to the log without calling the adapter. */
  append(message: Omit<ChatMessage, "id"> & { id?: string }): void;
  /** Takes new props: callbacks, adapter, labels, and the host signals. */
  configure(options: Partial<Omit<ChatControllerOptions, "initialMessages">>): void;
  dispose(): void;
}

const isAbort = (error: unknown) => error instanceof Error && error.name === "AbortError";

export function createChatController(initial: ChatControllerOptions): ChatController {
  let options = { ...initial };
  let messages: readonly ChatMessage[] = initial.initialMessages ?? [];
  let phase: ChatPhase = "idle";
  let draft = "";
  let error: unknown;
  let announcements: readonly Announcement[] = [];
  let run: { abort: AbortController; announcer: Announcer; assistantId?: string } | null = null;
  let wasLimited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let snapshot: ChatSnapshot;
  const listeners = new Set<() => void>();

  const labels = (): ChatLabels => ({ ...defaultLabels, ...options.labels });
  const online = () => options.online ?? true;
  const disabled = () => options.disabled ?? false;

  function limitApplies(): boolean {
    const limit = options.rateLimit;
    if (!limit) return false;
    return limit.retryAt === undefined || limit.retryAt.getTime() > Date.now();
  }

  const running = () => phase === "loading" || phase === "streaming";

  function say(text: string | null) {
    if (text) announcements = [...announcements, { id: announcements.length + 1, text }];
  }

  function build(): ChatSnapshot {
    const rateLimited = limitApplies();
    const sendBlocked = !online() || rateLimited || disabled();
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
      disabled: disabled(),
      sendBlocked,
      showsStop: running(),
      showsRetry: phase === "error" || phase === "error-mid-stream",
      announcements,
    };
  }

  // Every change goes through here: it keeps the limit's lift announcement and its timer in step with the clock.
  function publish() {
    const limited = limitApplies();
    if (wasLimited && !limited) say(labels().rateLimitLifted);
    wasLimited = limited;
    clearTimeout(timer);
    const retryAt = options.rateLimit?.retryAt;
    if (limited && retryAt) timer = setTimeout(publish, Math.max(retryAt.getTime() - Date.now(), 0) + 1);
    snapshot = build();
    for (const listener of listeners) listener();
  }

  function setMessages(next: readonly ChatMessage[]) {
    messages = next;
    options.onMessagesChange?.(messages);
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

  function patchAssistant(patch: Partial<ChatMessage>) {
    const id = run?.assistantId;
    if (id) messages = messages.map((m) => (m.id === id ? { ...m, ...patch } : m));
  }

  async function start() {
    const current = { abort: new AbortController(), announcer: createAnnouncer() } as NonNullable<typeof run>;
    run = current;
    phase = "loading";
    error = undefined;
    say(labels().thinking);
    publish();
    const live = () => run === current;

    try {
      for await (const chunk of options.adapter.send({ messages }, current.abort.signal)) {
        if (!live()) return;
        if (chunk === "") continue;
        if (current.assistantId === undefined) {
          current.assistantId = newId();
          messages = [...messages, { id: current.assistantId, role: "assistant", content: chunk }];
          phase = "streaming";
        } else {
          patchAssistant({ content: (messages.find((m) => m.id === current.assistantId)?.content ?? "") + chunk });
        }
        const full = messages.find((m) => m.id === current.assistantId)?.content ?? "";
        say(current.announcer.chunk(full));
        publish();
      }
      if (!live()) return;
      const full = messages.find((m) => m.id === current.assistantId)?.content ?? "";
      say(current.announcer.finish(full));
      patchAssistant({ status: "complete" });
      phase = "idle";
      run = null;
      if (current.assistantId) options.onMessagesChange?.(messages);
      publish();
    } catch (thrown) {
      if (!live() || isAbort(thrown)) return;
      error = thrown;
      phase = current.assistantId === undefined ? "error" : "error-mid-stream";
      patchAssistant({ status: "error" });
      run = null;
      options.onMessagesChange?.(messages);
      options.onError?.(thrown);
      publish();
    }
  }

  function send(text: string, detail?: string): boolean {
    const content = text.trim();
    if (!content || !canSend()) return false;
    const message: ChatMessage = { id: newId(), role: "user", content, ...(detail === undefined ? {} : { detail }) };
    setMessages([...messages, message]);
    void start();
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
      messages = stopping.assistantId ? messages.map((m) => (m.id === stopping.assistantId ? { ...m, status: "stopped" } : m)) : messages;
      say(labels().stopped);
      options.onMessagesChange?.(messages);
      publish();
    },
    retry() {
      if (!controller.getSnapshot().showsRetry || !canSend()) return false;
      if (phase === "error-mid-stream") setMessages(messages.filter((m) => m.status !== "error"));
      void start();
      return true;
    },
    append(message) {
      setMessages([...messages, { ...message, id: message.id ?? newId() }]);
      publish();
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
