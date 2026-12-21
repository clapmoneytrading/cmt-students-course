const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const Database = require("../db-compat");

const rootDir = path.join(__dirname, "..");
const port = 3500 + Math.floor(Math.random() * 400);
const baseUrl = `http://127.0.0.1:${port}`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmt-full-"));
const dbPath = path.join(tempDir, "database.sqlite");
const videoDir = path.join(tempDir, "uploads", "videos");
const ADMIN_EMAIL = "admin@test.local";
const ADMIN_PASS = "AdminPass123!";

function createCookieClient() {
  let cookie = "";
  return async function req(pathname, options = {}) {
    const headers = new Headers(options.headers || {});
    if (cookie) headers.set("cookie", cookie);
    const res = await fetch(`${baseUrl}${pathname}`, {
      redirect: "manual",
      ...options,
      headers
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      cookie = setCookie.split(";")[0];
    }
    return res;
  };
}

function formBody(obj) {
  return new URLSearchParams(obj).toString();
}

function startServer() {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PORT: String(port),
      DATA_DIR: tempDir,
      DB_PATH: dbPath,
      SESSION_SECRET: "test-full-secret",
      ADMIN_EMAIL,
      ADMIN_PASSWORD: ADMIN_PASS,
      COURSE_PRICE: "500",
      PAYMENT_UPI_ID: "merchant@upi",
      PAYMENT_NAME: "CMT Test",
      MAX_ACTIVE_SESSIONS: "1",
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
    child.stderr.on("data", (c) => { output += c.toString(); });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Server exited early (${code}):\n${output}`));
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Server startup timeout:\n${output}`));
      }
    }, 15000);
  });
}

async function run() {
  let server;
  let passed = 0;
  function check(label) {
    passed += 1;
    console.log(`PASS [${passed}]: ${label}`);
  }

  try {
    server = await startServer();

    const anon = createCookieClient();
    const admin = createCookieClient();
    const student = createCookieClient();

    // 1. Landing page not shadowed & /health
    const land = await anon("/");
    assert.strictEqual(land.status, 200);
    const landText = await land.text();
    assert.ok(landText.includes("Trade with Process"));
    const health = await (await anon("/health")).json();
    assert.strictEqual(health.ok, true);
    check("Landing page renders & /health returns ok");

    // 2. Register with invalid password preserves fields
    const badReg = await anon("/register", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ name: "Arjun Rao", country_code: "+91", phone: "9876543210", email: "arjun@test.local", password: "weak" })
    });
    assert.strictEqual(badReg.status, 400);
    const badRegHtml = await badReg.text();
    assert.ok(badRegHtml.includes('value="Arjun Rao"'), "Name should be preserved");
    assert.ok(badRegHtml.includes('value="arjun@test.local"'), "Email should be preserved");
    check("Invalid registration preserves student inputs");

    // 3. Register with special character outside !@#$%^&* (dot '.')
    const goodReg = await anon("/register", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ name: "Arjun Rao", country_code: "+91", phone: "9876543210", email: "arjun@test.local", password: "Pass1234." })
    });
    assert.strictEqual(goodReg.status, 302);
    assert.strictEqual(goodReg.headers.get("location"), "/login?message=register_success");
    check("Registration accepts special characters like '.'");

    // 4. Failed login countdown & lockout
    const failMessages = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await student("/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ email: "arjun@test.local", password: "WrongPassword1!" })
      });
      const t = await r.text();
      failMessages.push(t);
    }
    assert.ok(failMessages[0].includes("4 attempts remaining"), "1st failure should say 4 remaining");
    assert.ok(failMessages[1].includes("3 attempts remaining"), "2nd failure should say 3 remaining");
    assert.ok(failMessages[2].includes("2 attempts remaining"), "3rd failure should say 2 remaining");
    assert.ok(failMessages[3].includes("1 attempt remaining"), "4th failure should say 1 attempt remaining");
    assert.ok(failMessages[4].includes("locked for 30 minutes"), "5th failure should lock account");
    check("Login failure countdown & lockout accuracy");

    // 5. Admin login & unlock student
    const adminLogin = await admin("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ email: ADMIN_EMAIL, password: ADMIN_PASS })
    });
    assert.strictEqual(adminLogin.status, 302);

    const db = new Database(dbPath);
    const studentRow = db.prepare("SELECT id FROM users WHERE email = ?").get("arjun@test.local");
    assert.ok(studentRow);

    const unlockRes = await admin(`/admin/users/${studentRow.id}/unlock`, { method: "POST" });
    assert.strictEqual(unlockRes.status, 302);
    assert.ok(unlockRes.headers.get("location").includes("user_unlocked"));

    const studentLogin = await student("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ email: "arjun@test.local", password: "Pass1234." })
    });
    assert.strictEqual(studentLogin.status, 302);
    assert.strictEqual(studentLogin.headers.get("location"), "/dashboard");
    check("Admin unlock immediately restores student login");

    // 6. Create Free + Paid modules, uploaded video, and YouTube video
    await admin("/admin/modules", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ title: "Free Basics", description: "Intro", access_type: "free", price_amount: "0", level: "beginner", sort_order: "1" })
    });
    await admin("/admin/modules", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ title: "Pro Options", description: "Advanced", access_type: "paid", price_amount: "299", level: "advanced", sort_order: "2" })
    });
    const freeMod = db.prepare("SELECT id FROM modules WHERE title = ?").get("Free Basics");
    const paidMod = db.prepare("SELECT id FROM modules WHERE title = ?").get("Pro Options");

    fs.mkdirSync(videoDir, { recursive: true });
    const dummyVideoName = "test-sample.mp4";
    const dummyContent = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    fs.writeFileSync(path.join(videoDir, dummyVideoName), dummyContent);

    db.prepare(
      "INSERT INTO videos (title, description, topic, level, source_type, filename, mime_type, access_type, module_id, lesson_order) VALUES (?, ?, ?, ?, 'upload', ?, 'video/mp4', 'free', ?, 1)"
    ).run("Range Lesson", "Test video", "Price Action", "beginner", dummyVideoName, freeMod.id);
    db.prepare(
      "INSERT INTO videos (title, description, topic, level, source_type, youtube_url, filename, mime_type, access_type, module_id, lesson_order) VALUES (?, ?, ?, ?, 'youtube', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0', '', '', 'paid', ?, 1)"
    ).run("Paid Secret", "Options secret", "Options", "advanced", paidMod.id);
    db.prepare(
      "INSERT INTO videos (title, description, topic, level, source_type, youtube_url, filename, mime_type, access_type, module_id, lesson_order) VALUES (?, ?, ?, ?, 'youtube', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0', '', '', 'free', ?, 2)"
    ).run("Delete Me YT", "Temp", "Misc", "beginner", freeMod.id);

    const freeVid = db.prepare("SELECT id FROM videos WHERE title = ?").get("Range Lesson");
    const ytVid = db.prepare("SELECT id FROM videos WHERE title = ?").get("Delete Me YT");

    // 7. Concurrent requests do NOT log student out
    const parallelResults = await Promise.all([
      student("/dashboard"),
      student(`/api/video-token/${freeVid.id}`),
      student(`/api/favorites/${freeVid.id}`, { method: "POST" }),
      student("/api/pay/quote")
    ]);
    assert.strictEqual(parallelResults[0].status, 200);
    assert.strictEqual(parallelResults[1].status, 200);
    assert.strictEqual(parallelResults[2].status, 200);
    assert.strictEqual(parallelResults[3].status, 200);
    check("Concurrent authenticated requests succeed without session logout");

    // 8. Dashboard shows locked paid module preview (syllabus visible without leaking video ID)
    const dashHtml = await (await student("/dashboard")).text();
    assert.ok(dashHtml.includes("Pro Options"), "Paid module visible");
    assert.ok(dashHtml.includes("Paid Secret"), "Paid module preview title visible");
    assert.ok(dashHtml.includes("1 lesson inside"), "Preview count shown");
    check("Dashboard shows locked paid module preview syllabus");

    // 9. Video streaming supports HTTP Range / 206 Partial Content
    const tokenJson = await (await student(`/api/video-token/${freeVid.id}`)).json();
    const badStream = await student(`/video/${freeVid.id}?token=bad`);
    assert.strictEqual(badStream.status, 403);

    const rangeRes = await student(`/video/${freeVid.id}?token=${tokenJson.token}`, {
      headers: { Range: "bytes=0-9" }
    });
    assert.strictEqual(rangeRes.status, 206, "Range request should return 206");
    assert.strictEqual(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.strictEqual(rangeRes.headers.get("content-range"), `bytes 0-9/${dummyContent.length}`);
    const chunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.strictEqual(chunk.toString(), "0123456789");
    check("Video Range streaming returns 206 Partial Content & rejects bad tokens");

    // 10. Deleting YouTube video succeeds (no EISDIR crash)
    const delYt = await admin(`/admin/videos/${ytVid.id}/delete`, { method: "POST" });
    assert.strictEqual(delYt.status, 302);
    assert.strictEqual(db.prepare("SELECT id FROM videos WHERE id = ?").get(ytVid.id), undefined);
    check("Deleting YouTube video works cleanly");

    // 11. Mark complete preserves seconds & unlocks certificate live
    await student(`/api/progress/${freeVid.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ progress_seconds: "42", duration_seconds: "120", completed: "0" })
    });
    const markRes = await student(`/api/progress/${freeVid.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ mark_complete: "1", completed: "1" })
    });
    const markJson = await markRes.json();
    assert.strictEqual(markJson.ok, true);
    assert.strictEqual(markJson.certificateUnlocked, true);
    const vp = db.prepare("SELECT progress_seconds, completed FROM video_progress WHERE user_id = ? AND video_id = ?").get(studentRow.id, freeVid.id);
    assert.strictEqual(vp.progress_seconds, 42, "mark_complete should preserve progress_seconds");
    assert.strictEqual(vp.completed, 1);
    check("mark_complete preserves watched seconds & unlocks certificate live");

    // 12. Payment quote API + promo code + module approve + reject guard
    await admin("/admin/promos", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ code: "SAVE20", discount_type: "percent", discount_value: "20" })
    });
    const quoteRes = await student(`/api/pay/quote?module_id=${paidMod.id}&promo_code=SAVE20`);
    const quote = await quoteRes.json();
    assert.strictEqual(quote.basePrice, 299);
    assert.ok(Math.abs(quote.discountAmount - 59.8) < 0.01);
    assert.ok(Math.abs(quote.finalAmount - 239.2) < 0.01);
    assert.ok(quote.upiDeepLink.startsWith("upi://pay?"));
    check("Payment quote API calculates promo discount & UPI deep link");

    // Submit payment for module & approve, then attempt reject (must stay approved)
    await student("/pay", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ module_id: String(paidMod.id), promo_code: "SAVE20", amount: "239.20", transaction_ref: "UTR123456" })
    });
    const payRow = db.prepare("SELECT id FROM payment_requests WHERE user_id = ?").get(studentRow.id);
    await admin(`/admin/payments/${payRow.id}/approve`, { method: "POST", body: formBody({ admin_note: "Verified" }), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    await admin(`/admin/payments/${payRow.id}/reject`, { method: "POST", body: formBody({ admin_note: "Oops" }), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    const payAfter = db.prepare("SELECT status FROM payment_requests WHERE id = ?").get(payRow.id);
    assert.strictEqual(payAfter.status, "approved", "Approved payment must not be overwritten to rejected");
    check("Payment approval unlocks module & reject guard preserves approved status");

    // 13. Admin reports reflect per-module unlocked lessons
    const reportHtml = await (await admin("/admin/reports")).text();
    assert.ok(reportHtml.includes("1 / 2"), "Report should count 1 completed out of 2 accessible lessons (free + unlocked paid module)");
    check("Admin reports include per-module unlocked lessons");

    // 14. Student profile update & password change (with reuse rejection)
    const profUpdate = await student("/profile", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ name: "Arjun Updated", phone: "+919876543211" })
    });
    assert.strictEqual(profUpdate.status, 302);

    const reusePwd = await student("/profile/password", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ current_password: "Pass1234.", new_password: "Pass1234.", confirm_password: "Pass1234." })
    });
    assert.strictEqual(reusePwd.status, 400);

    const okPwd = await student("/profile/password", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ current_password: "Pass1234.", new_password: "NewPass9876!", confirm_password: "NewPass9876!" })
    });
    assert.strictEqual(okPwd.status, 302);
    check("Profile update & password change enforce history policy");

    // 15. Delete student with password_history & payment_requests under foreign_keys = ON
    const delUser = await admin(`/admin/users/${studentRow.id}/delete`, { method: "POST" });
    assert.strictEqual(delUser.status, 302);
    assert.strictEqual(db.prepare("SELECT id FROM users WHERE id = ?").get(studentRow.id), undefined);
    check("Deleting student with password_history & payments succeeds with FK ON");

    // 16. CSV exports filter admins & neutralize formula injection
    db.prepare("INSERT INTO users (name, email, phone, password_hash, is_admin, has_paid_access, email_verified) VALUES (?, ?, ?, ?, 0, 0, 1)")
      .run("=SUM(1,2)", "csv@test.local", "+9100000000", "x");
    const csvRes = await admin("/admin/export/students.csv");
    const csvText = await csvRes.text();
    assert.ok(!csvText.includes(ADMIN_EMAIL), "Admin account should not appear in student CSV export");
    assert.ok(csvText.includes("'=SUM(1,2)"), "CSV formula injection should be escaped");
    check("Student CSV export excludes admins & neutralizes formula injection");

    db.close();
    console.log(`\nALL ${passed} COMPREHENSIVE TESTS PASSED!`);
  } finally {
    if (server && !server.killed) {
      server.kill();
      await new Promise((r) => setTimeout(r, 200));
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {
      // Ignore Windows temp cleanup race.
    }
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err.message || err);
  process.exit(1);
});
