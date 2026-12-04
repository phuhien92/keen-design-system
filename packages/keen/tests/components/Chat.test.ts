// Chat's behavior from docs/components/chat.json: Stop, Retry, the send gates, what the live region says, and focus.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAnnouncer } from "../../src/components/Chat/announcer.ts";
import { type ChatSnapshot, createChatController } from "../../src/components/Chat/controller.ts";
import { type ControlsView, focusAfterSend, focusTarget } from "../../src/components/Chat/focus.ts";
import { type ChatAdapter, type ChatMessage, type ChatRequest, defaultLabels } from "../../src/components/Chat/types.ts";

// An adapter the test drives chunk by chunk, so each state can be observed between events.
function scripted() {
  const requests: ChatRequest[] = [];
  const signals: AbortSignal[] = [];
  let step: ((event: { chunk: string } | { end: true } | { fail: unknown }) => void) | undefined;
  const adapter: ChatAdapter = {
    send(request, signal) {
      requests.push({ messages: [...request.messages] });
      signals.push(signal);
      return (async function* () {
        for (;;) {
          const event = await new Promise<Parameters<NonNullable<typeof step>>[0]>((resolve) => {
            step = resolve;
          });
          if ("chunk" in event) yield event.chunk;
          else if ("fail" in event) throw event.fail;
          else return;
        }
      })();
    },
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    adapter,
    requests,
    signals,
    async chunk(text: string) {
      step?.({ chunk: text });
      await tick();
    },
    async end() {
      step?.({ end: true });
      await tick();
    },
    async fail(error: unknown) {
      step?.({ fail: error });
      await tick();
    },
  };
}

const said = (s: ChatSnapshot) => s.announcements.map((a) => a.text);

afterEach(() => vi.useRealTimers());

describe("Stop", () => {
  it("aborts the signal, keeps the partial reply as stopped, and ignores later chunks", async () => {
    const script = scripted();
    const changes: (readonly ChatMessage[])[] = [];
    const chat = createChatController({ adapter: script.adapter, onMessagesChange: (m) => changes.push(m) });
    chat.send("Hello");
    await script.chunk("Partial");
    expect(chat.getSnapshot().state).toBe("streaming");

    chat.stop();
    await script.chunk(" more text");

    const s = chat.getSnapshot();
    expect(script.signals[0]?.aborted).toBe(true);
    expect(s.state).toBe("stopped");
    expect(s.messages.map((m) => [m.role, m.content, m.status])).toEqual([
      ["user", "Hello", undefined],
      ["assistant", "Partial", "stopped"],
    ]);
    expect(said(s)).toEqual([defaultLabels.thinking, defaultLabels.stopped]);
    expect(changes.at(-1)).toBe(s.messages);
  });

  it("keeps no assistant bubble when stopped before any text, and an abort rejection is not an error", async () => {
    const script = scripted();
    const onError = vi.fn();
    const chat = createChatController({ adapter: script.adapter, onError });
    chat.send("Hello");
    chat.stop();
    await script.fail(Object.assign(new Error("aborted"), { name: "AbortError" }));

    expect(chat.getSnapshot().messages.map((m) => m.role)).toEqual(["user"]);
    expect(chat.getSnapshot().state).toBe("stopped");
    expect(onError).not.toHaveBeenCalled();
  });

  it("still works while the host has disabled the chat", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    chat.configure({ disabled: true });
    chat.stop();
    expect(chat.getSnapshot().state).toBe("stopped");
  });
});

describe("Retry", () => {
  it("after an error before any text resends the same request", async () => {
    const script = scripted();
    const onError = vi.fn();
    const chat = createChatController({ adapter: script.adapter, onError });
    chat.send("Hello");
    const boom = new Error("network");
    await script.fail(boom);

    expect(chat.getSnapshot().state).toBe("error");
    expect(chat.getSnapshot().error).toBe(boom);
    expect(onError).toHaveBeenCalledWith(boom);

    expect(chat.retry()).toBe(true);
    expect(chat.getSnapshot().state).toBe("loading");
    expect(script.requests).toHaveLength(2);
    expect(script.requests[1]).toEqual(script.requests[0]);
  });

  it("after an error mid-stream drops the partial reply before resending", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.chunk("Half an ans");
    await script.fail(new Error("cut off"));

    const failed = chat.getSnapshot();
    expect(failed.state).toBe("error-mid-stream");
    expect(failed.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", undefined],
      ["assistant", "error"],
    ]);

    chat.retry();
    expect(chat.getSnapshot().messages.map((m) => m.role)).toEqual(["user"]);
    expect(script.requests[1]?.messages.map((m) => m.role)).toEqual(["user"]);
  });

  it("does nothing outside an error", () => {
    const chat = createChatController({ adapter: scripted().adapter });
    expect(chat.retry()).toBe(false);
  });

  it("does nothing while offline, and the error notice stays", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.fail(new Error("network"));
    chat.configure({ online: false });

    expect(chat.retry()).toBe(false);
    expect(chat.getSnapshot().phase).toBe("error");
    expect(script.requests).toHaveLength(1);
  });
});

describe("a reply that completes", () => {
  it("moves loading, streaming, completed and marks the reply complete", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    expect(chat.getSnapshot().state).toBe("empty");
    chat.send("  Hello  ");
    expect(chat.getSnapshot().state).toBe("loading");
    await script.chunk("Hi");
    expect(chat.getSnapshot().state).toBe("streaming");
    await script.chunk(" there.");
    await script.end();

    const s = chat.getSnapshot();
    expect(s.state).toBe("completed");
    expect(s.messages.map((m) => [m.role, m.content, m.status])).toEqual([
      ["user", "Hello", undefined],
      ["assistant", "Hi there.", "complete"],
    ]);
  });

  it("does not send while a reply runs, and ignores blank text", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    expect(chat.send("   ")).toBe(false);
    expect(chat.send("one")).toBe(true);
    expect(chat.send("two")).toBe(false);
    expect(script.requests).toHaveLength(1);
  });

  it("keeps the detail the host gave a sent message", () => {
    const chat = createChatController({ adapter: scripted().adapter });
    chat.send("Hello", "voice");
    expect(chat.getSnapshot().messages[0]).toMatchObject({ content: "Hello", detail: "voice" });
  });
});

describe("send gates", () => {
  it("block while offline, keep the draft, and say back online on reconnect", () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter, online: false });
    chat.setDraft("my draft");
    expect(chat.submitDraft()).toBe(false);
    expect(chat.getSnapshot()).toMatchObject({ state: "offline", draft: "my draft", sendBlocked: true });

    chat.configure({ online: true });
    expect(said(chat.getSnapshot())).toEqual([defaultLabels.backOnline]);
    expect(chat.submitDraft()).toBe(true);
    expect(chat.getSnapshot().draft).toBe("");
  });

  it("block while disabled and leave the log and state alone", () => {
    const chat = createChatController({ adapter: scripted().adapter, disabled: true });
    expect(chat.send("Hello")).toBe(false);
    expect(chat.getSnapshot()).toMatchObject({ state: "empty", messages: [], sendBlocked: true });
  });

  it("block while a limit applies until retryAt passes, then say the limit is lifted", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({
      adapter: scripted().adapter,
      rateLimit: { retryAt: new Date("2026-01-01T10:00:30Z") },
    });
    expect(chat.getSnapshot().state).toBe("rate-limited");
    expect(chat.send("Hello")).toBe(false);

    vi.advanceTimersByTime(30_001);
    expect(chat.getSnapshot().state).toBe("empty");
    expect(said(chat.getSnapshot())).toEqual([defaultLabels.rateLimitLifted]);
    expect(chat.send("Hello")).toBe(true);
  });

  it("treat a limit whose retryAt has passed as lifted even if the host leaves it set", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({
      adapter: scripted().adapter,
      rateLimit: { retryAt: new Date("2026-01-01T09:59:00Z") },
    });
    expect(chat.getSnapshot().rateLimited).toBe(false);
  });

  it("lift when the host sets the limit to null, and rate-limited wins when offline too", () => {
    const chat = createChatController({ adapter: scripted().adapter, online: false, rateLimit: {} });
    expect(chat.getSnapshot().state).toBe("rate-limited");
    chat.configure({ rateLimit: null });
    expect(chat.getSnapshot().state).toBe("offline");
    expect(said(chat.getSnapshot())).toEqual([defaultLabels.rateLimitLifted]);
  });

  it("wait for a running reply to end before entering rate-limited or offline", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.chunk("Working");
    chat.configure({ online: false, rateLimit: {} });
    expect(chat.getSnapshot()).toMatchObject({ state: "streaming", showsStop: true, online: false });

    await script.end();
    expect(chat.getSnapshot().state).toBe("rate-limited");
  });
});

describe("handle", () => {
  it("append adds a message and reports it without calling the adapter", () => {
    const script = scripted();
    const onMessagesChange = vi.fn();
    const chat = createChatController({ adapter: script.adapter, onMessagesChange });
    chat.append({ role: "assistant", content: "Welcome", id: "w" });
    chat.append({ role: "user", content: "Spoken", detail: "voice" });

    const ids = chat.getSnapshot().messages.map((m) => m.id);
    expect(ids[0]).toBe("w");
    expect(new Set(ids).size).toBe(2);
    expect(onMessagesChange).toHaveBeenCalledTimes(2);
    expect(script.requests).toHaveLength(0);
  });

  it("restores initial messages without reporting them", () => {
    const onMessagesChange = vi.fn();
    const chat = createChatController({
      adapter: scripted().adapter,
      initialMessages: [{ id: "1", role: "user", content: "Earlier" }],
      onMessagesChange,
    });
    expect(chat.getSnapshot().state).toBe("completed");
    expect(onMessagesChange).not.toHaveBeenCalled();
  });
});

describe("what the live region says", () => {
  it("says the thinking label once, then only new text cut at sentence ends, then the remainder", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.chunk("First sentence. Second");
    await script.chunk(" one is longer! Third");
    await script.chunk(" trails off");
    await script.end();

    expect(said(chat.getSnapshot())).toEqual([defaultLabels.thinking, "First sentence.", "Second one is longer!", "Third trails off"]);
  });

  it("does not re-read the full message when a reply completes at a sentence end", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.chunk("All done.");
    await script.end();
    expect(said(chat.getSnapshot())).toEqual([defaultLabels.thinking, "All done."]);
  });

  it("uses host labels", () => {
    const chat = createChatController({ adapter: scripted().adapter, labels: { thinking: "Un instant…" } });
    chat.send("Hello");
    expect(said(chat.getSnapshot())).toEqual(["Un instant…"]);
  });
});

describe("announcer", () => {
  it("does not cut inside a number or before whitespace follows", () => {
    const announcer = createAnnouncer();
    expect(announcer.chunk("Pi is 3.14")).toBeNull();
    expect(announcer.chunk("Pi is 3.14 roughly. And")).toBe("Pi is 3.14 roughly.");
    expect(announcer.finish("Pi is 3.14 roughly. And more")).toBe("And more");
    expect(announcer.finish("Pi is 3.14 roughly. And more")).toBeNull();
  });

  it("keeps a closing quote with its sentence", () => {
    expect(createAnnouncer().chunk('He said "stop." Then')).toBe('He said "stop."');
  });

  it("cuts at a newline", () => {
    expect(createAnnouncer().chunk("first line\nsecond")).toBe("first line");
  });
});

describe("announcer boundaries", () => {
  it("cuts after a curly closing quote and at a full-width stop with no space after", () => {
    const announcer = createAnnouncer();
    expect(announcer.chunk("She said “go.” Then")).toBe("She said “go.”");
    expect(createAnnouncer().chunk("今日は晴れです。明日")).toBe("今日は晴れです。");
  });
});

describe("Retry keeps the failed request", () => {
  it("resends the original request and removes only that attempt's partial, keeping appended turns and earlier errors", async () => {
    const script = scripted();
    const earlier: ChatMessage = { id: "old", role: "assistant", content: "Earlier cut off", status: "error" };
    const chat = createChatController({ adapter: script.adapter, initialMessages: [earlier] });
    chat.send("Hello");
    await script.chunk("Half");
    chat.append({ role: "user", content: "dictated meanwhile", id: "dictated" });
    await script.fail(new Error("cut off"));

    chat.retry();

    expect(script.requests[1]).toEqual(script.requests[0]);
    expect(chat.getSnapshot().messages.map((m) => m.id)).toEqual(["old", expect.any(String), "dictated"]);
  });

  it("is available after an adapter rejection that happens to be an AbortError the host did not ask for", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.fail(Object.assign(new Error("timeout"), { name: "AbortError" }));
    expect(chat.getSnapshot()).toMatchObject({ state: "error", showsRetry: true });
    expect(chat.retry()).toBe(true);
  });
});

describe("host callbacks", () => {
  it("report added messages and terminal updates, not stops or errors before any text", async () => {
    const script = scripted();
    const counts: number[] = [];
    const chat = createChatController({ adapter: script.adapter, onMessagesChange: (m) => counts.push(m.length) });
    chat.send("one");
    await script.fail(new Error("x"));
    chat.retry();
    chat.stop();
    expect(counts).toEqual([1]);

    chat.send("two");
    await script.chunk("Answer");
    await script.end();
    expect(counts).toEqual([1, 2, 3, 3]);
  });

  it("cannot start a second request or stall the first by acting inside the send callback", async () => {
    const script = scripted();
    let chat!: ReturnType<typeof createChatController>;
    let inner: boolean | undefined;
    chat = createChatController({
      adapter: script.adapter,
      onMessagesChange: () => {
        if (inner === undefined) inner = chat.send("second");
      },
    });
    chat.send("first");
    expect(inner).toBe(false);
    expect(script.requests).toHaveLength(1);
  });

  it("do not call the adapter when a callback stops the run first", () => {
    const script = scripted();
    let chat!: ReturnType<typeof createChatController>;
    chat = createChatController({ adapter: script.adapter, onMessagesChange: () => chat.stop() });
    chat.send("first");
    expect(script.requests).toHaveLength(0);
    expect(chat.getSnapshot().state).toBe("stopped");
  });

  it("report a throwing callback to the diagnostic sink and still publish the transition", async () => {
    const script = scripted();
    const diagnostics: unknown[] = [];
    const chat = createChatController({
      adapter: script.adapter,
      onDiagnostic: (e) => diagnostics.push(e),
      onMessagesChange: (m) => {
        if (m.at(-1)?.status === "complete") throw new Error("host bug");
      },
    });
    chat.send("Hello");
    await script.chunk("Done");
    await script.end();
    expect(chat.getSnapshot().state).toBe("completed");
    expect(diagnostics).toEqual([new Error("host bug")]);
  });

  it("a throwing subscriber strands no send, is no adapter error, and does not skip onError", async () => {
    const script = scripted();
    const diagnostics: unknown[] = [];
    const onError = vi.fn();
    const chat = createChatController({ adapter: script.adapter, onError, onDiagnostic: (e) => diagnostics.push(e) });
    chat.subscribe(() => {
      throw new Error("subscriber bug");
    });
    chat.send("Hello");
    await script.chunk("Partial");
    expect(chat.getSnapshot().state).toBe("streaming");
    const boom = new Error("network");
    await script.fail(boom);
    expect(chat.getSnapshot().state).toBe("error-mid-stream");
    expect(onError).toHaveBeenCalledWith(boom);
    expect(script.requests).toHaveLength(1);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.every((e) => (e as Error).message === "subscriber bug")).toBe(true);
  });

  it("calls the other subscribers when one throws", () => {
    const chat = createChatController({ adapter: scripted().adapter, onDiagnostic: () => {} });
    const later = vi.fn();
    chat.subscribe(() => {
      throw new Error("first");
    });
    chat.subscribe(later);
    chat.setDraft("x");
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("holds a send started inside a notification until its own start notifications, so a Stop there prevents the call", () => {
    const script = scripted();
    let chat!: ReturnType<typeof createChatController>;
    chat = createChatController({
      adapter: script.adapter,
      onMessagesChange: (m) => {
        if (m.at(-1)?.content === "second") chat.stop();
      },
    });
    let nested = false;
    chat.subscribe(() => {
      if (chat.getSnapshot().state === "stopped" && !nested) {
        nested = true;
        chat.send("second");
      }
    });
    chat.send("first");
    chat.stop();
    expect(script.requests.map((r) => r.messages.at(-1)?.content)).toEqual(["first"]);
    expect(chat.getSnapshot().state).toBe("stopped");
    expect(chat.getSnapshot().messages.map((m) => m.content)).toEqual(["first", "second"]);
  });

  it("is final after dispose, even if an abort listener restarts a limit or sends", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    const listener = vi.fn();
    chat.send("x");
    script.signals[0]?.addEventListener("abort", () => {
      chat.configure({ rateLimit: { retryAt: new Date("2026-01-01T10:10:00Z") } });
      chat.send("again");
    });
    chat.subscribe(listener);
    chat.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).not.toHaveBeenCalled();
    expect(script.requests).toHaveLength(1);
  });

  it("reports each committed change in order even when a subscriber stops on the first chunk", async () => {
    const script = scripted();
    const seen: string[][] = [];
    let chat!: ReturnType<typeof createChatController>;
    chat = createChatController({
      adapter: script.adapter,
      onMessagesChange: (m) => seen.push(m.map((x) => `${x.role}:${x.status ?? "-"}`)),
    });
    chat.subscribe(() => {
      if (chat.getSnapshot().state === "streaming") chat.stop();
    });
    chat.send("Hello");
    await script.chunk("Partial");
    expect(seen).toEqual([["user:-"], ["user:-", "assistant:-"], ["user:-", "assistant:stopped"]]);
  });

  it("a re-entrant stop from an abort listener announces and reports once", async () => {
    const script = scripted();
    const changes = vi.fn();
    const chat = createChatController({ adapter: script.adapter, onMessagesChange: changes });
    chat.send("Hello");
    await script.chunk("Partial");
    script.signals[0]?.addEventListener("abort", () => chat.stop());
    chat.stop();
    expect(chat.getSnapshot().announcements.filter((a) => a.text === defaultLabels.stopped)).toHaveLength(1);
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it("clears the accepted draft before callbacks run, so a callback can supply the next draft", () => {
    let chat!: ReturnType<typeof createChatController>;
    chat = createChatController({ adapter: scripted().adapter, onMessagesChange: () => chat.setDraft("next") });
    chat.setDraft("first");
    chat.submitDraft();
    chat.configure({});
    expect(chat.getSnapshot().draft).toBe("next");
  });

  it("leaves the draft alone when a send is rejected and when the host sends", () => {
    const chat = createChatController({ adapter: scripted().adapter, online: false });
    chat.setDraft("mine");
    chat.send("host text");
    chat.submitDraft();
    expect(chat.getSnapshot().draft).toBe("mine");

    const open = createChatController({ adapter: scripted().adapter });
    open.setDraft("mine");
    expect(open.send("host text")).toBe(true);
    expect(open.getSnapshot().draft).toBe("mine");
  });
});

describe("rate limit clock", () => {
  it("counts down about once a second and never says the ticks", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({
      adapter: scripted().adapter,
      rateLimit: { retryAt: new Date("2026-01-01T10:00:03Z") },
    });
    const seen: (number | null)[] = [chat.getSnapshot().remainingMs];
    chat.subscribe(() => seen.push(chat.getSnapshot().remainingMs));
    vi.advanceTimersByTime(2000);
    expect(seen).toEqual([3000, 2000, 1000]);
    expect(chat.getSnapshot().announcements).toEqual([]);
  });

  it("wakes about every second even for a deadline months away, so the delay never overflows", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({
      adapter: scripted().adapter,
      rateLimit: { retryAt: new Date("2026-06-01T10:00:00Z") },
    });
    let publishes = 0;
    chat.subscribe(() => publishes++);
    vi.advanceTimersByTime(3500);
    expect(publishes).toBe(3);
    expect(chat.getSnapshot().rateLimited).toBe(true);
  });

  it("shows the notice only once a reply set during it ends, and sending and Retry resume after expiry", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    chat.configure({ rateLimit: { retryAt: new Date("2026-01-01T10:00:05Z") } });
    expect(chat.getSnapshot()).toMatchObject({ rateLimited: true, noticeShown: false });

    await vi.advanceTimersByTimeAsync(0);
    script.fail(new Error("network"));
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.getSnapshot()).toMatchObject({ state: "rate-limited", noticeShown: true, showsRetry: true });
    expect(chat.retry()).toBe(false);

    vi.advanceTimersByTime(5001);
    expect(chat.getSnapshot().noticeShown).toBe(false);
    expect(chat.retry()).toBe(true);
  });
});

describe("rate limit clock stays consistent", () => {
  it("never shows a non-positive countdown while limited, and an expired limit stays lifted if the clock moves back", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({
      adapter: scripted().adapter,
      rateLimit: { retryAt: new Date("2026-01-01T10:00:03Z") },
    });
    const remaining: (number | null)[] = [];
    chat.subscribe(() => {
      const s = chat.getSnapshot();
      if (s.rateLimited) remaining.push(s.remainingMs);
    });
    vi.advanceTimersByTime(1500);
    expect(remaining).toEqual([2000]);
    vi.advanceTimersByTime(2000);
    expect(remaining.every((ms) => ms !== null && ms > 0)).toBe(true);
    expect(chat.getSnapshot().rateLimited).toBe(false);

    vi.setSystemTime(new Date("2026-01-01T09:00:00Z"));
    chat.setDraft("x");
    expect(chat.getSnapshot().rateLimited).toBe(false);

    chat.configure({ rateLimit: { retryAt: new Date("2026-01-01T09:30:00Z") } });
    expect(chat.getSnapshot().rateLimited).toBe(true);
  });
});

describe("an invalid deadline", () => {
  it("gates sending with no countdown and arms no timer", () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T10:00:00Z") });
    const chat = createChatController({ adapter: scripted().adapter, rateLimit: { retryAt: new Date("nope") } });
    expect(chat.getSnapshot()).toMatchObject({ rateLimited: true, remainingMs: null, state: "rate-limited" });
    expect(vi.getTimerCount()).toBe(0);
    expect(chat.send("Hello")).toBe(false);
  });
});

describe("announcements are delivered once", () => {
  it("drop through the acknowledged id and keep later ones", async () => {
    const script = scripted();
    const chat = createChatController({ adapter: script.adapter });
    chat.send("Hello");
    await script.chunk("One. Two");
    const [first, second] = chat.getSnapshot().announcements;
    chat.acknowledgeAnnouncements(first?.id ?? 0);
    expect(chat.getSnapshot().announcements).toEqual([second]);
    chat.acknowledgeAnnouncements(second?.id ?? 0);
    expect(chat.getSnapshot().announcements).toEqual([]);
  });
});

describe("focus", () => {
  const idle: ControlsView = { showsStop: false, showsRetry: false, noticeShown: false };
  const running: ControlsView = { ...idle, showsStop: true };

  it("returns to the input when the focused Stop or Retry disappears", () => {
    expect(focusTarget(running, idle, "stop")).toBe("input");
    expect(focusTarget({ ...idle, showsRetry: true }, idle, "retry")).toBe("input");
  });

  it("does not move focus when it is elsewhere, so streaming and errors never steal it", () => {
    expect(focusTarget(running, idle, "other")).toBeNull();
    expect(focusTarget({ ...idle, showsRetry: true }, idle, "other")).toBeNull();
    expect(focusTarget(idle, running, "input")).toBeNull();
    expect(focusTarget(running, { ...idle, showsRetry: true }, "other")).toBeNull();
  });

  it("moves to the notice when the rate-limit notice replaces the input, and back when it lifts", () => {
    const limited = { ...idle, noticeShown: true };
    expect(focusTarget(idle, limited, "input")).toBe("notice");
    expect(focusTarget(idle, limited, "leading")).toBe("notice");
    expect(focusTarget(running, limited, "stop")).toBe("notice");
    expect(focusTarget(idle, limited, "other")).toBeNull();
    expect(focusTarget(limited, idle, "notice")).toBe("input");
    expect(focusTarget(limited, idle, "other")).toBeNull();
  });

  it("goes to the input after a send from the input, Send, or a suggestion, but not a host's send", () => {
    expect(focusAfterSend("send")).toBe("input");
    expect(focusAfterSend("suggestion")).toBe("input");
    expect(focusAfterSend("other")).toBeNull();
  });
});

describe("contract", () => {
  it("default labels equal the contract's api.labels", () => {
    const contract = JSON.parse(readFileSync(new URL("../../../../docs/components/chat.json", import.meta.url), "utf8"));
    expect(defaultLabels).toEqual(contract.api.labels);
  });
});
