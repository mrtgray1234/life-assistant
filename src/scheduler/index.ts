import cron from "node-cron";
import { Telegraf } from "telegraf";
import { sendOwnerMessage } from "../bot/telegram.js";
import { fetchHotSchedulesEmails, resolveLatestShifts, syncShiftsToCalendar } from "../tools/gmailTools.js";
import { loadProfile } from "../storage/profile.js";
import { isAuthenticated } from "../auth/google.js";

/**
 * Register all scheduled jobs on the bot instance.
 * Called once from index.ts after the bot is created.
 */
export function registerScheduledJobs(bot: Telegraf): void {
  const profile = loadProfile();

  // Sync is currently DISABLED. Set "syncEnabled": true in data/profile.json
  // (and redeploy) to turn the automatic HotSchedules sync back on.
  if (profile.syncEnabled !== true) {
    console.log("[Scheduler] Shift sync is DISABLED (profile.syncEnabled is not true). Skipping.");
    return;
  }

  // Run shift sync every N hours (default: every 4 hours)
  const intervalHours = profile.shiftSyncIntervalHours ?? 4;
  const cronExpression = `0 */${intervalHours} * * *`; // e.g. "0 */4 * * *"

  cron.schedule(cronExpression, async () => {
    console.log("[Scheduler] Running HotSchedules shift sync...");
    await runShiftSync(bot);
  });

  console.log(`[Scheduler] Shift sync scheduled every ${intervalHours} hours`);
}

export async function runShiftSync(bot?: Telegraf): Promise<string> {
  if (!isAuthenticated()) {
    const msg = "⚠️ Shift sync skipped — Google not authenticated.";
    console.warn(msg);
    return msg;
  }

  try {
    const emails = await fetchHotSchedulesEmails(100);
    console.log(`[Scheduler] Found ${emails.length} HotSchedules emails`);

    // Emails are oldest→newest; later emails override earlier ones per date,
    // and "Not Scheduled" days remove a previously-synced shift.
    const allShifts = resolveLatestShifts(emails);

    if (allShifts.length === 0) {
      return "No scheduled shifts found in Gmail.";
    }

    const result = await syncShiftsToCalendar(allShifts);

    const summary =
      `📅 *Shift Sync Complete*\n` +
      `✅ Created: ${result.created}\n` +
      `🔄 Updated: ${result.updated}` +
      (result.errors.length > 0
        ? `\n⚠️ Errors: ${result.errors.length}\n${result.errors.join("\n")}`
        : "");

    console.log("[Scheduler]", summary);

    // Only ping if something actually changed
    if (bot && (result.created > 0 || result.updated > 0)) {
      await sendOwnerMessage(bot, summary);
    }

    return summary;
  } catch (err) {
    const msg = `❌ Shift sync error: ${String(err)}`;
    console.error("[Scheduler]", msg);
    if (bot) await sendOwnerMessage(bot, msg);
    return msg;
  }
}

// Allow running directly: `npx tsx src/scheduler/index.ts`
if (process.argv[1]?.endsWith("scheduler/index.ts")) {
  import("dotenv/config").then(async () => {
    const result = await runShiftSync();
    console.log(result);
    process.exit(0);
  });
}
