# Google Meet Audio Bot

Minimal meeting bot inspired by Vexa's Google Meet path. It does three things:

1. Opens Google Meet with Playwright.
2. Joins the meeting as a guest or with a persistent Chrome profile.
3. Captures mixed meeting audio and streams 16 kHz mono PCM chunks plus speaker events over WebSocket.

Transcription is deliberately not included. The local receiver writes a mixed-audio WAV file and event log so you can inspect the output now and swap the receiver for a transcription API later.

## Setup

Install Google Chrome, then install Node dependencies:

```bash
npm install
```

Create local config:

```bash
cp .env.example .env
```

Start the audio receiver:

```bash
npm run receiver
```

In another terminal, run the bot:

```bash
MEETING_URL="https://meet.google.com/abc-defg-hij" npm start
```

The receiver writes output to `captures/<run-id>/`:

- `mixed_meeting_audio.wav`: 16 kHz mono PCM WAV for the meeting mix.
- `events.jsonl`: capture, participant, chunk, and speaker events.

## Authenticated Meetings

Some Google Meet rooms do not admit anonymous guests. Use the persistent Chrome profile once:

```bash
npm run login
```

This opens native Google Chrome, not Playwright. Google often blocks account sign-in from automated browsers with "This browser or app may not be secure", so the login step intentionally uses a normal Chrome process with the bot profile directory.

Before running this, fully quit any existing Chrome windows. Sign in to Google in the opened browser, confirm that `https://meet.google.com/` shows the signed-in account, then close that Chrome window before running the bot. Future bot runs reuse `.chrome-profile`.

If you already created a blocked or bad profile, remove `.chrome-profile` and run `npm run login` again.

To prevent accidental guest joins:

```bash
REQUIRE_SIGNED_IN=true MEETING_URL="https://meet.google.com/abc-defg-hij" npm start
```

## Runtime Config

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEETING_URL` | required | Google Meet URL to join. |
| `BOT_NAME` | `Meeting Capture Bot` | Guest display name. Ignored when signed in. |
| `SELF_NAME` | `BOT_NAME` | Name Meet shows for the bot account. Used to exclude the bot from remote-speaker attribution. |
| `CAPTURE_WS_URL` | `ws://127.0.0.1:7071` | Downstream receiver for audio chunks. |
| `CAPTURE_HOST` | `127.0.0.1` | Receiver bind host for `npm run receiver`. |
| `CAPTURE_PORT` | `7071` | Receiver port for `npm run receiver`. |
| `USER_DATA_DIR` | `.chrome-profile` | Persistent Chrome profile directory. |
| `HEADLESS` | `false` | Run the meeting browser headless in both `cdp` and `playwright` modes. `npm run login` still opens headed Chrome. |
| `BROWSER_CHANNEL` | `chrome` | Playwright browser channel. |
| `BROWSER_MODE` | `cdp` | `cdp` launches native Chrome and attaches to it. Use `playwright` only for guest/testing flows. |
| `CDP_PORT` | auto | Optional local DevTools port used by `BROWSER_MODE=cdp`. Leave unset unless you need a fixed port. |
| `CHROME_EXECUTABLE_PATH` | unset | Optional explicit Chrome path. |
| `REQUIRE_SIGNED_IN` | `false` | Stop instead of joining as guest when Meet shows the guest-name field. |
| `OPEN_PEOPLE_PANEL` | `true` | Try to open Meet's People panel after joining so participant names are visible in the DOM. |
| `TARGET_SAMPLE_RATE` | `16000` | Browser-side resampling target. |
| `AUDIO_CHUNK_MS` | `10000` | Mixed PCM chunk duration sent to the receiver/API. Speaker events still emit immediately. |
| `MAX_MEETING_MS` | `0` | Auto-stop after this many ms. `0` means run until interrupted. |

## WebSocket Message Shape

The bot now follows the Vexa-style model: one mixed meeting audio stream plus separate speaker events. Audio chunks are JSON messages:

```json
{
  "type": "audio_chunk",
  "platform": "google_meet",
  "streamId": "mixed",
  "source": "mixed",
  "activeSpeakers": [{ "speaker": "Alice", "participantId": "abc", "method": "dom_indicator" }],
  "sampleRate": 16000,
  "channels": 1,
  "encoding": "pcm_s16le",
  "sequence": 42,
  "capturedAt": "2026-05-21T15:30:00.000Z",
  "chunkMs": 10000,
  "durationMs": 10000,
  "rms": 0.042,
  "pcm": "base64..."
}
```

Speaker changes are separate events:

```json
{
  "type": "speaker_event",
  "eventType": "SPEAKER_START",
  "speaker": "Alice",
  "participantId": "abc",
  "method": "dom_indicator",
  "streamId": "mixed",
  "relativeTimestampMs": 12034
}
```

This is the contract your transcription service should consume: transcribe mixed audio, then use `speaker_event` timestamps to attribute segments.

## Notes

- Get consent before recording meetings and check your organization's policy.
- Guest bots can remain in the lobby until admitted.
- Google Meet does not reliably expose one browser audio stream per person. The Vexa-style reliable model is mixed meeting audio plus separate speaker events inferred from Meet's participant DOM.
- This is a focused starting point, not the full Vexa service stack.

## Calendar Auto-Join

The calendar watcher uses the official Google Calendar API. Create a Google Cloud OAuth client for a Desktop app, download it as `credentials.json`, and put it in this folder.

Authorize once:

```bash
npm run calendar:auth
```

If you previously authorized the older read-only calendar flow, re-authorize for event write access:

```bash
mv .calendar-token.json .calendar-token.readonly.json
npm run calendar:auth
```

Run the receiver:

```bash
npm run receiver
```

Run the calendar watcher:

```bash
SELF_NAME="Genie Transcribe" BOT_NAME="Genie Transcribe" REQUIRE_SIGNED_IN=true npm run calendar:watch
```

The watcher polls your calendar, finds events with Google Meet links in `hangoutLink`, `conferenceData.entryPoints`, location, or description, and starts the bot shortly before the event.

Useful config:

| Variable | Default | Meaning |
| --- | --- | --- |
| `GOOGLE_CREDENTIALS_PATH` | `credentials.json` | OAuth client file from Google Cloud. |
| `GOOGLE_TOKEN_PATH` | `.calendar-token.json` | Stored Calendar OAuth token. |
| `GOOGLE_CALENDAR_ID` | `primary` | Calendar ID to monitor. |
| `CALENDAR_POLL_MS` | `30000` | Poll interval. |
| `CALENDAR_JOIN_EARLY_MS` | `60000` | Join this long before event start. |
| `CALENDAR_LEAVE_LATE_MS` | `300000` | Keep bot alive this long after event end. |
| `CALENDAR_DRY_RUN` | `false` | Log which meetings would launch without starting the bot. |
| `AUTO_INVITE_BOT` | `false` | Add the bot Google account as an attendee before joining. Requires Calendar write OAuth scope and event edit permission. |
| `BOT_INVITE_EMAIL` | unset | Google account email used by the bot browser profile. |
| `CALENDAR_INVITE_SEND_UPDATES` | `none` | Calendar API `sendUpdates` mode when adding the bot attendee. |
