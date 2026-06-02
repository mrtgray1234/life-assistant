import { config } from "dotenv";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, "../../.env") });

const { parseShiftsFromImage } = await import("../tools/gmailTools.js");

const imagePath = join(__dirname, "../../data/test-schedule.png");
const base64 = readFileSync(imagePath).toString("base64");

console.log("Parsing image...");
const shifts = await parseShiftsFromImage(base64, "image/png");
console.log("Result:", JSON.stringify(shifts, null, 2));
