import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findChrome, launchNativeChrome } from "./chrome.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const userDataDir = path.resolve(rootDir, process.env.USER_DATA_DIR || ".chrome-profile");
const loginUrl = process.env.GOOGLE_LOGIN_URL || "https://accounts.google.com/";

fs.mkdirSync(userDataDir, { recursive: true });

const chromePath = findChrome(process.env.CHROME_EXECUTABLE_PATH);
if (!chromePath) {
  console.error("[login] Could not find Google Chrome.");
  console.error("[login] Set CHROME_EXECUTABLE_PATH=/path/to/chrome and rerun npm run login.");
  process.exit(1);
}

console.log(`[login] Launching native Chrome: ${chromePath}`);
console.log(`[login] Chrome profile: ${userDataDir}`);
console.log("[login] Sign in in the Chrome window, then close that Chrome window before running the bot.");

const { child } = launchNativeChrome({
  chromeExecutablePath: process.env.CHROME_EXECUTABLE_PATH,
  userDataDir,
  url: loginUrl
});

child.on("error", (error) => {
  console.error(`[login] Failed to launch Chrome: ${error.message}`);
  process.exitCode = 1;
});

child.on("exit", () => {
  console.log("[login] Chrome closed. The bot will reuse this profile on the next run.");
});
