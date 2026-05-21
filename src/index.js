import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { getFreeTcpPort, launchNativeChrome, waitForCdp } from "./chrome.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function env(name, fallback = undefined) {
  return process.env[name] ?? fallback;
}

function boolEnv(name, fallback = false) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function resolveWorkspacePath(value) {
  if (!value) return value;
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

class CaptureSocket {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.queue = [];
    this.open = false;
  }

  connect() {
    return new Promise((resolve) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;

      socket.on("open", () => {
        this.open = true;
        console.log(`[sink] connected to ${this.url}`);
        for (const item of this.queue.splice(0)) this.send(item);
        resolve();
      });

      socket.on("error", (error) => {
        console.warn(`[sink] ${error.message}; audio chunks will be logged until the receiver is available`);
        resolve();
      });

      socket.on("close", () => {
        this.open = false;
        console.warn("[sink] connection closed");
      });
    });
  }

  send(message) {
    if (!this.open || this.socket?.readyState !== WebSocket.OPEN) {
      if (message.type !== "audio_chunk") console.log(`[capture] ${message.type}`, message);
      if (this.queue.length < 100 && message.type !== "audio_chunk") this.queue.push(message);
      return;
    }

    this.socket.send(JSON.stringify(message));
  }

  close() {
    this.socket?.close();
  }
}

async function clickIfVisible(locator, timeout = 1000) {
  try {
    await locator.waitFor({ state: "visible", timeout });
    await locator.click({ timeout });
    return true;
  } catch (_) {
    return false;
  }
}

async function dismissPrompts(page) {
  const labels = [/got it/i, /dismiss/i, /continue/i, /not now/i];
  for (const label of labels) {
    await clickIfVisible(page.getByRole("button", { name: label }).first(), 600);
  }
}

async function fillGuestName(page, botName, requireSignedIn) {
  const locators = [
    page.getByLabel(/your name/i).first(),
    page.locator('input[placeholder*="name" i]').first(),
    page.locator('input[type="text"]').first()
  ];

  for (const locator of locators) {
    try {
      await locator.waitFor({ state: "visible", timeout: 5000 });
      if (requireSignedIn) {
        throw new Error(
          "Meet is showing the guest name field, so the bot profile is not signed in. Rerun npm run login with all Chrome windows closed first."
        );
      }
      await locator.fill(botName);
      console.log(`[join] filled guest name: ${botName}`);
      return true;
    } catch (_) {}
  }

  console.log("[join] no guest name field found; assuming an authenticated profile or already signed in");
  return false;
}

async function turnOffPrejoinMedia(page) {
  const controls = [
    { name: "microphone", on: /turn off microphone|mute microphone/i },
    { name: "camera", on: /turn off camera/i }
  ];

  for (const control of controls) {
    const buttons = await page.locator("button").evaluateAll((nodes) =>
      nodes.map((node, index) => ({
        index,
        label: node.getAttribute("aria-label") || node.textContent || ""
      }))
    );

    const match = buttons.find((button) => control.on.test(button.label));
    if (!match) {
      console.log(`[join] ${control.name} already off or unavailable`);
      continue;
    }

    try {
      await page.locator("button").nth(match.index).click({ timeout: 1000 });
      console.log(`[join] turned off ${control.name}`);
      await page.waitForTimeout(300);
    } catch (_) {
      console.log(`[join] could not toggle ${control.name}`);
    }
  }
}

async function clickJoin(page) {
  const joinButtons = [
    /ask to join/i,
    /join now/i,
    /join/i,
    /continue without microphone and camera/i
  ];

  for (const label of joinButtons) {
    const locator = page.getByRole("button", { name: label }).first();
    if (await clickIfVisible(locator, 5000)) {
      console.log(`[join] clicked ${label}`);
      return;
    }
  }

  throw new Error("Could not find a Google Meet join button.");
}

async function hasPeoplePanel(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    return /in this meeting|people in this call|contributors|add others|search for people/i.test(text);
  }).catch(() => false);
}

async function clickVisibleButtonByPattern(page, patterns) {
  return page.evaluate((patternSources) => {
    const patterns = patternSources.map((source) => new RegExp(source, "i"));
    const buttons = [...document.querySelectorAll("button,[role='button'],[role='tab']")];

    function isVisible(node) {
      const rect = node.getBoundingClientRect?.();
      const style = window.getComputedStyle(node);
      return Boolean(
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        Number(style.opacity || "1") > 0
      );
    }

    function labelFor(node) {
      return [
        node.getAttribute("aria-label"),
        node.getAttribute("data-tooltip"),
        node.getAttribute("title"),
        node.innerText,
        node.textContent
      ].filter(Boolean).join(" ");
    }

    const candidates = buttons
      .filter(isVisible)
      .map((node) => ({ node, label: labelFor(node).replace(/\s+/g, " ").trim() }))
      .filter((candidate) => patterns.some((pattern) => pattern.test(candidate.label)));

    const candidate = candidates[0];
    if (!candidate) {
      return {
        clicked: false,
        visibleButtons: buttons
          .filter(isVisible)
          .map((node) => labelFor(node).replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 60)
      };
    }

    candidate.node.click();
    return { clicked: true, label: candidate.label };
  }, patterns.map((pattern) => pattern.source));
}

async function openPeoplePanel(page) {
  if (await hasPeoplePanel(page)) return true;

  await page.bringToFront().catch(() => {});
  const viewport = page.viewportSize() || { width: 1440, height: 1000 };
  await page.mouse.move(Math.floor(viewport.width / 2), Math.max(1, viewport.height - 24)).catch(() => {});
  await page.waitForTimeout(300);

  const directPatterns = [
    /show everyone/,
    /people/,
    /participants/,
    /open people/,
    /participant list/,
    /people_alt/,
    /group/,
    /person/
  ];

  const directResult = await clickVisibleButtonByPattern(page, directPatterns);
  if (directResult.clicked) {
    console.log(`[join] clicked people control: ${directResult.label}`);
    await page.waitForTimeout(1200);
    if (await hasPeoplePanel(page)) {
      console.log("[join] people panel is open");
      return true;
    }
  }

  const sidePanelPatterns = [/side panel/, /open side panel/];
  const sideResult = await clickVisibleButtonByPattern(page, sidePanelPatterns);
  if (sideResult.clicked) {
    console.log(`[join] clicked side panel control: ${sideResult.label}`);
    await page.waitForTimeout(1000);
    const nestedResult = await clickVisibleButtonByPattern(page, directPatterns);
    if (nestedResult.clicked) {
      console.log(`[join] clicked people control inside side panel: ${nestedResult.label}`);
      await page.waitForTimeout(1000);
      if (await hasPeoplePanel(page)) {
        console.log("[join] people panel is open");
        return true;
      }
    }
  }

  console.log("[join] people panel button not found", {
    visibleButtons: directResult.visibleButtons || sideResult.visibleButtons || []
  });
  return false;
}

async function waitForMeetingOrLobby(page, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await page.evaluate(() => {
      const text = document.body.innerText || "";
      const hasLeaveButton = [...document.querySelectorAll("button,[role='button']")].some((node) =>
        /leave call/i.test(node.getAttribute("aria-label") || node.textContent || "")
      );
      const mediaCount = [...document.querySelectorAll("audio, video")].filter((element) => {
        const stream = element.srcObject;
        return stream instanceof MediaStream && stream.getAudioTracks().length > 0;
      }).length;

      return {
        awaitingAdmission: /ask(ed)? to join|someone in the call will let you in|waiting to be let in/i.test(text),
        denied: /you can't join|not allowed|denied|removed from the call/i.test(text),
        hasLeaveButton,
        mediaCount
      };
    });

    if (state.denied) throw new Error("Google Meet denied or removed the bot.");
    if (state.hasLeaveButton || state.mediaCount > 0) {
      console.log(`[join] meeting active; media elements visible: ${state.mediaCount}`);
      return state;
    }
    if (state.awaitingAdmission) console.log("[join] waiting for host admission...");
    await page.waitForTimeout(3000);
  }

  throw new Error(`Timed out waiting to enter the meeting after ${timeoutMs}ms.`);
}

async function createBrowserSession(config) {
  if (config.browserMode === "playwright") {
    const launchOptions = {
      headless: config.headless,
      viewport: { width: 1440, height: 1000 },
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--no-sandbox"
      ]
    };

    if (config.chromeExecutablePath) {
      launchOptions.executablePath = config.chromeExecutablePath;
    } else {
      launchOptions.channel = config.browserChannel;
    }

    const context = await chromium.launchPersistentContext(config.userDataDir, launchOptions);
    return {
      context,
      close: async () => context.close()
    };
  }

  const cdpPort = config.cdpPort || await getFreeTcpPort();
  const { child, chromePath } = launchNativeChrome({
    chromeExecutablePath: config.chromeExecutablePath,
    userDataDir: config.userDataDir,
    remoteDebuggingPort: cdpPort,
    extraArgs: [
      "--autoplay-policy=no-user-gesture-required",
      "--window-size=1440,1000",
      ...(config.headless ? ["--headless=new"] : [])
    ]
  });
  console.log(`[bot] launched ${config.headless ? "headless " : ""}native Chrome for CDP: ${chromePath}`);
  console.log(`[bot] waiting for Chrome DevTools on 127.0.0.1:${cdpPort}`);

  const cdpEndpoint = await waitForCdp(cdpPort, 20000);
  const browser = await chromium.connectOverCDP(cdpEndpoint);
  const context = browser.contexts()[0];
  if (!context) throw new Error("CDP connection did not expose a browser context.");

  return {
    context,
    close: async () => {
      await browser.close().catch(() => {});
      if (!child.killed) child.kill("SIGTERM");
    }
  };
}

async function main() {
  const meetingUrl = env("MEETING_URL");
  if (!meetingUrl) {
    throw new Error("MEETING_URL is required. Example: MEETING_URL=https://meet.google.com/abc-defg-hij npm start");
  }

  const config = {
    botName: env("BOT_NAME", "Meeting Capture Bot"),
    captureWsUrl: env("CAPTURE_WS_URL", "ws://127.0.0.1:7071"),
    selfName: env("SELF_NAME", env("BOT_NAME", "Meeting Capture Bot")),
    headless: boolEnv("HEADLESS", false),
    userDataDir: resolveWorkspacePath(env("USER_DATA_DIR", ".chrome-profile")),
    browserChannel: env("BROWSER_CHANNEL", "chrome"),
    browserMode: env("BROWSER_MODE", "cdp"),
    chromeExecutablePath: env("CHROME_EXECUTABLE_PATH"),
    cdpPort: env("CDP_PORT") ? numberEnv("CDP_PORT", 0) : 0,
    joinTimeoutMs: numberEnv("JOIN_TIMEOUT_MS", 180000),
    maxMeetingMs: numberEnv("MAX_MEETING_MS", 0),
    openPeoplePanel: boolEnv("OPEN_PEOPLE_PANEL", true),
    requireSignedIn: boolEnv("REQUIRE_SIGNED_IN", false),
    audioChunkMs: numberEnv("AUDIO_CHUNK_MS", 10000),
    targetSampleRate: numberEnv("TARGET_SAMPLE_RATE", 16000)
  };

  fs.mkdirSync(config.userDataDir, { recursive: true });

  const sink = new CaptureSocket(config.captureWsUrl);
  await sink.connect();

  const browserSession = await createBrowserSession(config);
  const { context } = browserSession;
  await context.grantPermissions(["microphone", "camera"], { origin: "https://meet.google.com" });
  await context.exposeFunction("__meetingBotEmit", (message) => sink.send(message));
  await context.addInitScript({
    content: `
      window.__MEETING_BOT_TARGET_SAMPLE_RATE = ${JSON.stringify(config.targetSampleRate)};
      window.__MEETING_BOT_AUDIO_CHUNK_MS = ${JSON.stringify(config.audioChunkMs)};
      window.__MEETING_BOT_SELF_NAME = ${JSON.stringify(config.selfName)};
    `
  });
  await context.addInitScript({ path: path.join(__dirname, "browser-capture.js") });

  const page = await context.newPage();
  page.on("console", (message) => {
    const text = message.text();
    if (!/Failed to load resource|favicon/i.test(text)) console.log(`[browser:${message.type()}] ${text}`);
  });
  page.on("pageerror", (error) => console.warn(`[browser:error] ${error.message}`));

  let closing = false;
  const close = async (reason) => {
    if (closing) return;
    closing = true;
    console.log(`[bot] closing: ${reason}`);
    sink.send({ type: "bot_stopping", reason, capturedAt: new Date().toISOString() });
    await browserSession.close().catch(() => {});
    sink.close();
  };

  process.once("SIGINT", () => close("sigint").finally(() => process.exit(0)));
  process.once("SIGTERM", () => close("sigterm").finally(() => process.exit(0)));

  console.log(`[bot] navigating to ${meetingUrl}`);
  await page.goto(meetingUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.bringToFront();
  await page.waitForTimeout(5000);
  await dismissPrompts(page);
  await fillGuestName(page, config.botName, config.requireSignedIn);
  await turnOffPrejoinMedia(page);
  await dismissPrompts(page);
  await clickJoin(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});
  await waitForMeetingOrLobby(page, config.joinTimeoutMs);
  if (config.openPeoplePanel) await openPeoplePanel(page);
  await page.evaluate(() => window.__meetingBotAudioCapture?.start?.()).catch(() => {});
  sink.send({ type: "bot_joined", meetingUrl, capturedAt: new Date().toISOString() });

  if (config.maxMeetingMs > 0) {
    setTimeout(() => {
      close(`max_meeting_ms_${config.maxMeetingMs}`).finally(() => process.exit(0));
    }, config.maxMeetingMs);
  }

  while (!closing) {
    const left = await page.evaluate(() => {
      const text = document.body.innerText || "";
      return /you left the meeting|return to home screen|rejoin/i.test(text);
    }).catch(() => false);

    if (left) await close("meeting_left");
    if (!closing && config.openPeoplePanel && !(await hasPeoplePanel(page))) {
      await openPeoplePanel(page);
    }
    await page.waitForTimeout(5000).catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[bot] ${error.stack || error.message}`);
  process.exitCode = 1;
});
