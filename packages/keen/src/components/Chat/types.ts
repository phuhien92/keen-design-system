// Chat's data types and default labels. docs/components/chat.json owns both; a test keeps the default labels equal.
export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  status?: "complete" | "stopped" | "error";
  detail?: string;
}

export interface ChatRequest {
  messages: readonly ChatMessage[];
}

export interface ChatAdapter {
  send(request: ChatRequest, signal: AbortSignal): AsyncIterable<string>;
}

export interface ChatRateLimit {
  retryAt?: Date;
}

export interface ChatErrorDescription {
  title: string;
  detail?: string;
}

export interface ChatLabels {
  title: string;
  conversation: string;
  input: string;
  placeholder: string;
  send: string;
  stop: string;
  retry: string;
  thinking: string;
  stopped: string;
  errorTitle: string;
  errorDetail: string;
  interruptedTitle: string;
  interruptedDetail: string;
  userName: string;
  assistantName: string;
  emptyTitle: string;
  emptyBody: string;
  rateLimitTitle: string;
  rateLimitCountdown: string;
  rateLimitUntil: string;
  rateLimitDetail: string;
  rateLimitLifted: string;
  offlineTitle: string;
  offlineDetail: string;
  backOnline: string;
}

export const defaultLabels: ChatLabels = {
  title: "Assistant",
  conversation: "Conversation",
  input: "Message",
  placeholder: "Ask a question…",
  send: "Send",
  stop: "Stop",
  retry: "Retry",
  thinking: "Thinking…",
  stopped: "Response stopped",
  errorTitle: "Couldn't get a response.",
  errorDetail: "Check your connection, then retry.",
  interruptedTitle: "Response interrupted.",
  interruptedDetail: "The partial reply above is kept. Retry replaces it.",
  userName: "You",
  assistantName: "Assistant",
  emptyTitle: "How can I help?",
  emptyBody: "Ask a question to get started.",
  rateLimitTitle: "Message limit reached.",
  rateLimitCountdown: "You can send again in {time}.",
  rateLimitUntil: "You can send again at {time}.",
  rateLimitDetail: "Try again in a little while.",
  rateLimitLifted: "You can send messages again.",
  offlineTitle: "You're offline.",
  offlineDetail: "Your draft is kept. Send works again when you reconnect.",
  backOnline: "Back online.",
};
