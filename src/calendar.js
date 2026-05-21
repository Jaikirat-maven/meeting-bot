import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authenticate } from "@google-cloud/local-auth";
import { google } from "googleapis";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const scopes = ["https://www.googleapis.com/auth/calendar.events"];
const writeScope = "https://www.googleapis.com/auth/calendar.events";

export const calendarPaths = {
  credentials: path.resolve(rootDir, process.env.GOOGLE_CREDENTIALS_PATH || "credentials.json"),
  token: path.resolve(rootDir, process.env.GOOGLE_TOKEN_PATH || ".calendar-token.json")
};

export async function authorizeCalendar() {
  if (!fs.existsSync(calendarPaths.credentials)) {
    throw new Error(
      `Missing Google OAuth credentials at ${calendarPaths.credentials}. ` +
      "Create a Google Cloud Desktop OAuth client, download it as credentials.json, then run npm run calendar:auth."
    );
  }

  const auth = await authenticate({
    keyfilePath: calendarPaths.credentials,
    scopes
  });

  fs.writeFileSync(calendarPaths.token, JSON.stringify(auth.credentials || {}, null, 2));
  return auth;
}

export function loadCalendarAuth() {
  if (!fs.existsSync(calendarPaths.credentials)) {
    throw new Error(`Missing Google OAuth credentials at ${calendarPaths.credentials}. Run npm run calendar:auth first.`);
  }
  if (!fs.existsSync(calendarPaths.token)) {
    throw new Error(`Missing calendar token at ${calendarPaths.token}. Run npm run calendar:auth first.`);
  }

  const rawCredentials = JSON.parse(fs.readFileSync(calendarPaths.credentials, "utf8"));
  const installed = rawCredentials.installed || rawCredentials.web;
  if (!installed?.client_id || !installed?.client_secret) {
    throw new Error("credentials.json must contain a Google OAuth client.");
  }

  const auth = new google.auth.OAuth2(
    installed.client_id,
    installed.client_secret,
    installed.redirect_uris?.[0]
  );
  const token = JSON.parse(fs.readFileSync(calendarPaths.token, "utf8"));
  const tokenScopes = String(token.scope || "").split(/\s+/).filter(Boolean);
  if (!tokenScopes.includes(writeScope)) {
    throw new Error(
      `Calendar token at ${calendarPaths.token} does not include ${writeScope}. ` +
      "The saved token is from the old read-only flow. Move/delete .calendar-token.json and rerun npm run calendar:auth."
    );
  }
  auth.setCredentials(token);
  return auth;
}

export function extractMeetUrl(event) {
  const candidates = [];
  if (event.hangoutLink) candidates.push(event.hangoutLink);

  for (const entryPoint of event.conferenceData?.entryPoints || []) {
    if (entryPoint.entryPointType === "video" && entryPoint.uri) candidates.push(entryPoint.uri);
  }

  if (event.location) candidates.push(event.location);
  if (event.description) candidates.push(event.description);

  for (const candidate of candidates) {
    const match = String(candidate).match(/https:\/\/meet\.google\.com\/[a-z0-9-]+/i);
    if (match) return match[0];
  }
  return null;
}

export function eventWindow(event) {
  const startRaw = event.start?.dateTime || event.start?.date;
  const endRaw = event.end?.dateTime || event.end?.date;
  return {
    start: startRaw ? new Date(startRaw) : null,
    end: endRaw ? new Date(endRaw) : null
  };
}

export async function listMeetEvents({
  auth,
  calendarId = process.env.GOOGLE_CALENDAR_ID || "primary",
  lookAheadMs = Number(process.env.CALENDAR_LOOKAHEAD_MS || 6 * 60 * 60 * 1000),
  lookBehindMs = Number(process.env.CALENDAR_LOOKBEHIND_MS || 15 * 60 * 1000)
} = {}) {
  const calendar = google.calendar({ version: "v3", auth });
  const now = Date.now();
  const response = await calendar.events.list({
    calendarId,
    timeMin: new Date(now - lookBehindMs).toISOString(),
    timeMax: new Date(now + lookAheadMs).toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    conferenceDataVersion: 1,
    maxResults: Number(process.env.CALENDAR_MAX_RESULTS || 20)
  });

  return (response.data.items || [])
    .filter((event) => event.status !== "cancelled")
    .map((event) => {
      const { start, end } = eventWindow(event);
      return {
        id: event.id,
        iCalUID: event.iCalUID,
        summary: event.summary || "(untitled)",
        start,
        end,
        meetUrl: extractMeetUrl(event),
        attendees: event.attendees || [],
        organizer: event.organizer,
        creator: event.creator
      };
    })
    .filter((event) => event.meetUrl && event.start && event.end);
}

export async function inviteBotToEvent({
  auth,
  event,
  botEmail,
  calendarId = process.env.GOOGLE_CALENDAR_ID || "primary",
  sendUpdates = process.env.CALENDAR_INVITE_SEND_UPDATES || "none"
}) {
  if (!botEmail) throw new Error("BOT_INVITE_EMAIL is required when AUTO_INVITE_BOT=true.");
  if (event.attendees.some((attendee) => attendee.email?.toLowerCase() === botEmail.toLowerCase())) {
    return { invited: false, reason: "already_attendee" };
  }

  const calendar = google.calendar({ version: "v3", auth });
  const attendees = [
    ...event.attendees,
    {
      email: botEmail,
      responseStatus: "accepted"
    }
  ];

  await calendar.events.patch({
    calendarId,
    eventId: event.id,
    sendUpdates,
    requestBody: { attendees }
  });

  return { invited: true, reason: "added_attendee" };
}
