import "dotenv/config";
import { createBot } from "./bot/telegram.js";
import { registerScheduledJobs } from "./scheduler/index.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  throw new Error("TELEGRAM_BOT_TOKEN is required. Copy .env.example → .env and fill it in.");
}

const bot = createBot(token);
registerScheduledJobs(bot);

// Graceful shutdown
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));

console.log("🤖 Life Assistant starting...");
bot.launch().then(() => {
  console.log("✅ Bot is running. Send a message on Telegram to start.");
}).catch((err) => {
  console.error("Failed to start bot:", err);
  process.exit(1);
});
