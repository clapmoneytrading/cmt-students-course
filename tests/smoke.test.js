const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const rootDir = path.join(__dirname, "..");
const port = 3100 + Math.floor(Math.random() * 400);
const baseUrl = `http://127.0.0.1:${port}`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmt-smoke-"));

function startServer() {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PORT: String(port),
      DATA_DIR: tempDir,
      DB_PATH: path.join(tempDir, "database.sqlite"),
      SESSION_SECRET: process.env.SESSION_SECRET || "test-session-secret",
      NODE_ENV: "development"
    };

    const child = spawn(process.execPath, ["server.js"], {
      cwd: rootDir,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let settled = false;
    let output = "";

    const onData = (chunk) => {
      const text = chunk.toString();
      output += text;
      if (!settled && text.includes("Server running on http://localhost:")) {
        settled = true;
        resolve(child);
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Server exited early with code ${code}.\n${output}`));
      }
    });

    setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for server start.\n${output}`));
      }
    }, 15000);
  });
}

async function request(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    redirect: "manual",
    ...options
  });
  return response;
}

async function run() {
  let server;

  try {
    server = await startServer();

    const rootRes = await request("/");
    assert.strictEqual(rootRes.status, 200, "GET / should return 200");
    const rootHtml = await rootRes.text();
    assert.ok(rootHtml.includes("Clap Money Trading"), "GET / should render landing page, not static redirect");
    assert.ok(!rootHtml.includes("Opening CMT Students"), "GET / should not be shadowed by public/index.html");

    const healthRes = await request("/health");
    assert.strictEqual(healthRes.status, 200, "GET /health should return 200");
    const healthJson = await healthRes.json();
    assert.strictEqual(healthJson.ok, true, "Health check ok should be true");
    assert.strictEqual(healthJson.db, "ok", "Health check db should be ok");

    const loginRes = await request("/login");
    assert.strictEqual(loginRes.status, 200, "GET /login should return 200");

    const registerRes = await request("/register");
    assert.strictEqual(registerRes.status, 200, "GET /register should return 200");

    const dashboardRes = await request("/dashboard");
    assert.strictEqual(dashboardRes.status, 302, "GET /dashboard should redirect when unauthenticated");
    assert.strictEqual(
      dashboardRes.headers.get("location"),
      "/login",
      "GET /dashboard should redirect to /login"
    );

    const apiRes = await request("/api/video-token/1");
    assert.strictEqual(apiRes.status, 401, "Unauthenticated API request should return 401 JSON");

    console.log("Smoke test passed: landing page, health check, core routes, and auth guards are working.");
  } finally {
    if (server && !server.killed) {
      server.kill();
      await new Promise((r) => setTimeout(r, 200));
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {
      // Ignore Windows file handle release timing.
    }
  }
}

run().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
