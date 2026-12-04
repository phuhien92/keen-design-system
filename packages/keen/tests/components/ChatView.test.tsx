// Chat's rendered markup, from docs/components/chat.json: anatomy, roles, names, slots, and the host signals.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chat, type ChatProps } from "../../src/components/Chat/Chat.tsx";
import type { ChatMessage } from "../../src/components/Chat/types.ts";

const adapter: ChatProps["adapter"] = {
  async *send() {
    yield "unused";
  },
};

const thread: ChatMessage[] = [
  { id: "u1", role: "user", content: "What does Keen own versus the host?", detail: "voice" },
  { id: "a1", role: "assistant", content: "Keen owns the chat UI.", status: "complete" },
];

const render = (props: Partial<ChatProps> = {}) => renderToStaticMarkup(<Chat adapter={adapter} {...props} />);

describe("Chat markup", () => {
  it("is a region named by the title, with Keen's root marker", () => {
    expect(render({ labels: { title: "Tutor" } })).toMatch(/^<section data-keen-root="" class="keen-chat" aria-label="Tutor"/);
  });

  it("shows the empty icon, title, body and suggestions before any message", () => {
    const html = render({ suggestions: ["What is Keen?"] });
    expect(html).toContain("How can I help?");
    expect(html).toContain("Ask a question to get started.");
    expect(html).toMatch(/<button[^>]*class="keen-chat-suggestion"[^>]*>What is Keen\?<\/button>/);
  });

  it("replaces the default empty content with the empty slot and drops it once messages exist", () => {
    expect(render({ empty: <p>Welcome</p> })).toContain("<p>Welcome</p>");
    expect(render({ empty: <p>Welcome</p>, initialMessages: thread })).not.toContain("Welcome");
  });

  it("names the log, hides each speaker name visually, and keeps the log focusable", () => {
    const html = render({ initialMessages: thread });
    expect(html).toMatch(/aria-label="Conversation"[^>]*tabindex="0"|tabindex="0"[^>]*aria-label="Conversation"/);
    expect(html).toContain('<span class="keen-chat-visually-hidden">You</span>');
    expect(html).toContain('<span class="keen-chat-visually-hidden">Assistant</span>');
  });

  it("with showNames draws one visible name line with the detail after a middle dot", () => {
    const html = render({ initialMessages: thread, showNames: true });
    expect(html).toContain('<span class="keen-chat-name">You · voice</span>');
    expect(html).toContain('<span class="keen-chat-name">Assistant</span>');
    expect(html).not.toContain('keen-chat-visually-hidden">You<');
  });

  it("renders the content slot inside the bubble and the actions slot only under finished assistant messages", () => {
    const messages: ChatMessage[] = [
      ...thread,
      { id: "a2", role: "assistant", content: "Cut off", status: "stopped" },
      { id: "a3", role: "assistant", content: "Broke", status: "error" },
    ];
    const html = render({
      initialMessages: messages,
      content: (m) => <b>{m.content.toUpperCase()}</b>,
      actions: (m) => <i>copy {m.id}</i>,
    });
    expect(html).toContain("<b>KEEN OWNS THE CHAT UI.</b>");
    expect(html).toContain("<i>copy a1</i>");
    expect(html).not.toContain("copy u1");
    expect(html).not.toContain("copy a2");
    expect(html).not.toContain("copy a3");
  });

  it("shows the stopped status line under a stopped message", () => {
    expect(
      render({ initialMessages: [thread[0] as ChatMessage, { id: "a", role: "assistant", content: "part", status: "stopped" }] }),
    ).toContain('<div class="keen-chat-status">Response stopped</div>');
  });

  it("shows the notice slot between the log and the composer, and nothing when it is empty", () => {
    expect(render({ notice: <span>Plan note</span> })).toMatch(/keen-chat-notice"><span>Plan note<\/span>[\s\S]*<form/);
    expect(render({ notice: null })).not.toContain("keen-chat-notice");
  });

  it("puts the leading control before the input inside the field", () => {
    expect(render({ leading: <button type="button">Mic</button> })).toMatch(
      /keen-chat-leading[^>]*><button[^>]*>Mic<\/button><\/div>[\s\S]*<textarea/,
    );
  });

  it("labels the input, disables Send while the draft is empty, and uses the label for Send's name", () => {
    const html = render({ labels: { send: "Submit", input: "Your question" } });
    expect(html).toMatch(/<label class="keen-chat-visually-hidden" for="[^"]+">Your question<\/label>/);
    expect(html).toMatch(/<button type="submit"[^>]*aria-label="Submit"[^>]*disabled/);
  });

  it("shows a role=status banner below the header while offline, and Send is aria-disabled", () => {
    const html = render({ online: false });
    expect(html).toMatch(/<\/header><div class="keen-chat-offline" role="status"/);
    expect(html).toContain("You&#x27;re offline.");
    expect(html).toMatch(/keen-chat-send"[^>]*aria-disabled="true"/);
  });

  it("replaces the input with the rate-limit notice, hiding the countdown and giving a clock time to screen readers", () => {
    const html = render({ rateLimit: { retryAt: new Date(Date.now() + 5 * 60_000) } });
    expect(html).toMatch(/class="keen-chat-limit" role="status" tabindex="-1"/);
    expect(html).toMatch(/<div aria-hidden="true">You can send again in [45]:\d\d\.<\/div>/);
    expect(html).toMatch(/keen-chat-visually-hidden">You can send again at /);
    expect(html).not.toContain("<textarea");
  });

  it("falls back to the detail text for a rate limit without a retry time", () => {
    expect(render({ rateLimit: {} })).toContain("Try again in a little while.");
  });

  it("marks the input aria-disabled while the host disables the chat", () => {
    expect(render({ disabled: true })).toMatch(/<textarea[^>]*aria-disabled="true"/);
  });
});
