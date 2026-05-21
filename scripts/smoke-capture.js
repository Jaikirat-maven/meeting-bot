import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const profileDir = "/private/tmp/vexa-bot-capture-smoke";
let context;
let chunks = 0;
let speaker = null;
let speakerMethod = null;
let lastStatus = null;
let lastParticipantSnapshot = null;

try {
  fs.rmSync(profileDir, { recursive: true, force: true });
  context = await chromium.launchPersistentContext(profileDir, {
    channel: process.env.BROWSER_CHANNEL || "chrome",
    headless: true,
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"]
  });

  await context.exposeFunction("__meetingBotEmit", (message) => {
    if (message.type === "audio_chunk") chunks += 1;
    if (message.type === "speaker_event" && message.eventType === "SPEAKER_START") {
      speaker = message.speaker;
      speakerMethod = message.method;
    }
    if (message.type === "capture_status") lastStatus = message;
    if (message.type === "participant_snapshot") lastParticipantSnapshot = message;
  });
  await context.addInitScript({
    content: "window.__MEETING_BOT_TARGET_SAMPLE_RATE = 16000; window.__MEETING_BOT_AUDIO_CHUNK_MS = 1000; window.__MEETING_BOT_ALLOW_NON_MEET = true;"
  });
  await context.addInitScript({ path: path.resolve("src/browser-capture.js") });

  const page = await context.newPage();
  page.on("pageerror", (error) => console.error(`[pageerror] ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`[console:${message.type()}] ${message.text()}`);
  });
  const html = `
    <html>
      <body>
        <audio autoplay></audio>
        <div data-participant-id="synthetic-speaker" data-audio-level="1">
          <span class="notranslate">Synthetic Speaker</span>
        </div>
        <script>
          window.addEventListener("load", async () => {
            const audioContext = new AudioContext();
            await audioContext.resume();
            const oscillator = audioContext.createOscillator();
            const destination = audioContext.createMediaStreamDestination();
            oscillator.frequency.value = 440;
            oscillator.connect(destination);
            oscillator.start();

            const audio = document.querySelector("audio");
            audio.srcObject = destination.stream;
            await audio.play().catch(() => {});
            window.__testReady = true;
          });
        </script>
      </body>
    </html>
  `;

  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
  await page.waitForFunction(() => window.__testReady === true, null, { timeout: 5000 });
  await page.waitForTimeout(6000);
  const debugState = await page.evaluate(() => ({
    keys: Object.keys(window.__meetingBotAudioCapture || {}),
    state: window.__meetingBotAudioCapture?.debugState?.()
  }));

  if (chunks < 1) throw new Error("capture script produced no audio chunks");
  if (speaker !== "Synthetic Speaker") {
    console.error(JSON.stringify({ chunks, speaker, lastStatus, lastParticipantSnapshot, debugState }, null, 2));
    throw new Error(`speaker attribution failed: ${speaker || "unknown"}`);
  }
  console.log(`capture smoke ok: ${chunks} chunks, speaker=${speaker}, method=${speakerMethod || "initial"}`);
} finally {
  await context?.close().catch(() => {});
  fs.rmSync(profileDir, { recursive: true, force: true });
}
