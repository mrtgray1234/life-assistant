import "dotenv/config";
import { fetchHotSchedulesEmails, parseShiftsFromEmail } from "../tools/gmailTools.js";

const emails = await fetchHotSchedulesEmails(100);

for (const email of emails) {
  console.log("=== EMAIL ===");
  console.log("Subject:", email.subject);
  console.log("Date:", email.date);
  console.log("--- BODY (first 1000 chars) ---");
  console.log(email.body.slice(0, 1000));
  console.log("--- PARSED SHIFTS ---");
  const shifts = parseShiftsFromEmail(email.body, email.subject);
  console.log(shifts.length > 0 ? shifts : "NONE");
  console.log("\n");
}
