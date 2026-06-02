import Anthropic from "@anthropic-ai/sdk";
import { google } from "googleapis";
import { getOAuth2Client } from "../auth/google.js";
import { loadProfile, updateProfile } from "../storage/profile.js";
import { createEvent, listEvents } from "./calendarTools.js";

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
): Promise<{ id: string; subject: string; body: string; date: string }[]> {
  const gmail = getGmail();
  const profile = loadProfile();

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

    const body = extractEmailBody(full.data.payload);

    results.push({ id: msg.id!, subject, body, date: dateHeader });
  }

  return results;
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
  skipped: number;
  errors: string[];
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function syncShiftsToCalendar(
  shifts: ParsedShift[],
): Promise<ShiftSyncResult> {
  const profile = loadProfile();
  const result: ShiftSyncResult = { created: 0, skipped: 0, errors: [] };

  if (shifts.length === 0) return result;

  // Fetch all existing work events in one call covering the full date range
  const dates = shifts.map((s) => s.date).sort();
  const rangeStart = `${dates[0]}T00:00:00Z`;
  const rangeEnd = `${dates[dates.length - 1]}T23:59:59Z`;

  let existing: Awaited<ReturnType<typeof listEvents>> = [];
  try {
    existing = await listEvents(rangeStart, rangeEnd, 500);
  } catch (err) {
    console.warn("Could not fetch existing events for duplicate check:", err);
  }

  // Build a set of already-synced shift keys: "YYYY-MM-DD|HH:MM"
  const synced = new Set(
    existing
      .filter((e) => e.colorId === profile.workEventColor)
      .map((e) => {
        const d = e.start.slice(0, 10);
        const t = e.start.slice(11, 16);
        return `${d}|${t}`;
      }),
  );

  for (const shift of shifts) {
    const key = `${shift.date}|${shift.startTime}`;
    if (synced.has(key)) {
      result.skipped++;
      continue;
    }

    try {
      await createEvent({
        summary: `Work — ${shift.role}`,
        startDateTime: `${shift.date}T${shift.startTime}:00`,
        endDateTime: `${shift.date}T${shift.endTime}:00`,
        description: `HotSchedules shift\n${shift.rawText}`,
        colorId: profile.workEventColor,
      });
      result.created++;
      synced.add(key); // prevent double-create within same batch
      await delay(300); // stay well under Google's rate limit
    } catch (err) {
      result.errors.push(`Failed for ${shift.date}: ${String(err)}`);
    }
  }

  updateProfile({ lastShiftSync: new Date().toISOString() });
  return result;
}
