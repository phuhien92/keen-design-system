import type { Meta, StoryObj } from "@storybook/react-vite";
import { Chat } from "./Chat.tsx";
import type { ChatAdapter, ChatMessage } from "./types.ts";

const reply = "Keen owns the chat UI, its behavior, accessibility, tokens, and docs. Your app owns the AI provider and the conversation.";

const streaming: ChatAdapter = {
  async *send(_request, signal) {
    for (const word of reply.split(" ")) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (signal.aborted) return;
      yield `${word} `;
    }
  },
};

const failing: ChatAdapter = {
  // biome-ignore lint/correctness/useYield: fails before any text, which is the error state.
  async *send() {
    throw new Error("The provider is unreachable.");
  },
};

const thread: ChatMessage[] = [
  { id: "u1", role: "user", content: "What does Keen own versus the host?" },
  { id: "a1", role: "assistant", content: reply, status: "complete" },
];

const meta: Meta<typeof Chat> = {
  title: "Components/Chat",
  component: Chat,
  decorators: [
    (Story) => (
      <div style={{ width: 380, height: 600 }}>
        <Story />
      </div>
    ),
  ],
  args: { adapter: streaming },
};
export default meta;

type Story = StoryObj<typeof Chat>;

export const Empty: Story = { args: { suggestions: ["What is Keen?", "How is the chat themed?"] } };
export const Completed: Story = { args: { initialMessages: thread } };
export const WithNames: Story = {
  args: { initialMessages: [{ ...(thread[0] as ChatMessage), detail: "voice" }, ...thread.slice(1)], showNames: true },
};
export const Stopped: Story = {
  args: {
    initialMessages: [thread[0] as ChatMessage, { id: "a1", role: "assistant", content: "Keen owns the chat UI,", status: "stopped" }],
  },
};
// Send a message to see the error notice and its Retry.
export const ErrorNotice: Story = { args: { adapter: failing, initialMessages: thread.slice(0, 1) } };
export const RateLimited: Story = { args: { initialMessages: thread, rateLimit: { retryAt: new Date(Date.now() + 5 * 60_000) } } };
export const Offline: Story = { args: { initialMessages: thread, online: false } };
