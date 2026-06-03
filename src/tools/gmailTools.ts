import Anthropic from "@anthropic-ai/sdk";
import { google } from "googleapis";
import { getOAuth2Client } from "../auth/google.js";
import { loadProfile, updateProfile } from "../storage/profile.js";
import { createEvent, listEvents, upsertEvent } from "./calendarTools.js";

let _anthropic: Anthropic | null = null;
function getAnthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

function getGmail() {
  return google.gmail({ version: "v1", auth: getOAuth2Client() });
}

export interface ParsedShift {
  date: string;         // YYYY-MM-DD
  startTime: string;    // HH:MM (24h)
  endTime: string;      // HH:MM (24h)
  role: string;
  location?: string;
  rawText: string;
}

// ─── Fetch HotSchedules shift emails from Gmail ───────────────────────────────

export async function fetchHotSchedulesEmails(
  maxResults = 20,
): Promise<{ id: string; subject: string; body: string; date: string; sentAt: number }[]> {
  const gmail = getGmail();

  // Search for HotSchedules schedule emails
  const query = 'from:@hotschedules.com subject:"schedule"';

  const listRes = await gmail.users.messages.list({
    userId: "me",
    q: query,
    maxResults,
  });

  const messages = listRes.data.messages ?? [];
  const results = [];

  for (const msg of messages) {
    const full = await gmail.users.messages.get({
      userId: "me",
      id: msg.id!,
      format: "full",
    });

    const headers = full.data.payload?.headers ?? [];
    const subject = headers.find((h) => h.name === "Subject")?.value ?? "";
    const dateHeader = headers.find((h) => h.name === "Date")?.value ?? "";
    const sentAt = parseInt(full.data.internalDate ?? "0", 10);

    const body = extractEmailBody(full.data.payload);

    results.push({ id: msg.id!, subject, body, date: dateHeader, sentAt });
  }

  // Oldest first → so when we apply shifts, newer emails overwrite older ones
  results.sort((a, b) => a.sentAt - b.sentAt);

  return results;
}

/**
 * Given emails (oldest→newest), build the authoritative shift per day.
 * Later emails override earlier ones for the same date — so a corrected
 * schedule replaces the original. A day a later email marks "Not Scheduled"
 * removes any earlier shift for that day.
 */
export function resolveLatestShifts(
  emails: { body: string; subject: string }[],
): ParsedShift[] {
  const byDate = new Map<string, ParsedShift>();

  for (const email of emails) {
    // Apply cancellations from this email first
    for (const clearedDate of parseNotScheduledDates(email.body)) {
      byDate.delete(clearedDate);
    }
    // Then apply this email's shifts (overwrites older ones for same date)
    for (const shift of parseShiftsFromEmail(email.body, email.subject)) {
      byDate.set(shift.date, shift);
    }
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function extractEmailBody(payload: any): string {
  if (!payload) return "";

  if (payload.body?.data) {
    return Buffer.from(payload.body.data, "base64url").toString("utf-8");
  }

  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return Buffer.from(part.body.data, "base64url").toString("utf-8");
      }
    }
    // Fall back to HTML part
    for (const part of payload.parts) {
      if (part.mimeType === "text/html" && part.body?.data) {
        const html = Buffer.from(part.body.data, "base64url").toString("utf-8");
        return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      }
      // Recurse into nested parts
      const nested = extractEmailBody(part);
      if (nested) return nested;
    }
  }

  return "";
}

// ─── Parse shift data from email body ────────────────────────────────────────
// Format (HotSchedules email):
//   Wednesday, September 2, 2026
//
//   11:15 AM
//   Schedule: Server
//   Job: SERVER
//
// No end time is provided — we default to DEFAULT_SHIFT_HOURS duration.

const DEFAULT_SHIFT_HOURS = 6;

export function parseShiftsFromEmail(body: string, _subject: string): ParsedShift[] {
  const shifts: ParsedShift[] = [];

  // Split into lines and clean up
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Date header: "Wednesday, September 2, 2026" or "Monday, September 7, 2026 - MODIFIED"
  const dateLineRe = /^(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),\s+(\w+ \d{1,2}, \d{4})/i;
  // Time: "11:15 AM" or "4:45 PM"
  const timeRe = /^(\d{1,2}:\d{2}\s*[AP]M)$/i;
  // Job line: "Job: SERVER"
  const jobRe = /^Job:\s*(.+)$/i;

  let currentDate: string | null = null;
  let currentTime: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Check for date header
    const dateMatch = line.match(dateLineRe);
    if (dateMatch) {
      currentDate = dateMatch[1]; // e.g. "September 2, 2026"
      currentTime = null;
      continue;
    }

    // Skip "-- Not Scheduled --"
    if (line.includes("Not Scheduled")) {
      currentTime = null;
      continue;
    }

    // Check for time
    const timeMatch = line.match(timeRe);
    if (timeMatch && currentDate) {
      currentTime = timeMatch[1].trim();
      continue;
    }

    // Check for Job line — this confirms a real shift
    const jobMatch = line.match(jobRe);
    if (jobMatch && currentDate && currentTime) {
      const role = jobMatch[1].trim(); // e.g. "SERVER"
      const date = parseDate(currentDate);
      if (date) {
        const startTime = to24h(currentTime);
        const endTime = addHours(startTime, DEFAULT_SHIFT_HOURS);
        shifts.push({
          date,
          startTime,
          endTime,
          role,
          rawText: `${currentDate} ${currentTime} — ${role}`,
        });
      }
      currentTime = null; // reset after capturing
      continue;
    }
  }

  // Also handle swap-accepted emails:
  // "now working on Jun 4, 2026 as a SERVER ... This shift starts at 10:15 AM"
  const swapPattern =
    /now working (?:on|this shift)(?: on)? (\w+ \d{1,2}, \d{4}) as a (\w+)[^.]*\.\s*This shift starts at (\d{1,2}:\d{2}\s*[AP]M)/gi;

  let swapMatch;
  while ((swapMatch = swapPattern.exec(body)) !== null) {
    const date = parseDate(swapMatch[1]);
    if (!date) continue;
    const role = swapMatch[2].trim();
    const startTime = to24h(swapMatch[3].trim());
    const endTime = addHours(startTime, DEFAULT_SHIFT_HOURS);
    shifts.push({ date, startTime, endTime, role, rawText: swapMatch[0] });
  }

  return shifts;
}

/**
 * Find dates this email explicitly marks as NOT scheduled.
 * Used to remove a previously-synced shift when a corrected email
 * cancels that day.
 */
export function parseNotScheduledDates(body: string): string[] {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const dateLineRe = /^(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),\s+(\w+ \d{1,2}, \d{4})/i;
  const cleared: string[] = [];
  let currentDate: string | null = null;

  for (const line of lines) {
    const dateMatch = line.match(dateLineRe);
    if (dateMatch) {
      currentDate = parseDate(dateMatch[1]);
      continue;
    }
    if (line.includes("Not Scheduled") && currentDate) {
      cleared.push(currentDate);
      currentDate = null;
    }
  }

  return cleared;
}

function parseDate(dateStr: string): string | null {
  // "September 2, 2026" → "2026-09-02"
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return null;
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  } catch {
    return null;
  }
}

function to24h(time: string): string {
  const upper = time.toUpperCase().trim();
  const meridiem = upper.endsWith("AM") ? "AM" : "PM";
  const timePart = upper.replace(/\s*[AP]M/, "").trim();
  const [h, m] = timePart.split(":").map(Number);
  let hour = h;
  if (meridiem === "PM" && h !== 12) hour += 12;
  if (meridiem === "AM" && h === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function addHours(time24: string, hours: number): string {
  const [h, m] = time24.split(":").map(Number);
  const totalMinutes = h * 60 + m + hours * 60;
  const newH = Math.floor(totalMinutes / 60) % 24;
  const newM = totalMinutes % 60;
  return `${String(newH).padStart(2, "0")}:${String(newM).padStart(2, "0")}`;
}

// ─── Parse shifts from a screenshot using Claude vision ──────────────────────

export async function parseShiftsFromImage(
  base64Image: string,
  mimeType: string,
): Promise<ParsedShift[]> {
  const response = await getAnthropic().messages.create({
    model: "claude-sonnet-4-5",
    max_tokens: 1024,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data: base64Image },
          },
          {
            type: "text",
            text: `This is a HotSchedules app screenshot. Extract only MY scheduled shifts — these are the rows that show a specific time (like "11:15 AM" or "4:45 PM") followed by a job title like "SERVER".

DO NOT include rows that say "X Shifts Available" — those are pickup opportunities, not my shifts.

The current year is ${new Date().getFullYear()}. If a date shows only month and day (like "Jul 22"), use ${new Date().getFullYear()} unless the month has already passed this year, in which case use ${new Date().getFullYear() + 1}.

Return a JSON array with one object per shift:
- date: "YYYY-MM-DD"
- startTime: "HH:MM" (24-hour format)
- endTime: "HH:MM" (24-hour, add 6 hours to start if no end time shown)
- role: the job title shown (e.g. "SERVER")

Respond with ONLY a raw JSON array, no markdown, no explanation.`,
          },
        ],
      },
    ],
  });

  const text = response.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") return [];

  console.log("Claude raw response:", text.text);

  try {
    // Strip markdown code fences if present
    const cleaned = text.text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    const raw = JSON.parse(cleaned) as Array<{
      date: string;
      startTime: string;
      endTime: string;
      role: string;
    }>;

    return raw.map((s) => ({
      date: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
      role: s.role,
      rawText: `${s.date} ${s.startTime} — ${s.role} (from screenshot)`,
    }));
  } catch {
    return [];
  }
}

// ─── Sync shifts from approved swap emails ────────────────────────────────────

export async function syncSwapEmails(): Promise<ShiftSyncResult> {
  const gmail = getGmail();

  const listRes = await gmail.users.messages.list({
    userId: "me",
    q: 'from:@hotschedules.com subject:"accepted and approved"',
    maxResults: 50,
  });

  const messages = listRes.data.messages ?? [];
  const shifts: ParsedShift[] = [];

  for (const msg of messages) {
    const full = await gmail.users.messages.get({
      userId: "me",
      id: msg.id!,
      format: "full",
    });
    const body = extractEmailBody(full.data.payload);
    const parsed = parseShiftsFromEmail(body, "");
    shifts.push(...parsed);
  }

  return syncShiftsToCalendar(shifts);
}

// ─── Sync shifts to Google Calendar ──────────────────────────────────────────

export interface ShiftSyncResult {
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Build a deterministic Google Calendar event ID for a shift, keyed by DATE only.
 * One work shift per day → if the shift's time changes in a later email, the
 * same event is updated in place instead of a second event being created.
 * Event IDs must be base32hex: characters a-v and 0-9 only.
 */
function shiftEventId(date: string): string {
  // date is "YYYY-MM-DD" — strip dashes, encode each digit into base32hex range
  let id = "hsshift";
  for (const ch of date.replace(/-/g, "")) {
    const code = ch.charCodeAt(0);
    id += "0123456789abcdefghijklmnopqrstuv"[code % 32];
  }
  return id;
}

export async function syncShiftsToCalendar(
  shifts: ParsedShift[],
): Promise<ShiftSyncResult> {
  const profile = loadProfile();
  const result: ShiftSyncResult = { created: 0, updated: 0, skipped: 0, errors: [] };

  if (shifts.length === 0) return result;

  // One shift per day — keep the last one if the same date appears twice
  const byDate = new Map<string, ParsedShift>();
  for (const s of shifts) byDate.set(s.date, s);

  for (const shift of byDate.values()) {
    try {
      const { action } = await upsertEvent({
        id: shiftEventId(shift.date),
        summary: `Work — ${shift.role}`,
        startDateTime: `${shift.date}T${shift.startTime}:00`,
        endDateTime: `${shift.date}T${shift.endTime}:00`,
        description: `HotSchedules shift\n${shift.rawText}`,
        colorId: profile.workEventColor,
      });
      if (action === "created") result.created++;
      else result.updated++;
      await delay(300); // stay well under Google's rate limit
    } catch (err: unknown) {
      result.errors.push(`Failed for ${shift.date}: ${String(err)}`);
    }
  }

  updateProfile({ lastShiftSync: new Date().toISOString() });
  return result;
}
