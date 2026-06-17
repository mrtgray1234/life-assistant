import { readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROFILE_PATH = join(__dirname, "../../data/profile.json");

export interface UserProfile {
  timezone: string;
  calendarId: string;
  workEventColor: string;
  workEventColorName: string;
  noEventsBeforeHour: number;
  hotschedulesEmailLabel: string;
  shiftSyncIntervalHours: number;
  lastShiftSync: string | null;
  syncEnabled?: boolean;
}

export function loadProfile(): UserProfile {
  return JSON.parse(readFileSync(PROFILE_PATH, "utf-8"));
}

export function saveProfile(profile: UserProfile): void {
  writeFileSync(PROFILE_PATH, JSON.stringify(profile, null, 2));
}

export function updateProfile(updates: Partial<UserProfile>): UserProfile {
  const profile = loadProfile();
  const updated = { ...profile, ...updates };
  saveProfile(updated);
  return updated;
}
