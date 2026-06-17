import { config } from "dotenv";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, "../../.env") });

const { listEvents, deleteEvent } = await import("../tools/calendarTools.js");
const { loadProfile } = await import("../storage/profile.js");

const profile = loadProfile();

// Wide range: 2 years back to 2 years ahead, to catch everything
const start = new Date();
start.setFullYear(start.getFullYear() - 2);
const end = new Date();
end.setFullYear(end.getFullYear() + 2);

console.log("Scanning calendar for work shift events...");
const events = await listEvents(start.toISOString(), end.toISOString(), 2500);

// Match anything that looks like a synced work shift:
//   - the work color, OR
//   - a title starting with "Work —"
const workEvents = events.filter(
  (e) =>
    e.colorId === profile.workEventColor ||
    e.summary.startsWith("Work —") ||
    e.summary.startsWith("Work -"),
);

console.log(`Found ${workEvents.length} work shift events to delete.\n`);

if (workEvents.length === 0) {
  console.log("Nothing to clean up.");
  process.exit(0);
}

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

console.log(`\n✓ Deleted ${deleted} of ${workEvents.length} work shift events.`);
process.exit(0);
