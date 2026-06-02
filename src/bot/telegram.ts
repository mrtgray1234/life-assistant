import { Telegraf, Context } from "telegraf";
import { message } from "telegraf/filters";
import { chat, clearHistory } from "../agents/orchestrator.js";
import { isAuthenticated } from "../auth/google.js";
import { parseShiftsFromImage, syncShiftsToCalendar } from "../tools/gmailTools.js";

export function createBot(token: string): Telegraf {
  const bot = new Telegraf(token);

  // Middleware: only allow the owner's chat ID (set TELEGRAM_CHAT_ID in .env)
  const ownerId = process.env.TELEGRAM_CHAT_ID
    ? parseInt(process.env.TELEGRAM_CHAT_ID, 10)
    : null;

  bot.use(async (ctx, next) => {
    if (ownerId && ctx.from?.id !== ownerId) {
      await ctx.reply("Unauthorized.");
      return;
    }
    return next();
  });

  // ─── Commands ───────────────────────────────────────────────────────────────

  bot.command("start", async (ctx) => {
    const authStatus = isAuthenticated() ? "✅ Google connected" : "⚠️ Google not connected — run OAuth setup";
    await ctx.reply(
      `👋 Life Assistant ready!\n\n${authStatus}\n\nJust send me a message to interact with your calendar.\n\n/help — show commands\n/clear — clear conversation history`,
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      `*Commands*\n` +
        `/start — status\n` +
        `/clear — reset conversation\n` +
        `/schedule — show today's schedule\n\n` +
        `*Examples*\n` +
        `• "What do I have tomorrow?"\n` +
        `• "Find me a 2-hour slot next week"\n` +
        `• "Add lunch with Sarah on Friday at noon"`,
      { parse_mode: "Markdown" },
    );
  });

  bot.command("clear", async (ctx) => {
    clearHistory(ctx.chat.id);
    await ctx.reply("Conversation history cleared.");
  });

  bot.command("schedule", async (ctx) => {
    const today = new Date();
    const start = new Date(today);
    start.setHours(0, 0, 0, 0);
    const end = new Date(today);
    end.setHours(23, 59, 59, 999);

    await ctx.reply("Fetching today's schedule...");
    const response = await chat(
      ctx.chat.id,
      `Show me everything on my calendar today (${today.toDateString()}).`,
    );
    await sendLongMessage(ctx, response);
  });

  // ─── Photo handler — send a screenshot of your schedule ─────────────────────

  bot.on(message("photo"), async (ctx) => {
    await ctx.sendChatAction("typing");
    await ctx.reply("Got your screenshot — extracting shifts...");

    try {
      // Get the highest-res version of the photo
      const photos = ctx.message.photo;
      const best = photos[photos.length - 1];
      const fileLink = await ctx.telegram.getFileLink(best.file_id);

      // Download image as base64
      const res = await fetch(fileLink.href);
      const buffer = Buffer.from(await res.arrayBuffer());
      const base64 = buffer.toString("base64");
      const url = fileLink.href.toLowerCase();
      const mimeType = url.endsWith(".png") ? "image/png" : "image/jpeg";

      const shifts = await parseShiftsFromImage(base64, mimeType);

      if (shifts.length === 0) {
        await ctx.reply("Couldn't find any shifts in that image. Make sure it shows dates and times clearly.");
        return;
      }

      const preview = shifts
        .map((s) => `• ${s.date} ${s.startTime}–${s.endTime} (${s.role})`)
        .join("\n");

      await ctx.reply(`Found ${shifts.length} shift(s):\n${preview}\n\nAdding to calendar...`);

      const result = await syncShiftsToCalendar(shifts);

      await ctx.reply(
        `✅ Done!\n` +
        `Created: ${result.created}\n` +
        `Skipped (already exists): ${result.skipped}` +
        (result.errors.length > 0 ? `\n⚠️ Errors: ${result.errors.join(", ")}` : ""),
      );
    } catch (err) {
      console.error("Photo handler error:", err);
      await ctx.reply("Something went wrong processing the image. Try again.");
    }
  });

  // ─── Document handler — send image as file to avoid compression ─────────────

  bot.on(message("document"), async (ctx) => {
    const doc = ctx.message.document;
    const mime = doc.mime_type ?? "";
    if (!mime.startsWith("image/")) {
      await ctx.reply("Send an image file (PNG or JPG) of your schedule.");
      return;
    }

    await ctx.sendChatAction("typing");
    await ctx.reply("Got your schedule — extracting shifts...");

    try {
      const fileLink = await ctx.telegram.getFileLink(doc.file_id);
      const res = await fetch(fileLink.href);
      const buffer = Buffer.from(await res.arrayBuffer());
      const base64 = buffer.toString("base64");
      const mimeType = mime as "image/jpeg" | "image/png";

      const shifts = await parseShiftsFromImage(base64, mimeType);

      if (shifts.length === 0) {
        await ctx.reply("Couldn't find any shifts. Make sure the image shows your assigned shifts with times.");
        return;
      }

      const preview = shifts
        .map((s) => `• ${s.date} ${s.startTime}–${s.endTime} (${s.role})`)
        .join("\n");

      await ctx.reply(`Found ${shifts.length} shift(s):\n${preview}\n\nAdding to calendar...`);
      const result = await syncShiftsToCalendar(shifts);
      await ctx.reply(
        `✅ Done!\nCreated: ${result.created}\nSkipped: ${result.skipped}` +
        (result.errors.length > 0 ? `\n⚠️ ${result.errors.join(", ")}` : ""),
      );
    } catch (err) {
      console.error("Document handler error:", err);
      await ctx.reply("Something went wrong. Try again.");
    }
  });

  // ─── Main message handler ────────────────────────────────────────────────────

  bot.on(message("text"), async (ctx) => {
    const userText = ctx.message.text;

    // Show typing indicator
    await ctx.sendChatAction("typing");

    try {
      if (!isAuthenticated()) {
        await ctx.reply(
          "⚠️ Google not connected. Run the OAuth setup first:\n`npx tsx src/auth/google.ts`",
          { parse_mode: "Markdown" },
        );
        return;
      }

      const response = await chat(ctx.chat.id, userText);
      await sendLongMessage(ctx, response);
    } catch (err) {
      console.error("Error handling message:", err);
      await ctx.reply("Something went wrong. Please try again.");
    }
  });

  return bot;
}

// Telegram messages have a 4096 char limit — split long responses
async function sendLongMessage(ctx: Context, text: string) {
  const MAX = 4000;
  if (text.length <= MAX) {
    await ctx.reply(text);
    return;
  }
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += MAX) {
    chunks.push(text.slice(i, i + MAX));
  }
  for (const chunk of chunks) {
    await ctx.reply(chunk);
  }
}

/** Send a proactive message to the owner (called by the scheduler) */
export async function sendOwnerMessage(bot: Telegraf, text: string): Promise<void> {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) {
    console.warn("TELEGRAM_CHAT_ID not set — cannot send proactive message");
    return;
  }
  await bot.telegram.sendMessage(chatId, text);
}
