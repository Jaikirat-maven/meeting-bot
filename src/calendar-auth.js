import { authorizeCalendar, calendarPaths } from "./calendar.js";

try {
  await authorizeCalendar();
} catch (error) {
  console.error(`[calendar] ${error.message}`);
  console.error("");
  console.error("Setup required:");
  console.error("1. Open Google Cloud Console and create/select a project.");
  console.error("2. Enable Google Calendar API.");
  console.error("3. Create OAuth client credentials for a Desktop app.");
  console.error(`4. Download the JSON file and save it as: ${calendarPaths.credentials}`);
  console.error("5. Rerun: npm run calendar:auth");
  process.exit(1);
}

console.log("[calendar] Google Calendar access authorized.");
console.log(`[calendar] credentials: ${calendarPaths.credentials}`);
console.log(`[calendar] token: ${calendarPaths.token}`);
