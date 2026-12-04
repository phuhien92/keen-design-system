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
  /** Receives an exception a subscriber or host callback threw. Default: console.error. */
  onDiagnostic?: (error: unknown) => void;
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

// One reply in flight. `request` is what the adapter was given, kept so Retry resends exactly it.
interface Run {
  abort: AbortController;
  announcer: Announcer;
  request: readonly ChatMessage[];
  assistantId?: string;
}

// A retryAt that is not a valid time counts as no retryAt: the limit gates sending and has no countdown.
function deadline(limit: ChatRateLimit): number | null {
  const at = limit.retryAt?.getTime();
  return at === undefined || !Number.isFinite(at) ? null : at;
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
  let disposed = false;
  let wasLimited = false;
  // A limit that reached its retryAt stays lifted until the host passes a new one, even if the clock moves back.
  let expiredLimit: ChatRateLimit | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let snapshot: ChatSnapshot;
  const listeners = new Set<() => void>();

  // Everything that runs host code (subscribers and callbacks) goes through this queue. A transition is committed
  // first, then its notifications run in order from values captured at commit time; a throwing or re-entering
  // callback can neither strand the transition nor see a later state's list.
  const queue: (() => void)[] = [];
  let draining = false;

  function report(thrown: unknown) {
    try {
      (options.onDiagnostic ?? console.error)(thrown);
    } catch {
      // A diagnostic sink that throws has nowhere left to report to.
    }
  }

  function drain() {
    if (draining) return;
    draining = true;
    try {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          job();
        } catch (thrown) {
          report(thrown);
        }
      }
    } finally {
      draining = false;
    }
  }

  const labels = (): ChatLabels => ({ ...defaultLabels, ...options.labels });
  const online = () => options.online ?? true;
  const disabled = () => options.disabled ?? false;
  const running = () => phase === "loading" || phase === "streaming";

  // One reading of the clock decides the gate, the countdown, the lift announcement and the timer for an update.
  function limitAt(now: number): boolean {
    const limit = options.rateLimit;
    if (!limit || limit === expiredLimit) return false;
    const at = deadline(limit);
    if (at !== null && at <= now) {
      expiredLimit = limit;
      return false;
    }
    return true;
  }

  function say(text: string | null) {
    if (text) announcements = [...announcements, { id: ++announced, text }];
  }

  function build(now: number, limited: boolean): ChatSnapshot {
    const at = options.rateLimit ? deadline(options.rateLimit) : null;
    let state: ChatState;
    if (running()) state = phase;
    else if (limited) state = "rate-limited";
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
      rateLimited: limited,
      noticeShown: limited && !running(),
      remainingMs: limited && at !== null ? at - now : null,
      disabled: disabled(),
      sendBlocked: !online() || limited || disabled(),
      showsStop: running(),
      showsRetry: phase === "error" || phase === "error-mid-stream",
      announcements,
    };
  }

  // Records the new snapshot and queues the subscribers, then any host callbacks for the same transition. The timer
  // fires at most a second ahead and commits again, which refreshes the countdown and keeps any delay far below the
  // runtime's timer ceiling.
  function commit(...host: (() => void)[]) {
    if (disposed) return;
    const now = Date.now();
    const limited = limitAt(now);
    if (wasLimited && !limited) say(labels().rateLimitLifted);
    wasLimited = limited;
    clearTimeout(timer);
    const at = options.rateLimit ? deadline(options.rateLimit) : null;
    if (limited && at !== null) {
      timer = setTimeout(
        () => {
          commit();
          drain();
        },
        Math.min(1000, at - now + 1),
      );
    }
    snapshot = build(now, limited);
    queue.push(() => {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (thrown) {
          report(thrown);
        }
      }
    });
    queue.push(...host);
  }

  const notifyMessages = () => {
    const list = messages;
    return () => options.onMessagesChange?.(list);
  };

  function newId(): string {
    for (;;) {
      const id = `keen-message-${++nextId}`;
      if (!messages.some((m) => m.id === id)) return id;
    }
  }

  function canSend(): boolean {
    return !disposed && !running() && online() && !limitAt(Date.now()) && !disabled();
  }

  function assistantText(current: Run): string {
    return messages.find((m) => m.id === current.assistantId)?.content ?? "";
  }

  function patchAssistant(current: Run, patch: Partial<ChatMessage>) {
    messages = messages.map((m) => (m.id === current.assistantId ? { ...m, ...patch } : m));
  }

  function begin(request: readonly ChatMessage[], ...host: (() => void)[]): Run {
    const current: Run = { abort: new AbortController(), announcer: createAnnouncer(), request };
    run = current;
    phase = "loading";
    error = undefined;
    failed = undefined;
    say(labels().thinking);
    commit(...host);
    return current;
  }

  // Queued after the start's own notifications, so a Stop made in them wins; execute rechecks the run.
  function start(current: Run) {
    queue.push(() => void execute(current));
    drain();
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
        commit(...(first ? [notifyMessages()] : []));
        drain();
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
    const thrown = failure?.thrown;
    commit(...(current.assistantId ? [notifyMessages()] : []), ...(failure ? [() => options.onError?.(thrown)] : []));
    drain();
  }

  function submit(text: string, detail: string | undefined, fromDraft: boolean): boolean {
    const content = text.trim();
    if (!content || !canSend()) return false;
    const message: ChatMessage = { id: newId(), role: "user", content, ...(detail === undefined ? {} : { detail }) };
    messages = [...messages, message];
    if (fromDraft) draft = "";
    start(begin(messages, notifyMessages()));
    return true;
  }

  const controller: ChatController = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send: (text, detail) => submit(text, detail, false),
    submitDraft: () => submit(draft, undefined, true),
    setDraft(text) {
      draft = text;
      commit();
      drain();
    },
    stop() {
      if (!run || !running()) return;
      const stopping = run;
      run = null;
      phase = "stopped";
      if (stopping.assistantId) patchAssistant(stopping, { status: "stopped" });
      say(labels().stopped);
      commit(...(stopping.assistantId ? [notifyMessages()] : []));
      // The run is detached and the stop committed before abort listeners can run and re-enter.
      stopping.abort.abort();
      drain();
    },
    retry() {
      if (!failed || !canSend()) return false;
      const { request, partialId } = failed;
      const dropped = partialId !== undefined;
      if (dropped) messages = messages.filter((m) => m.id !== partialId);
      start(begin(request, ...(dropped ? [notifyMessages()] : [])));
      return true;
    },
    acknowledgeAnnouncements(throughId) {
      const rest = announcements.filter((a) => a.id > throughId);
      if (rest.length === announcements.length) return;
      announcements = rest;
      commit();
      drain();
    },
    append(message) {
      messages = [...messages, { ...message, id: message.id ?? newId() }];
      commit(notifyMessages());
      drain();
    },
    configure(next) {
      const wasOnline = online();
      options = { ...options, ...next };
      if (!wasOnline && online()) say(labels().backOnline);
      commit();
      drain();
    },
    dispose() {
      disposed = true;
      const stopping = run;
      run = null;
      clearTimeout(timer);
      listeners.clear();
      stopping?.abort.abort();
    },
  };

  commit();
  drain();
  return controller;
}
