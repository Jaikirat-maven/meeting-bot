import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

export function candidateChromePaths(explicitPath) {
  if (explicitPath) return [explicitPath];

  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    ];
  }

  if (process.platform === "win32") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
    ];
  }

  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ];
}

export function findChrome(explicitPath) {
  return candidateChromePaths(explicitPath).find((chromePath) => fs.existsSync(chromePath));
}

export function launchNativeChrome({
  chromeExecutablePath,
  userDataDir,
  url,
  remoteDebuggingPort,
  extraArgs = []
}) {
  const chromePath = findChrome(chromeExecutablePath);
  if (!chromePath) {
    throw new Error("Could not find Google Chrome. Set CHROME_EXECUTABLE_PATH=/path/to/chrome.");
  }

  const args = [
    `--user-data-dir=${userDataDir}`,
    "--profile-directory=Default",
    "--no-first-run",
    "--new-window",
    ...extraArgs
  ];

  if (remoteDebuggingPort) {
    args.push(`--remote-debugging-port=${remoteDebuggingPort}`);
    args.push("--remote-debugging-address=127.0.0.1");
  }

  if (url) args.push(url);

  const child = spawn(chromePath, args, {
    detached: false,
    stdio: "ignore"
  });

  child.on("error", (error) => {
    console.error(`[chrome] failed to launch: ${error.message}`);
  });

  return { child, chromePath };
}

export function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : null;
      server.close(() => {
        if (port) resolve(port);
        else reject(new Error("Could not allocate a local TCP port."));
      });
    });
  });
}

export async function waitForCdp(port, timeoutMs = 15000) {
  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${endpoint}/json/version`);
      if (response.ok) {
        const details = await response.json();
        if (details.webSocketDebuggerUrl || details.Browser) return endpoint;
        lastError = new Error("CDP /json/version response did not look like Chrome DevTools");
      } else {
        lastError = new Error(`CDP returned ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Chrome did not expose CDP on ${endpoint}: ${lastError?.message || "timeout"}`);
}
