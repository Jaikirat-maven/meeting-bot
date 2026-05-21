import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inviteBotToEvent, listMeetEvents, loadCalendarAuth } from "./calendar.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pollMs = Number(process.env.CALENDAR_POLL_MS || 30_000);
const joinEarlyMs = Number(process.env.CALENDAR_JOIN_EARLY_MS || 60_000);
const leaveLateMs = Number(process.env.CALENDAR_LEAVE_LATE_MS || 5 * 60_000);
const dryRun = ["1", "true", "yes"].includes(String(process.env.CALENDAR_DRY_RUN || "").toLowerCase());
const autoInviteBot = ["1", "true", "yes"].includes(String(process.env.AUTO_INVITE_BOT || "").toLowerCase());
const botInviteEmail = process.env.BOT_INVITE_EMAIL || process.env.BOT_GOOGLE_EMAIL;
const launched = new Map();
const auth = loadCalendarAuth();

function eventKey(event) {
  return event.iCalUID || event.id || event.meetUrl;
}

function shouldJoin(event, now = Date.now()) {
  return event.start.getTime() - joinEarlyMs <= now && event.end.getTime() + leaveLateMs > now;
}

function maxMeetingMs(event, now = Date.now()) {
  return Math.max(60_000, event.end.getTime() + leaveLateMs - now);
}

async function ensureBotInvited(event) {
  if (!autoInviteBot) return;
  if (dryRun) {
    console.log("[calendar] would invite bot", {
      summary: event.summary,
      botEmail: botInviteEmail
    });
    return;
  }
  const result = await inviteBotToEvent({ auth, event, botEmail: botInviteEmail });
  console.log("[calendar] bot invite", {
    summary: event.summary,
    botEmail: botInviteEmail,
    ...result
  });
}

async function launchBot(event) {
  const key = eventKey(event);
  if (launched.has(key)) return;
  await ensureBotInvited(event);

  const env = {
    ...process.env,
    MEETING_URL: event.meetUrl,
    MAX_MEETING_MS: String(maxMeetingMs(event)),
    BROWSER_MODE: process.env.BROWSER_MODE || "cdp",
    OPEN_PEOPLE_PANEL: process.env.OPEN_PEOPLE_PANEL || "true"
  };

  const launchDetails = {
    summary: event.summary,
    start: event.start.toISOString(),
    end: event.end.toISOString(),
    meetUrl: event.meetUrl,
    maxMeetingMs: env.MAX_MEETING_MS
  };

  if (dryRun) {
    console.log("[calendar] would launch bot", launchDetails);
    launched.set(key, { dryRun: true });
    return;
  }

  console.log("[calendar] launching bot", launchDetails);
  const child = spawn(process.execPath, [path.join(rootDir, "src/index.js")], {
    cwd: rootDir,
    env,
    stdio: "inherit"
  });

  launched.set(key, child);
  child.on("exit", (code, signal) => {
    console.log("[calendar] bot exited", { summary: event.summary, code, signal });
    launched.delete(key);
  });
}

async function pollCalendar() {
  const events = await listMeetEvents({ auth });
  const now = Date.now();
  const eligible = events.filter((event) => shouldJoin(event, now));

  if (eligible.length === 0) {
    const next = events.find((event) => event.start.getTime() > now);
    if (next) {
      console.log("[calendar] waiting", {
        next: next.summary,
        start: next.start.toISOString(),
        meetUrl: next.meetUrl
      });
    } else {
      console.log("[calendar] no upcoming Meet events");
    }
    return;
  }

  for (const event of eligible) await launchBot(event);
}

console.log("[calendar] watching Google Calendar", {
  pollMs,
  joinEarlyMs,
  leaveLateMs,
  dryRun,
  autoInviteBot,
  botInviteEmail
});

await pollCalendar();
setInterval(() => {
  pollCalendar().catch((error) => {
    console.error(`[calendar] poll failed: ${error.stack || error.message}`);
  });
}, pollMs);
