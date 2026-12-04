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

  it("cuts at a newline and keeps a closing quote with its sentence", () => {
    const announcer = createAnnouncer();
    expect(announcer.chunk('He said "stop." Then\nlist')).toBe('He said "stop." Then');
  });
});

describe("focus", () => {
  const idle: ControlsView = { showsStop: false, showsRetry: false, rateLimited: false };
  const running: ControlsView = { ...idle, showsStop: true };

  it("returns to the input when the focused Stop or Retry disappears", () => {
    expect(focusTarget(running, idle, "stop")).toBe("input");
    expect(focusTarget({ ...idle, showsRetry: true }, idle, "retry")).toBe("input");
  });

  it("does not move focus when it is elsewhere, so streaming and errors never steal it", () => {
    expect(focusTarget(running, idle, "other")).toBeNull();
    expect(focusTarget(idle, running, "input")).toBeNull();
    expect(focusTarget(running, { ...idle, showsRetry: true }, "other")).toBeNull();
  });

  it("moves to the notice when the rate-limit notice replaces the input, and back when it lifts", () => {
    const limited = { ...idle, rateLimited: true };
    expect(focusTarget(idle, limited, "input")).toBe("notice");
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
