import { google, calendar_v3 } from "googleapis";
import { getOAuth2Client } from "../auth/google.js";
import { loadProfile } from "../storage/profile.js";

function getCalendar() {
  return google.calendar({ version: "v3", auth: getOAuth2Client() });
}

export interface CalendarEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  description?: string;
  colorId?: string;
  location?: string;
}

// ─── Tool definitions for Claude ────────────────────────────────────────────

export const calendarToolDefinitions = [
  {
    name: "list_events",
    description:
      "List calendar events within a date range. Returns events sorted by start time.",
    input_schema: {
      type: "object",
      properties: {
        startDate: {
          type: "string",
          description: "Start of range (ISO 8601, e.g. 2025-06-01T00:00:00-04:00)",
        },
        endDate: {
          type: "string",
          description: "End of range (ISO 8601)",
        },
        maxResults: {
          type: "number",
          description: "Max events to return (default 20)",
        },
      },
      required: ["startDate", "endDate"],
    },
  },
  {
    name: "find_free_slots",
    description:
      "Find free time slots in the calendar between two dates. Returns blocks of available time.",
    input_schema: {
      type: "object",
      properties: {
        startDate: { type: "string", description: "Start date (ISO 8601)" },
        endDate: { type: "string", description: "End date (ISO 8601)" },
        durationMinutes: {
          type: "number",
          description: "Minimum slot duration in minutes",
        },
      },
      required: ["startDate", "endDate", "durationMinutes"],
    },
  },
  {
    name: "create_event",
    description:
      "Create a calendar event. Always confirm with the user before calling this.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Event title" },
        startDateTime: { type: "string", description: "Start (ISO 8601)" },
        endDateTime: { type: "string", description: "End (ISO 8601)" },
        description: { type: "string", description: "Optional event description" },
        location: { type: "string", description: "Optional location" },
        colorId: {
          type: "string",
          description:
            "Optional color ID (1=Lavender, 2=Sage, 3=Grape, 4=Flamingo, 5=Banana, 6=Tangerine, 7=Peacock, 8=Blueberry, 9=Basil, 10=Tomato, 11=Tomato)",
        },
      },
      required: ["summary", "startDateTime", "endDateTime"],
    },
  },
  {
    name: "update_event",
    description:
      "Update an existing calendar event. Always confirm with the user before calling this.",
    input_schema: {
      type: "object",
      properties: {
        eventId: { type: "string", description: "The event ID to update" },
        summary: { type: "string" },
        startDateTime: { type: "string" },
        endDateTime: { type: "string" },
        description: { type: "string" },
        location: { type: "string" },
      },
      required: ["eventId"],
    },
  },
  {
    name: "delete_event",
    description:
      "Delete a calendar event. Always confirm with the user before calling this.",
    input_schema: {
      type: "object",
      properties: {
        eventId: { type: "string", description: "The event ID to delete" },
      },
      required: ["eventId"],
    },
  },
] as const;

// ─── Tool implementations ────────────────────────────────────────────────────

export async function listEvents(
  startDate: string,
  endDate: string,
  maxResults = 20,
): Promise<CalendarEvent[]> {
  const cal = getCalendar();
  const profile = loadProfile();

  const res = await cal.events.list({
    calendarId: profile.calendarId,
    timeMin: startDate,
    timeMax: endDate,
    maxResults,
    singleEvents: true,
    orderBy: "startTime",
  });

  return (res.data.items ?? []).map(toCalendarEvent);
}

export async function findFreeSlots(
  startDate: string,
  endDate: string,
  durationMinutes: number,
): Promise<{ start: string; end: string }[]> {
  const cal = getCalendar();
  const profile = loadProfile();

  const res = await cal.freebusy.query({
    requestBody: {
      timeMin: startDate,
      timeMax: endDate,
      timeZone: profile.timezone,
      items: [{ id: profile.calendarId }],
    },
  });

  const busy = res.data.calendars?.[profile.calendarId]?.busy ?? [];
  const slots: { start: string; end: string }[] = [];
  const rangeStart = new Date(startDate);
  const rangeEnd = new Date(endDate);
  const minHour = profile.noEventsBeforeHour;

  let cursor = new Date(rangeStart);

  for (const block of busy) {
    const busyStart = new Date(block.start!);
    const busyEnd = new Date(block.end!);

    // Free window from cursor to busyStart
    if (cursor < busyStart) {
      const freeEnd = busyStart;
      pushSlots(cursor, freeEnd, durationMinutes, minHour, slots);
    }
    cursor = busyEnd > cursor ? busyEnd : cursor;
  }

  // Remaining free time after last busy block
  if (cursor < rangeEnd) {
    pushSlots(cursor, rangeEnd, durationMinutes, minHour, slots);
  }

  return slots;
}

function pushSlots(
  from: Date,
  to: Date,
  durationMinutes: number,
  minHour: number,
  slots: { start: string; end: string }[],
) {
  const dur = durationMinutes * 60 * 1000;
  let cur = new Date(from);

  while (cur.getTime() + dur <= to.getTime()) {
    if (cur.getHours() >= minHour) {
      const end = new Date(cur.getTime() + dur);
      if (end.getHours() <= 23) {
        slots.push({ start: cur.toISOString(), end: end.toISOString() });
      }
    }
    cur = new Date(cur.getTime() + dur);
  }
}

export async function createEvent(params: {
  summary: string;
  startDateTime: string;
  endDateTime: string;
  description?: string;
  location?: string;
  colorId?: string;
}): Promise<CalendarEvent> {
  const cal = getCalendar();
  const profile = loadProfile();

  const event: calendar_v3.Schema$Event = {
    summary: params.summary,
    description: params.description,
    location: params.location,
    colorId: params.colorId,
    start: { dateTime: params.startDateTime, timeZone: profile.timezone },
    end: { dateTime: params.endDateTime, timeZone: profile.timezone },
  };

  const res = await cal.events.insert({
    calendarId: profile.calendarId,
    requestBody: event,
  });

  return toCalendarEvent(res.data);
}

export async function updateEvent(
  eventId: string,
  updates: {
    summary?: string;
    startDateTime?: string;
    endDateTime?: string;
    description?: string;
    location?: string;
  },
): Promise<CalendarEvent> {
  const cal = getCalendar();
  const profile = loadProfile();

  const patch: calendar_v3.Schema$Event = {
    summary: updates.summary,
    description: updates.description,
    location: updates.location,
  };
  if (updates.startDateTime)
    patch.start = { dateTime: updates.startDateTime, timeZone: profile.timezone };
  if (updates.endDateTime)
    patch.end = { dateTime: updates.endDateTime, timeZone: profile.timezone };

  const res = await cal.events.patch({
    calendarId: profile.calendarId,
    eventId,
    requestBody: patch,
  });

  return toCalendarEvent(res.data);
}

export async function deleteEvent(eventId: string): Promise<{ success: boolean }> {
  const cal = getCalendar();
  const profile = loadProfile();

  await cal.events.delete({ calendarId: profile.calendarId, eventId });
  return { success: true };
}

function toCalendarEvent(e: calendar_v3.Schema$Event): CalendarEvent {
  return {
    id: e.id ?? "",
    summary: e.summary ?? "(no title)",
    start: e.start?.dateTime ?? e.start?.date ?? "",
    end: e.end?.dateTime ?? e.end?.date ?? "",
    description: e.description ?? undefined,
    colorId: e.colorId ?? undefined,
    location: e.location ?? undefined,
  };
}
