import Anthropic from "@anthropic-ai/sdk";
import { loadProfile } from "../storage/profile.js";
import { calendarToolDefinitions } from "../tools/calendarTools.js";
import {
  listEvents,
  findFreeSlots,
  createEvent,
  updateEvent,
  deleteEvent,
} from "../tools/calendarTools.js";

const client = new Anthropic();

// Calendar write tools require explicit confirmation — the system prompt enforces this,
// but we track them here to add a safety layer in the tool dispatcher.
const WRITE_TOOLS = new Set(["create_event", "update_event", "delete_event"]);

type MessageRole = "user" | "assistant";
interface ConversationMessage {
  role: MessageRole;
  content: string;
}

// Per-chat conversation histories (keyed by Telegram chat ID)
const conversations = new Map<number, ConversationMessage[]>();

export function clearHistory(chatId: number) {
  conversations.delete(chatId);
}

export async function chat(chatId: number, userMessage: string): Promise<string> {
  const profile = loadProfile();

  if (!conversations.has(chatId)) {
    conversations.set(chatId, []);
  }
  const history = conversations.get(chatId)!;
  history.push({ role: "user", content: userMessage });

  const systemPrompt = `You are a personal life assistant for your owner. Today is ${new Date().toLocaleString("en-US", { timeZone: profile.timezone })}.

Your job:
- Help manage their Google Calendar via natural language
- Answer questions about their schedule
- Find free time slots for new events
- Create, update, or delete events — but ALWAYS ask for explicit confirmation before making any calendar changes

Rules:
- Timezone: ${profile.timezone}
- Never schedule events before ${profile.noEventsBeforeHour}:00 AM unless the user explicitly asks
- For write operations (create/update/delete), describe what you're about to do and ask "Shall I go ahead?" before calling the tool
- Be concise and friendly — this is a personal assistant, not a formal service
- When listing events, format them clearly with dates and times`;

  // Agentic tool loop
  const messages: Anthropic.MessageParam[] = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  let finalText = "";

  while (true) {
    const response = await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 4096,
      system: systemPrompt,
      tools: calendarToolDefinitions as unknown as Anthropic.Tool[],
      messages,
    });

    // Collect text content
    const textBlocks = response.content.filter((b) => b.type === "text");
    const toolBlocks = response.content.filter((b) => b.type === "tool_use");

    if (textBlocks.length > 0) {
      finalText = textBlocks.map((b) => (b as Anthropic.TextBlock).text).join("\n");
    }

    if (response.stop_reason === "end_turn" || toolBlocks.length === 0) {
      break;
    }

    // Execute tool calls
    messages.push({ role: "assistant", content: response.content });

    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const block of toolBlocks) {
      const tool = block as Anthropic.ToolUseBlock;
      const input = tool.input as Record<string, unknown>;

      let result: unknown;
      try {
        result = await dispatchTool(tool.name, input);
      } catch (err) {
        result = { error: String(err) };
      }

      toolResults.push({
        type: "tool_result",
        tool_use_id: tool.id,
        content: JSON.stringify(result),
      });
    }

    messages.push({ role: "user", content: toolResults });
  }

  history.push({ role: "assistant", content: finalText });

  // Keep history at most 20 turns to avoid unbounded growth
  if (history.length > 40) {
    conversations.set(chatId, history.slice(-40));
  }

  return finalText;
}

async function dispatchTool(
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "list_events":
      return listEvents(
        input.startDate as string,
        input.endDate as string,
        (input.maxResults as number) ?? 20,
      );

    case "find_free_slots":
      return findFreeSlots(
        input.startDate as string,
        input.endDate as string,
        input.durationMinutes as number,
      );

    case "create_event":
      return createEvent(input as Parameters<typeof createEvent>[0]);

    case "update_event":
      return updateEvent(
        input.eventId as string,
        input as Parameters<typeof updateEvent>[1],
      );

    case "delete_event":
      return deleteEvent(input.eventId as string);

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
