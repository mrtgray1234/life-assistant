import { config } from "dotenv";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, "../../.env") });

const { listEvents, deleteEvent } = await import("../tools/calendarTools.js");
const { loadProfile } = await import("../storage/profile.js");

const profile = loadProfile();

// Look across a wide range — past 1 month to 1 year ahead
const start = new Date();
start.setMonth(start.getMonth() - 1);
const end = new Date();
end.setFullYear(end.getFullYear() + 1);

const events = await listEvents(start.toISOString(), end.toISOString(), 2500);

// Match work shifts: correct color AND summary starts with "Work —"
const workEvents = events.filter(
  (e) => e.colorId === profile.workEventColor && e.summary.startsWith("Work —"),
);

console.log(`Found ${workEvents.length} work shift events to delete.`);

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

let deleted = 0;
for (const e of workEvents) {
  try {
    await deleteEvent(e.id);
    deleted++;
    console.log(`Deleted: ${e.summary} @ ${e.start}`);
    await delay(250);
  } catch (err) {
    console.error(`Failed to delete ${e.id}:`, String(err));
  }
}

console.log(`\n✓ Deleted ${deleted} work shift events. You can now re-sync cleanly.`);
