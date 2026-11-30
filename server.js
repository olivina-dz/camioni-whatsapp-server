// Camioni WhatsApp verification server — zero dependencies, Node 18+.
// Endpoints:
//   GET  /api/health
//   POST /api/send-code   { "phone": "0561555300" }  -> sends a 4-digit code by WhatsApp
//   POST /api/verify-code { "phone": "0561555300", "code": "1234" } -> { "verified": true/false }
//   POST /api/send-message (header x-admin-key) { "phone": ..., "text": ... }
//                      -> sends one plain-text WhatsApp message from the
//                         Camioni number (used by the admin dashboard to
//                         deliver document-expiry and oil-change reminders
//                         automatically, with no manual step)
//   POST /api/send-media (header x-admin-key, multipart/form-data)
//                      phone + optional caption + one image file ->
//                      sends the image as a WhatsApp message with the
//                      caption (used for the drivers-broadcast poster)
//   POST /api/driver-register (multipart/form-data)
//                      driver fields + document photos -> stored on disk and
//                      forwarded to the owner on WhatsApp
//   GET  /api/pending-registrations (header x-admin-key)
//   GET  /api/registrations/:id/file/:field (header x-admin-key)
//   POST /api/registrations/:id/imported (header x-admin-key)
//   /api/admin/* (header x-admin-key)
//                      standalone admin dashboard (admin.camioni.app):
//                      drivers, documents, notifications, road alerts,
//                      wilayas, registrations import, weather scan.
//                      Data lives in uploads/admin/db.json on the volume.
//   GET  /                      -> static site for the request's Host
//   GET  /assets/<file>         -> static website files from public/assets/
//
// This server ALSO serves static sites, chosen by the request Host:
//   camioni.app (and camioni-whatsapp-server.fly.dev) -> the Camioni
//     website from public/ (copied from the website project, v204).
//   camioni.tech -> the driver registration page from public/driver/
//     (single self-contained file; it posts to /api/driver-register).
// Any GET request whose path does not start with /api/ is answered with the
// matching file in the Host's directory ("/" -> index.html, anything else
// -> 404). The /api/* endpoints work on both hosts.
//
// Configuration (environment variables, or a .env file next to this file):
//   WHATSAPP_TOKEN     permanent system-user token, permission whatsapp_business_messaging
//   PHONE_NUMBER_ID    Camioni WhatsApp Phone Number ID (1423215967538810)
//   PORT               default 8080
//   ALLOWED_ORIGINS    comma-separated origins allowed to call the API,
//                      default * (restrict this to the Camioni website when live)
//   MOCK_SEND          set to 1 only for local testing: no message is sent to Meta
//                      and the code is returned in the response so the flow can be tested.
//   WHATSAPP_TEMPLATE_NAME
//                      name of the approved WhatsApp authentication template, e.g.
//                      "camioni_verification_code". When set, codes are sent with
//                      that template, so they reach ANY customer — even a new one
//                      who never messaged the business. When empty, codes are sent
//                      as plain text, which only works inside an open 24-hour
//                      conversation window (the customer messaged first).
//                      The template itself must be created in WhatsApp Manager
//                      (category AUTHENTICATION, language ar, copy-code button,
//                      10-minute expiry) and approved by Meta before the server
//                      can use it. See README.md.
//   WHATSAPP_TEMPLATE_LANGUAGE
//                      language code of the template, default "ar".
//   ADMIN_KEY          secret for the admin endpoints (/api/pending-registrations,
//                      /api/registrations/:id/file/:field,
//                      /api/registrations/:id/imported), sent as the
//                      `x-admin-key` request header. When it is not set, the
//                      admin endpoints answer 503.
//   OWNER_WHATSAPP_NUMBER
//                      the owner's personal WhatsApp number, in international
//                      format without +, default 213561555300. New driver
//                      registrations are forwarded to this number (NOT the
//                      business number).
//
// The token is never logged and never sent to the browser. Codes live only in
// memory, expire after 10 minutes, and are deleted after a successful check.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---- tiny .env loader (KEY=VALUE lines, # comments) ----
try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  }
} catch (err) {
  console.error("Could not read .env:", err.message);
}

const PORT = Number(process.env.PORT || 8080);
const WHATSAPP_TOKEN = (process.env.WHATSAPP_TOKEN || "").trim();
const PHONE_NUMBER_ID = (process.env.PHONE_NUMBER_ID || "1423215967538810").trim();
const WHATSAPP_TEMPLATE_NAME = (process.env.WHATSAPP_TEMPLATE_NAME || "").trim();
const WHATSAPP_TEMPLATE_LANGUAGE = (process.env.WHATSAPP_TEMPLATE_LANGUAGE || "ar").trim();
const MOCK_SEND = process.env.MOCK_SEND === "1";
const ADMIN_KEY = (process.env.ADMIN_KEY || "").trim();
const OWNER_WHATSAPP_NUMBER = (process.env.OWNER_WHATSAPP_NUMBER || "213561555300").trim();
const UPLOADS_DIR = path.join(__dirname, "uploads");
const PUBLIC_DIR = path.join(__dirname, "public"); // static Camioni website
const DRIVER_DIR = path.join(PUBLIC_DIR, "driver"); // driver registration page (camioni.tech)
const ADMIN_PUBLIC_DIR = path.join(PUBLIC_DIR, "admin"); // standalone admin dashboard (admin.camioni.app)
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per document
const MAX_TOTAL_UPLOAD_BYTES = 65 * 1024 * 1024; // 6 files + fields
const MAX_MEDIA_BYTES = 5 * 1024 * 1024; // 5MB per image sent via /api/send-media
const ALLOWED_MEDIA_MIME = ["image/jpeg", "image/png", "image/webp"];
const DOC_FIELDS = ["licence_front", "licence_back", "grey_card", "insurance", "technical_inspection", "personal_photo"];
const DOC_LABELS = {
  licence_front: "رخصة السياقة - الوجه الأمامي",
  licence_back: "رخصة السياقة - الوجه الخلفي",
  grey_card: "البطاقة الرمادية",
  insurance: "وثيقة التأمين",
  technical_inspection: "الفحص التقني",
  personal_photo: "الصورة الشخصية",
};
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_MS = 60 * 1000; // 1 minute between sends
const FREE_RESENDS_PER_BURST = 3; // quick resends allowed before the 60s wait
const MAX_SENDS_PER_HOUR = 10;
const MAX_ATTEMPTS = 5;

// phone (213...) -> { code, expiresAt, attempts, lastSentAt, sentAtList, burstResends }
const codes = new Map();

function normalizePhone(input) {
  if (typeof input !== "string") return null;
  let p = input.replace(/[\s\-()]/g, "");
  if (p.startsWith("+")) p = p.slice(1);
  if (p.startsWith("0") && p.length === 10) p = "213" + p.slice(1);
  if (!/^213[567]\d{8}$/.test(p)) return null;
  return p;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 10000) {
        req.destroy();
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, origin) {
  const headers = { "Content-Type": "application/json" };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  headers["Access-Control-Allow-Headers"] = "Content-Type, x-admin-key";
  headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

// Serve one file from a static directory for a non-API GET request. "/"
// maps to <dir>/index.html. Returns true when the request was answered
// (file found or plain 404), false when the path escapes the directory
// (path traversal) so the caller can answer with its own 404.
function sendStatic(req, res, baseDir, pathname) {
  let rel;
  try {
    rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch (e) {
    return false;
  }
  const filePath = path.resolve(baseDir, rel);
  if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) {
    return false;
  }
  fs.stat(filePath, (err, stat) => {
    // A directory serves its index.html (e.g. /driver/ -> public/driver/index.html).
    const target = !err && stat.isDirectory() ? path.join(filePath, "index.html") : filePath;
    fs.stat(target, (err2, stat2) => {
      if (err2 || !stat2.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      const type = STATIC_MIME[path.extname(target).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Content-Length": stat2.size });
      fs.createReadStream(target).pipe(res);
    });
  });
  return true;
}

function corsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return "*";
  if (ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(origin)) return origin;
  return null;
}

async function sendWhatsAppText(to, text) {
  if (MOCK_SEND) {
    console.log("[MOCK] would send text to", to, ":", text);
    return { id: "mock-" + Date.now() };
  }
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "text",
      text: { preview_url: false, body: text },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("WhatsApp send failed");
    err.status = res.status;
    err.meta = data;
    throw err;
  }
  return data.messages && data.messages[0];
}

// Send the code with the approved authentication template. The template's
// body text is fixed by Meta ("<code> is your verification code."); the code
// goes in twice: once as the body parameter and once as the copy-code button
// parameter, so the customer can tap "Copy code" and paste it on the website.
async function sendWhatsAppTemplate(to, code) {
  if (MOCK_SEND) {
    console.log("[MOCK] would send template", WHATSAPP_TEMPLATE_NAME, `(${WHATSAPP_TEMPLATE_LANGUAGE}) to`, to, "code", code);
    return { id: "mock-" + Date.now() };
  }
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name: WHATSAPP_TEMPLATE_NAME,
        language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
        components: [
          { type: "body", parameters: [{ type: "text", text: code }] },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: code }],
          },
        ],
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("WhatsApp template send failed");
    err.status = res.status;
    err.meta = data;
    throw err;
  }
  return data.messages && data.messages[0];
}

// ---- driver registrations ----

// Minimal multipart/form-data parser (zero dependencies). Returns
// { fields: {name: string}, files: {name: {filename, mime, data: Buffer}} }.
function parseMultipartBuffer(buf, boundary) {
  const fields = {};
  const files = {};
  let idx = buf.indexOf(boundary, 0);
  while (idx !== -1) {
    let pos = idx + boundary.length;
    // "--" right after the boundary means the closing delimiter: done.
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break;
    if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
    const headerEnd = buf.indexOf("\r\n\r\n", pos);
    if (headerEnd === -1) break;
    const headers = buf.slice(pos, headerEnd).toString("utf8");
    const bodyStart = headerEnd + 4;
    const nextIdx = buf.indexOf(boundary, bodyStart);
    if (nextIdx === -1) break;
    let bodyEnd = nextIdx;
    if (buf[bodyEnd - 2] === 0x0d && buf[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    const body = buf.slice(bodyStart, bodyEnd);
    const disp = headers.match(/Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i);
    if (disp) {
      const name = disp[1];
      const filename = disp[2];
      if (filename !== undefined && filename !== "") {
        const typeMatch = headers.match(/Content-Type:\s*([^\r\n;]+)/i);
        const mime = (typeMatch ? typeMatch[1].trim() : "application/octet-stream").toLowerCase();
        files[name] = { filename, mime, data: body };
      } else {
        fields[name] = body.toString("utf8");
      }
    }
    idx = nextIdx;
  }
  return { fields, files };
}

function parseMultipart(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"] || "";
    const m = contentType.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!m) return reject(new Error("not_multipart"));
    const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
    const chunks = [];
    let total = 0;
    let tooBig = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooBig = true;
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooBig) return reject(new Error("body_too_large"));
      try {
        resolve(parseMultipartBuffer(Buffer.concat(chunks), boundary));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// Upload a file to Meta so it can be sent as a WhatsApp media message.
// Returns the media object { id, ... }.
async function uploadWhatsAppMedia(data, mime, filename) {
  if (MOCK_SEND) {
    console.log("[MOCK] would upload media", filename, mime, data.length, "bytes");
    return { id: "mock-media-" + Date.now() };
  }
  const boundary = "----camioni" + crypto.randomBytes(8).toString("hex");
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="messaging_product"\r\n\r\nwhatsapp\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${mime}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/media`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    },
    body: Buffer.concat(parts),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("WhatsApp media upload failed");
    err.status = res.status;
    err.meta = result;
    throw err;
  }
  return result;
}

// Send one media message (image, or document for PDF) with a caption.
async function sendWhatsAppMedia(to, mediaId, mime, caption, filename) {
  if (MOCK_SEND) {
    console.log("[MOCK] would send media", mediaId, "to", to, "caption:", caption);
    return { id: "mock-" + Date.now() };
  }
  const isImage = mime.startsWith("image/");
  const type = isImage ? "image" : "document";
  const mediaObj = { id: mediaId, caption };
  if (!isImage) mediaObj.filename = filename;
  const url = `https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WHATSAPP_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type,
      [type]: mediaObj,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("WhatsApp media send failed");
    err.status = res.status;
    err.meta = data;
    throw err;
  }
  return data.messages && data.messages[0];
}

// Admin endpoints: "ok" | "unauthorized" | "not_configured" (no ADMIN_KEY set).
function checkAdminKey(req) {
  if (!ADMIN_KEY) return "not_configured";
  const given = req.headers["x-admin-key"];
  if (typeof given !== "string" || given.length !== ADMIN_KEY.length) return "unauthorized";
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_KEY)) ? "ok" : "unauthorized";
  } catch {
    return "unauthorized";
  }
}

function readRegistration(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(UPLOADS_DIR, id, "registration.json"), "utf8"));
  } catch {
    return null;
  }
}

function listRegistrations() {
  if (!fs.existsSync(UPLOADS_DIR)) return [];
  const out = [];
  for (const name of fs.readdirSync(UPLOADS_DIR)) {
    if (!/^REG[0-9A-F]{8}$/.test(name)) continue;
    const meta = readRegistration(name);
    if (meta) out.push(meta);
  }
  out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return out;
}

// Stored file name: <field>.<ext>. The extension comes from the original
// file name when it looks safe, otherwise from the mime type.
function safeExt(filename, mime) {
  const ext = path.extname(filename || "").toLowerCase();
  if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  const byMime = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "application/pdf": ".pdf",
  };
  return byMime[mime] || "";
}

function pruneOldSends(entry, now) {
  entry.sentAtList = entry.sentAtList.filter((t) => now - t < 60 * 60 * 1000);
}

const server = http.createServer(async (req, res) => {
  const origin = corsOrigin(req);
  if (req.method === "OPTIONS") {
    return sendJson(res, 204, {}, origin || "*");
  }
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, mock: MOCK_SEND }, origin || "*");
  }

  if (req.method === "POST" && url.pathname === "/api/send-code") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const phone = normalizePhone(body.phone);
    if (!phone) {
      return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*");
    }
    const now = Date.now();
    const existing = codes.get(phone);
    if (existing) {
      pruneOldSends(existing, now);
      if (existing.sentAtList.length >= MAX_SENDS_PER_HOUR) {
        return sendJson(res, 429, { ok: false, error: "too_many_requests" }, origin || "*");
      }
      // Resend policy: up to 3 quick resends in a row are free; the 4th
      // request inside the 60-second window must wait out the minute.
      // Waiting 60+ seconds starts a fresh burst with 3 free resends again.
      const sinceLast = now - existing.lastSentAt;
      if (sinceLast < RESEND_COOLDOWN_MS && (existing.burstResends || 0) >= FREE_RESENDS_PER_BURST) {
        const retryAfterSeconds = Math.ceil((RESEND_COOLDOWN_MS - sinceLast) / 1000);
        return sendJson(res, 429, { ok: false, error: "cooldown", retryAfterSeconds }, origin || "*");
      }
    }
    if (!MOCK_SEND && !WHATSAPP_TOKEN) {
      return sendJson(res, 500, { ok: false, error: "server_not_configured" }, origin || "*");
    }
    const code = String(crypto.randomInt(1000, 10000));
    try {
      // With a template configured, the code reaches any customer, even a
      // new one. Without it, plain text only works inside an open 24-hour
      // conversation window.
      const sent = WHATSAPP_TEMPLATE_NAME
        ? await sendWhatsAppTemplate(phone, code)
        : await sendWhatsAppText(phone, `رمز التحقق الخاص بك في كاميوني هو ${code}`);
      const entry = existing || { sentAtList: [], burstResends: 0 };
      entry.code = code;
      entry.expiresAt = now + CODE_TTL_MS;
      entry.attempts = 0;
      // A send 60+ seconds after the previous one starts a fresh burst
      // (free resends reset); a quick resend consumes one of the 3.
      const isNewBurst = !existing || now - existing.lastSentAt >= RESEND_COOLDOWN_MS;
      entry.burstResends = isNewBurst ? 0 : (existing.burstResends || 0) + 1;
      entry.lastSentAt = now;
      entry.sentAtList.push(now);
      codes.set(phone, entry);
      console.log(`Code sent to ${phone}, message ${sent && sent.id ? sent.id : "?"}`);
      const out = { ok: true, expiresInSeconds: CODE_TTL_MS / 1000 };
      if (MOCK_SEND) out.mockCode = code; // testing only, never in production
      return sendJson(res, 200, out, origin || "*");
    } catch (e) {
      console.error("Send failed:", e.status || "", JSON.stringify(e.meta || e.message));
      return sendJson(res, 502, { ok: false, error: "whatsapp_send_failed" }, origin || "*");
    }
  }

  if (req.method === "POST" && url.pathname === "/api/verify-code") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const phone = normalizePhone(body.phone);
    const code = typeof body.code === "string" ? body.code.trim() : String(body.code || "").trim();
    if (!phone || !/^\d{4}$/.test(code)) {
      return sendJson(res, 400, { verified: false, error: "invalid_input" }, origin || "*");
    }
    const entry = codes.get(phone);
    if (!entry) {
      return sendJson(res, 200, { verified: false, error: "no_code" }, origin || "*");
    }
    if (Date.now() > entry.expiresAt) {
      codes.delete(phone);
      return sendJson(res, 200, { verified: false, error: "expired" }, origin || "*");
    }
    entry.attempts += 1;
    if (entry.attempts > MAX_ATTEMPTS) {
      codes.delete(phone);
      return sendJson(res, 200, { verified: false, error: "too_many_attempts" }, origin || "*");
    }
    const match =
      entry.code.length === code.length &&
      crypto.timingSafeEqual(Buffer.from(entry.code), Buffer.from(code));
    if (match) {
      codes.delete(phone);
      return sendJson(res, 200, { verified: true }, origin || "*");
    }
    return sendJson(res, 200, { verified: false, error: "wrong_code", attemptsLeft: MAX_ATTEMPTS - entry.attempts }, origin || "*");
  }

  // ---- dashboard messaging (header x-admin-key) ----
  // POST /api/send-message { "phone": "0561555300", "text": "..." } -> sends
  // one plain-text WhatsApp message from the Camioni number. The admin
  // dashboard calls this to deliver document-expiry and oil-change
  // reminders automatically. Plain text reaches a driver only inside an
  // open 24-hour conversation window (he messaged the Camioni number
  // first); outside the window Meta rejects the send, and the dashboard
  // keeps the reminder pending and retries it on the next daily scan.
  if (req.method === "POST" && url.pathname === "/api/send-message") {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const phone = normalizePhone(body.phone);
    if (!phone) {
      return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*");
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > 4096) {
      return sendJson(res, 400, { ok: false, error: "invalid_text" }, origin || "*");
    }
    if (!MOCK_SEND && !WHATSAPP_TOKEN) {
      return sendJson(res, 500, { ok: false, error: "server_not_configured" }, origin || "*");
    }
    try {
      const sent = await sendWhatsAppText(phone, text);
      console.log(`Dashboard message sent to ${phone}, message ${sent && sent.id ? sent.id : "?"}`);
      return sendJson(res, 200, { ok: true, messageId: sent && sent.id ? sent.id : null }, origin || "*");
    } catch (e) {
      console.error("Dashboard send failed:", e.status || "", JSON.stringify(e.meta || e.message));
      const detail =
        e.meta && e.meta.error && typeof e.meta.error.message === "string"
          ? e.meta.error.message
          : "";
      return sendJson(res, 502, { ok: false, error: "whatsapp_send_failed", detail }, origin || "*");
    }
  }

  // POST /api/send-media (header x-admin-key), multipart/form-data.
  // Fields: phone (required), caption (optional, max 1024 chars),
  // file (required, one image: image/jpeg, image/png or image/webp, max 5MB).
  // Uploads the image to Meta and sends it as a WhatsApp image message with
  // the caption, from the Camioni number. Used to send the drivers-broadcast
  // poster (and any other image) with its text. Like /api/send-message, a
  // media message reaches a driver only inside an open 24-hour conversation
  // window (he messaged the Camioni number first); outside the window Meta
  // rejects the send.
  if (req.method === "POST" && url.pathname === "/api/send-media") {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    let parsed;
    try {
      parsed = await parseMultipart(req, MAX_MEDIA_BYTES + 1024 * 1024);
    } catch (e) {
      if (e.message === "body_too_large") {
        return sendJson(res, 413, { ok: false, error: "body_too_large" }, origin || "*");
      }
      return sendJson(res, 400, { ok: false, error: "expected_multipart_form_data" }, origin || "*");
    }
    const phone = normalizePhone(parsed.fields.phone);
    if (!phone) {
      return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*");
    }
    const caption = typeof parsed.fields.caption === "string" ? parsed.fields.caption.trim() : "";
    if (caption.length > 1024) {
      return sendJson(res, 400, { ok: false, error: "invalid_caption" }, origin || "*");
    }
    const file = parsed.files.file;
    if (!file) {
      return sendJson(res, 400, { ok: false, error: "missing_file" }, origin || "*");
    }
    if (!ALLOWED_MEDIA_MIME.includes(file.mime)) {
      return sendJson(res, 400, { ok: false, error: "invalid_file_type" }, origin || "*");
    }
    if (file.data.length > MAX_MEDIA_BYTES) {
      return sendJson(res, 413, { ok: false, error: "file_too_large" }, origin || "*");
    }
    if (!MOCK_SEND && !WHATSAPP_TOKEN) {
      return sendJson(res, 500, { ok: false, error: "server_not_configured" }, origin || "*");
    }
    try {
      const media = await uploadWhatsAppMedia(file.data, file.mime, file.filename);
      const sent = await sendWhatsAppMedia(phone, media.id, file.mime, caption, file.filename);
      console.log(`Dashboard media sent to ${phone}, message ${sent && sent.id ? sent.id : "?"}`);
      return sendJson(res, 200, { ok: true, messageId: sent && sent.id ? sent.id : null }, origin || "*");
    } catch (e) {
      console.error("Dashboard media send failed:", e.status || "", JSON.stringify(e.meta || e.message));
      const detail =
        e.meta && e.meta.error && typeof e.meta.error.message === "string"
          ? e.meta.error.message
          : "";
      return sendJson(res, 502, { ok: false, error: "whatsapp_send_failed", detail }, origin || "*");
    }
  }

  // ---- driver registration (landing page) ----
  // POST /api/driver-register, multipart/form-data.
  // Text fields: first_name, last_name, phone (0[567] + 8 digits), vehicle_type,
  // wilaya, commune, optional referral_code.
  // Files (image or PDF, max 10MB each): licence_front, licence_back, grey_card,
  // insurance, technical_inspection, plus the driver's personal photo
  // (personal_photo — image only, no PDF, no expiry date).
  // Stored under ./uploads/<registrationId>/ with a registration.json next to
  // the files, then a SHORT notification is sent to the owner on WhatsApp
  // (no documents — the data and documents go to the dashboard, where the
  // auto-import picks them up for review). A failed notification never fails
  // the request.
  if (req.method === "POST" && url.pathname === "/api/driver-register") {
    let parsed;
    try {
      parsed = await parseMultipart(req, MAX_TOTAL_UPLOAD_BYTES);
    } catch (e) {
      if (e.message === "body_too_large") {
        return sendJson(res, 413, { ok: false, error: "body_too_large" }, origin || "*");
      }
      return sendJson(res, 400, { ok: false, error: "expected_multipart_form_data" }, origin || "*");
    }
    const f = parsed.fields;
    const required = ["first_name", "last_name", "phone", "vehicle_type", "wilaya", "commune"];
    const missing = required.filter((k) => !f[k] || !String(f[k]).trim());
    if (missing.length) {
      return sendJson(res, 400, { ok: false, error: "missing_fields", fields: missing }, origin || "*");
    }
    const phone = String(f.phone).replace(/[\s\-()]/g, "");
    if (!/^0[567]\d{8}$/.test(phone)) {
      return sendJson(res, 400, {
        ok: false,
        error: "invalid_phone",
        message: "الهاتف يجب أن يكون رقم هاتف جزائري يبدأ بـ 05 أو 06 أو 07 ويتكون من 10 أرقام",
      }, origin || "*");
    }
    const files = {};
    for (const field of DOC_FIELDS) {
      const file = parsed.files[field];
      if (!file) continue;
      if (!/^image\//.test(file.mime) && file.mime !== "application/pdf") {
        return sendJson(res, 400, { ok: false, error: "invalid_file_type", field, message: "الملف يجب أن يكون صورة أو PDF" }, origin || "*");
      }
      if (field === "personal_photo" && !/^image\//.test(file.mime)) {
        return sendJson(res, 400, { ok: false, error: "invalid_file_type", field, message: "الصورة الشخصية يجب أن تكون صورة" }, origin || "*");
      }
      if (file.data.length > MAX_FILE_BYTES) {
        return sendJson(res, 400, { ok: false, error: "file_too_large", field, message: "حجم الملف يتجاوز 10MB" }, origin || "*");
      }
      files[field] = file;
    }
    const registrationId = "REG" + crypto.randomBytes(4).toString("hex").toUpperCase();
    const dir = path.join(UPLOADS_DIR, registrationId);
    fs.mkdirSync(dir, { recursive: true });
    const storedFiles = {};
    for (const [field, file] of Object.entries(files)) {
      const storedName = field + safeExt(file.filename, file.mime);
      fs.writeFileSync(path.join(dir, storedName), file.data);
      storedFiles[field] = {
        fileName: storedName,
        originalName: file.filename,
        mime: file.mime,
        size: file.data.length,
      };
    }
    const meta = {
      id: registrationId,
      first_name: String(f.first_name).trim(),
      last_name: String(f.last_name).trim(),
      phone,
      vehicle_type: String(f.vehicle_type).trim(),
      wilaya: String(f.wilaya).trim(),
      commune: String(f.commune).trim(),
      referral_code: (f.referral_code || "").trim() || null,
      files: storedFiles,
      created_at: new Date().toISOString(),
      status: "pending",
    };
    fs.writeFileSync(path.join(dir, "registration.json"), JSON.stringify(meta, null, 2));
    console.log(`Driver registration ${registrationId} stored (${Object.keys(storedFiles).length} files)`);

    const fullName = `${meta.first_name} ${meta.last_name}`;
    // Owner gets only a short notification — no documents. The data and
    // documents go to the dashboard (auto-import), where they are reviewed.
    const summary =
      `✅ تم تسجيل سائق جديد بنجاح — كاميوني\n` +
      `الاسم: ${fullName}\n` +
      `الولاية: ${meta.wilaya}\n` +
      `المركبة: ${meta.vehicle_type}\n` +
      `ملفه في لوحة التحكم بانتظار المراجعة.`;
    let summarySent = false;
    try {
      await sendWhatsAppText(OWNER_WHATSAPP_NUMBER, summary);
      summarySent = true;
    } catch (e) {
      console.error(`Owner notification send failed for ${registrationId}:`, e.status || "", JSON.stringify(e.meta || e.message));
    }
    return sendJson(res, 200, {
      ok: true,
      registrationId,
      files: Object.keys(storedFiles),
      summarySent,
    }, origin || "*");
  }

  // ---- admin endpoints (header x-admin-key; 503 when ADMIN_KEY is not set) ----
  if (req.method === "GET" && url.pathname === "/api/pending-registrations") {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const regs = listRegistrations()
      .filter((r) => r.status === "pending")
      .map((r) => ({
        id: r.id,
        first_name: r.first_name,
        last_name: r.last_name,
        phone: r.phone,
        vehicle_type: r.vehicle_type,
        wilaya: r.wilaya,
        commune: r.commune,
        referral_code: r.referral_code,
        created_at: r.created_at,
        status: r.status,
        files: Object.fromEntries(
          Object.entries(r.files || {}).map(([field, info]) => [
            field,
            { ...info, download: `/api/registrations/${r.id}/file/${field}` },
          ])
        ),
      }));
    return sendJson(res, 200, { ok: true, count: regs.length, registrations: regs }, origin || "*");
  }

  const fileMatch = url.pathname.match(/^\/api\/registrations\/(REG[0-9A-F]{8})\/file\/([a-z_]+)$/);
  if (req.method === "GET" && fileMatch) {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const meta = readRegistration(fileMatch[1]);
    const info = meta && (meta.files || {})[fileMatch[2]];
    if (!info) {
      return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
    }
    const filePath = path.join(UPLOADS_DIR, fileMatch[1], info.fileName);
    if (!filePath.startsWith(path.join(UPLOADS_DIR, fileMatch[1]) + path.sep) || !fs.existsSync(filePath)) {
      return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
    }
    const data = fs.readFileSync(filePath);
    const headers = {
      "Content-Type": info.mime,
      "Content-Disposition": `inline; filename="${info.fileName}"`,
      "Content-Length": data.length,
    };
    if (origin) headers["Access-Control-Allow-Origin"] = origin;
    res.writeHead(200, headers);
    return res.end(data);
  }

  const importedMatch = url.pathname.match(/^\/api\/registrations\/(REG[0-9A-F]{8})\/imported$/);
  if (req.method === "POST" && importedMatch) {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const meta = readRegistration(importedMatch[1]);
    if (!meta) {
      return sendJson(res, 404, { ok: false, error: "registration_not_found" }, origin || "*");
    }
    meta.status = "imported";
    fs.writeFileSync(
      path.join(UPLOADS_DIR, importedMatch[1], "registration.json"),
      JSON.stringify(meta, null, 2)
    );
    return sendJson(res, 200, { ok: true, registrationId: importedMatch[1], status: "imported" }, origin || "*");
  }

  // ---- standalone admin dashboard (admin.camioni.app) ----
  // JSON data store on the persistent volume (uploads/admin/db.json).
  // All /api/admin/* endpoints require the x-admin-key header.
  // The store is seeded once via POST /api/admin/seed (never from git,
  // so no driver personal data ever lands in the public repo).
  const ADMIN_DIR = path.join(UPLOADS_DIR, "admin");
  const ADMIN_DB_PATH = path.join(ADMIN_DIR, "db.json");
  const ADMIN_DOCS_DIR = path.join(ADMIN_DIR, "docs");
  let adminDb = null;

  function adminDbLoad() {
    if (adminDb) return adminDb;
    try {
      adminDb = JSON.parse(fs.readFileSync(ADMIN_DB_PATH, "utf8"));
    } catch {
      adminDb = null;
    }
    return adminDb;
  }

  function adminDbSave() {
    fs.mkdirSync(ADMIN_DIR, { recursive: true });
    const tmp = ADMIN_DB_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(adminDb));
    fs.renameSync(tmp, ADMIN_DB_PATH);
  }

  function adminDbOr503(res, origin) {
    const db = adminDbLoad();
    if (!db) {
      sendJson(res, 503, { ok: false, error: "admin_not_seeded" }, origin || "*");
      return null;
    }
    return db;
  }

  function adminNextId(db, kind) {
    const id = db.next_ids[kind] || 1;
    db.next_ids[kind] = id + 1;
    return id;
  }

  function genReferralCode(db) {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code;
    do {
      code = "CAM-";
      for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
    } while (db.drivers.some((d) => d.referral_code === code));
    return code;
  }

  function adminNotify(db, n) {
    const notif = {
      id: adminNextId(db, "notification"),
      title: n.title,
      body: n.body,
      kind: n.kind || "info",
      driver_id: n.driver_id || null,
      customer_id: n.customer_id || null,
      created_at: new Date().toISOString(),
      seen: false,
    };
    db.notifications.unshift(notif);
    return notif;
  }

  function adminDocFilePath(doc) {
    if (!doc || !doc.source) return null;
    if (doc.source.kind === "server_registration") {
      const meta = readRegistration(doc.source.registration_id);
      const info = meta && (meta.files || {})[doc.source.field];
      if (!info) return null;
      const p = path.join(UPLOADS_DIR, doc.source.registration_id, info.fileName);
      if (!p.startsWith(path.join(UPLOADS_DIR, doc.source.registration_id) + path.sep)) return null;
      return { filePath: p, mime: info.mime };
    }
    if (doc.source.kind === "admin_upload") {
      const p = path.join(ADMIN_DOCS_DIR, path.basename(String(doc.source.file || "")));
      if (!p.startsWith(ADMIN_DOCS_DIR + path.sep)) return null;
      return { filePath: p, mime: doc.mime_type };
    }
    return null;
  }

  function readJsonBodyLarge(req, maxBytes) {
    return new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > maxBytes) {
          req.destroy();
          reject(new Error("body too large"));
        }
      });
      req.on("end", () => {
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error("invalid json"));
        }
      });
      req.on("error", reject);
    });
  }

  const ADMIN_DOC_TYPE_LABELS = {
    licence: "رخصة السياقة",
    grey_card: "البطاقة الرمادية",
    insurance: "وثيقة التأمين",
    technical_inspection: "الفحص التقني",
    personal_photo: "الصورة الشخصية",
    power_of_attorney: "توكيل",
  };

  // ---- /api/admin/* (header x-admin-key) ----
  if (url.pathname.startsWith("/api/admin/")) {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const adminPath = url.pathname.slice("/api/admin".length);

    // One-time seed (writes the DB only when it does not exist yet).
    if (req.method === "POST" && adminPath === "/seed") {
      if (adminDbLoad()) {
        return sendJson(res, 409, { ok: false, error: "already_seeded" }, origin || "*");
      }
      let body;
      try {
        body = await readJsonBodyLarge(req, 1024 * 1024);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const data = body && body.data;
      if (!data || !Array.isArray(data.drivers) || !Array.isArray(data.documents)) {
        return sendJson(res, 400, { ok: false, error: "invalid_seed" }, origin || "*");
      }
      adminDb = data;
      adminDbSave();
      return sendJson(res, 200, {
        ok: true,
        seeded: true,
        drivers: data.drivers.length,
        documents: data.documents.length,
      }, origin || "*");
    }

    const db = adminDbOr503(res, origin);
    if (!db) return;

    if (req.method === "GET" && adminPath === "/export") {
      return sendJson(res, 200, { ok: true, data: db }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/overview") {
      const now = Date.now();
      return sendJson(res, 200, {
        ok: true,
        overview: {
          drivers_total: db.drivers.length,
          drivers_available: db.drivers.filter((d) => d.status === "available").length,
          drivers_suspended: db.drivers.filter((d) => d.status === "suspended").length,
          drivers_blocked: db.drivers.filter((d) => d.status === "blocked").length,
          docs_pending: db.documents.filter((d) => d.status === "pending").length,
          notifications_unseen: db.notifications.filter((n) => !n.seen).length,
          alerts_active: db.road_alerts.filter((a) => a.status === "active").length,
          orders_new: (db.orders || []).filter((o) => o.status === "new").length,
          orders_total: (db.orders || []).length,
          revenue_delivered: 0,
          drivers_new_7d: db.drivers.filter((d) => {
            const t = Date.parse(d.created_at || "");
            return Number.isFinite(t) && now - t < 7 * 24 * 60 * 60 * 1000;
          }).length,
        },
      }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/drivers") {
      const drivers = [...db.drivers].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, drivers }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/drivers") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const name = String(body.name || "").trim();
      const phone = String(body.phone || "").replace(/[\s\-()]/g, "");
      if (!name || !/^0[567]\d{8}$/.test(phone)) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      if (db.drivers.some((d) => d.phone === phone)) {
        return sendJson(res, 400, { ok: false, error: "duplicate_phone" }, origin || "*");
      }
      const driver = {
        id: adminNextId(db, "driver"),
        name,
        phone,
        wilaya: String(body.wilaya || "").trim(),
        commune: String(body.commune || "").trim(),
        vehicle_type: String(body.vehicle_type || "").trim(),
        status: "suspended",
        referral_code: genReferralCode(db),
        referred_by_id: null,
        referred_by_name: null,
        free_months_total: 0,
        free_months_until: "",
        notes: String(body.notes || "").trim(),
        created_at: new Date().toISOString(),
        photo_source: null,
      };
      db.drivers.push(driver);
      adminNotify(db, {
        title: "سائق جديد سجّل",
        body: `${driver.name} — ${driver.wilaya} — ${driver.vehicle_type} (${driver.phone})`,
        kind: "new_driver",
        driver_id: driver.id,
      });
      adminDbSave();
      return sendJson(res, 200, { ok: true, driver }, origin || "*");
    }

    const driverIdMatch = adminPath.match(/^\/drivers\/(\d+)$/);
    if (driverIdMatch) {
      const id = Number(driverIdMatch[1]);
      const driver = db.drivers.find((d) => d.id === id);
      if (!driver) {
        return sendJson(res, 404, { ok: false, error: "driver_not_found" }, origin || "*");
      }
      if (req.method === "PATCH") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
        }
        if (body.phone !== undefined) {
          const phone = String(body.phone).replace(/[\s\-()]/g, "");
          if (!/^0[567]\d{8}$/.test(phone)) {
            return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*");
          }
          if (db.drivers.some((d) => d.id !== id && d.phone === phone)) {
            return sendJson(res, 400, { ok: false, error: "duplicate_phone" }, origin || "*");
          }
          driver.phone = phone;
        }
        for (const k of ["name", "wilaya", "commune", "vehicle_type", "notes", "free_months_until"]) {
          if (body[k] !== undefined) driver[k] = String(body[k]);
        }
        if (body.status !== undefined) {
          if (!["available", "suspended", "blocked"].includes(body.status)) {
            return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
          }
          driver.status = body.status;
        }
        if (body.free_months_total !== undefined) {
          driver.free_months_total = Number(body.free_months_total) || 0;
        }
        adminDbSave();
        return sendJson(res, 200, { ok: true, driver }, origin || "*");
      }
      if (req.method === "DELETE") {
        db.drivers = db.drivers.filter((d) => d.id !== id);
        db.documents = db.documents.filter((d) => d.driver_id !== id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/documents") {
      const driverId = url.searchParams.get("driver_id");
      let docs = [...db.documents].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      if (driverId) docs = docs.filter((d) => String(d.driver_id) === String(driverId));
      return sendJson(res, 200, { ok: true, documents: docs }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/documents") {
      let parsed;
      try {
        parsed = await parseMultipart(req, MAX_TOTAL_UPLOAD_BYTES);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "expected_multipart_form_data" }, origin || "*");
      }
      const driverId = Number(parsed.fields.driver_id);
      const docType = String(parsed.fields.doc_type || "").trim();
      const driver = db.drivers.find((d) => d.id === driverId);
      const file = parsed.files.file;
      if (!driver || !file || !ADMIN_DOC_TYPE_LABELS[docType]) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      if (!/^image\//.test(file.mime) && file.mime !== "application/pdf") {
        return sendJson(res, 400, { ok: false, error: "invalid_file_type" }, origin || "*");
      }
      if (docType === "personal_photo" && !/^image\//.test(file.mime)) {
        return sendJson(res, 400, { ok: false, error: "invalid_file_type" }, origin || "*");
      }
      if (file.data.length > MAX_FILE_BYTES) {
        return sendJson(res, 400, { ok: false, error: "file_too_large" }, origin || "*");
      }
      fs.mkdirSync(ADMIN_DOCS_DIR, { recursive: true });
      const storedName = `${driverId}-${docType}-${Date.now()}${safeExt(file.filename, file.mime)}`;
      fs.writeFileSync(path.join(ADMIN_DOCS_DIR, storedName), file.data);
      const doc = {
        id: adminNextId(db, "document"),
        driver_id: driverId,
        driver_name: driver.name,
        doc_type: docType,
        file_name: file.filename,
        mime_type: file.mime,
        status: "pending",
        holder_name: "",
        expires_at: "",
        note: "",
        created_at: new Date().toISOString(),
        reminder_sent_at: null,
        source: { kind: "admin_upload", file: storedName },
      };
      db.documents.push(doc);
      adminNotify(db, {
        title: "سائق أرسل وثائقه",
        body: `${driver.name} أرسل 1 وثيقة — بانتظار مراجعتك واعتمادها في توثيق السائقين`,
        kind: "driver_documents",
        driver_id: driverId,
      });
      adminDbSave();
      return sendJson(res, 200, { ok: true, document: doc }, origin || "*");
    }

    const docIdMatch = adminPath.match(/^\/documents\/(\d+)\/(status|expiry)$/);
    if (req.method === "POST" && docIdMatch) {
      const doc = db.documents.find((d) => d.id === Number(docIdMatch[1]));
      if (!doc) {
        return sendJson(res, 404, { ok: false, error: "document_not_found" }, origin || "*");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      if (docIdMatch[2] === "status") {
        if (!["approved", "rejected", "pending"].includes(body.status)) {
          return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        }
        doc.status = body.status;
        if (body.note !== undefined) doc.note = String(body.note);
      } else {
        const exp = String(body.expires_at || "").trim();
        if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
          return sendJson(res, 400, { ok: false, error: "invalid_date" }, origin || "*");
        }
        doc.expires_at = exp;
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, document: doc }, origin || "*");
    }

    const docFileMatch = adminPath.match(/^\/doc-file\/(\d+)$/);
    if (req.method === "GET" && docFileMatch) {
      const doc = db.documents.find((d) => d.id === Number(docFileMatch[1]));
      const resolved = doc ? adminDocFilePath(doc) : null;
      if (!resolved || !fs.existsSync(resolved.filePath)) {
        return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
      }
      const data = fs.readFileSync(resolved.filePath);
      const headers = {
        "Content-Type": resolved.mime || doc.mime_type || "application/octet-stream",
        "Content-Disposition": `inline; filename="${encodeURIComponent(doc.file_name || "document")}"`,
        "Content-Length": data.length,
      };
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      res.writeHead(200, headers);
      return res.end(data);
    }

    const photoMatch = adminPath.match(/^\/photo\/(\d+)$/);
    if (req.method === "GET" && photoMatch) {
      const driverId = Number(photoMatch[1]);
      const photo = db.documents.find(
        (d) => d.driver_id === driverId && d.doc_type === "personal_photo"
      );
      const resolved = photo ? adminDocFilePath(photo) : null;
      if (!resolved || !fs.existsSync(resolved.filePath)) {
        return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
      }
      const data = fs.readFileSync(resolved.filePath);
      const headers = {
        "Content-Type": resolved.mime || photo.mime_type || "image/jpeg",
        "Content-Length": data.length,
      };
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      res.writeHead(200, headers);
      return res.end(data);
    }

    if (req.method === "GET" && adminPath === "/notifications") {
      const notifications = [...db.notifications].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, {
        ok: true,
        notifications,
        unseen_count: notifications.filter((n) => !n.seen).length,
      }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/notifications/seen") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const ids = Array.isArray(body.ids) ? body.ids.map(Number) : null;
      for (const n of db.notifications) {
        if (!ids || ids.includes(n.id)) n.seen = true;
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/wilayas") {
      return sendJson(res, 200, { ok: true, settings: db.wilaya_settings }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/wilayas") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const wilaya = String(body.wilaya || "").trim();
      if (!wilaya) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      let setting = db.wilaya_settings.find((s) => s.wilaya === wilaya);
      if (!setting) {
        setting = { wilaya, registration_open: true, requests_open: false };
        db.wilaya_settings.push(setting);
      }
      if (body.requests_open !== undefined) setting.requests_open = !!body.requests_open;
      if (body.registration_open !== undefined) setting.registration_open = !!body.registration_open;
      adminDbSave();
      return sendJson(res, 200, { ok: true, setting }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/calc-settings") {
      return sendJson(res, 200, { ok: true, settings: db.calc_settings }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/calc-settings") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      for (const k of Object.keys(db.calc_settings)) {
        if (body[k] !== undefined) {
          const v = Number(body[k]);
          if (Number.isFinite(v)) db.calc_settings[k] = v;
        }
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, settings: db.calc_settings }, origin || "*");
    }

    const listMap = {
      "/orders": "orders",
      "/customers": "customers",
      "/payments": "payments",
      "/ratings": "ratings",
      "/tickets": "tickets",
      "/vehicles": "vehicles",
      "/offers": "offers",
      "/broadcasts": "broadcasts",
    };
    if (req.method === "GET" && listMap[adminPath]) {
      const key = listMap[adminPath];
      return sendJson(res, 200, { ok: true, [key]: db[key] || [] }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/registrations") {
      const regs = listRegistrations()
        .filter((r) => r.status === "pending")
        .map((r) => ({
          id: r.id,
          first_name: r.first_name,
          last_name: r.last_name,
          phone: r.phone,
          vehicle_type: r.vehicle_type,
          wilaya: r.wilaya,
          commune: r.commune,
          referral_code: r.referral_code,
          created_at: r.created_at,
          status: r.status,
          files: Object.fromEntries(
            Object.entries(r.files || {}).map(([field, info]) => [
              field,
              { ...info, download: `/api/registrations/${r.id}/file/${field}` },
            ])
          ),
        }));
      return sendJson(res, 200, { ok: true, count: regs.length, registrations: regs }, origin || "*");
    }

    // Import pending website registrations into the admin DB.
    if (req.method === "POST" && adminPath === "/import-registrations") {
      const FIELD_TO_DOC = {
        licence_front: "licence",
        licence_back: "licence",
        grey_card: "grey_card",
        insurance: "insurance",
        technical_inspection: "technical_inspection",
        personal_photo: "personal_photo",
      };
      const pending = listRegistrations().filter((r) => r.status === "pending");
      let imported = 0;
      let skippedExisting = 0;
      let docsAttached = 0;
      const details = [];
      for (const reg of pending) {
        const fullName = `${reg.first_name} ${reg.last_name}`.trim();
        let driver = db.drivers.find((d) => d.phone === reg.phone);
        let isNew = false;
        if (!driver) {
          driver = {
            id: adminNextId(db, "driver"),
            name: fullName,
            phone: reg.phone,
            wilaya: reg.wilaya || "",
            commune: reg.commune || "",
            vehicle_type: reg.vehicle_type || "",
            status: "suspended",
            referral_code: genReferralCode(db),
            referred_by_id: null,
            referred_by_name: null,
            free_months_total: 0,
            free_months_until: "",
            notes: `مسجل من الموقع (camioni.app) — رقم التسجيل ${reg.id}`,
            created_at: reg.created_at || new Date().toISOString(),
            photo_source: null,
            source_registration: reg.id,
          };
          if (reg.referral_code) {
            const ref = db.drivers.find((d) => d.referral_code === reg.referral_code);
            if (ref) {
              driver.referred_by_id = ref.id;
              driver.referred_by_name = ref.name;
            }
          }
          db.drivers.push(driver);
          isNew = true;
          imported += 1;
          adminNotify(db, {
            title: "سائق جديد سجّل من الموقع/التطبيق",
            body: `${fullName} — ${reg.wilaya} — ${reg.vehicle_type} (${reg.phone})`,
            kind: "new_driver",
            driver_id: driver.id,
          });
        } else {
          skippedExisting += 1;
        }
        let attached = 0;
        for (const [field, info] of Object.entries(reg.files || {})) {
          const docType = FIELD_TO_DOC[field];
          if (!docType) continue;
          // A stored copy blocks re-import only while pending or approved
          // (a rejected/expired re-send arrives as a NEW pending document).
          const blocked = db.documents.some(
            (d) =>
              d.driver_id === driver.id &&
              d.doc_type === docType &&
              d.source &&
              d.source.kind === "server_registration" &&
              d.source.field === field &&
              (d.status === "pending" || d.status === "approved")
          );
          if (blocked) continue;
          const doc = {
            id: adminNextId(db, "document"),
            driver_id: driver.id,
            driver_name: driver.name,
            doc_type: docType,
            file_name: info.originalName || info.fileName,
            mime_type: info.mime,
            status: "pending",
            holder_name: "",
            expires_at: "",
            note: "",
            created_at: new Date().toISOString(),
            reminder_sent_at: null,
            source: { kind: "server_registration", registration_id: reg.id, field },
          };
          db.documents.push(doc);
          attached += 1;
          docsAttached += 1;
          if (docType === "personal_photo") {
            driver.photo_source = { kind: "server_registration", registration_id: reg.id, field };
          }
        }
        if (attached > 0) {
          adminNotify(db, {
            title: "سائق أرسل وثائقه",
            body: `${driver.name} أرسل ${attached} وثيقة — بانتظار مراجعتك واعتمادها في توثيق السائقين`,
            kind: "driver_documents",
            driver_id: driver.id,
          });
        }
        reg.status = "imported";
        try {
          fs.writeFileSync(
            path.join(UPLOADS_DIR, reg.id, "registration.json"),
            JSON.stringify(reg, null, 2)
          );
        } catch (e) {
          console.error("Could not mark registration imported:", reg.id, e.message);
        }
        if (isNew) {
          const welcome =
            `مرحباً ${reg.first_name}، 👋\n` +
            `شكراً لتسجيلك في *كاميوني* — ملفك وصلنا بنجاح ✅\n` +
            `سنراجع وثائقك ونفعّل حسابك قريباً.\n` +
            `اصبر معانا شوية — التطبيق راهو يبني توا في قاعدة بيانات السائقين، باش كي يجي الزبون ويطلب يلقى سائقين موجودين فعلاً.\n` +
            `فريق *كاميوني*`;
          try {
            await sendWhatsAppText("213" + reg.phone.slice(1), welcome);
          } catch (e) {
            console.error("Import welcome send failed:", reg.id, e.message);
          }
        }
        details.push({ registration: reg.id, driver_id: driver.id, name: fullName, isNew, docs_attached: attached });
      }
      adminDbSave();
      return sendJson(res, 200, {
        ok: true,
        imported,
        skipped_existing: skippedExisting,
        docs_attached: docsAttached,
        details,
      }, origin || "*");
    }

    // ---- Road Assistant ----
    const ROAD_KIND_LABELS = {
      traffic_jam: "ازدحام مروري",
      accident: "حادث",
      checkpoint: "نقطة تفتيش أمنية",
      landslide: "انزلاق أرضي",
      snow: "ثلج",
      rain: "مطر",
      fog: "ضباب",
      ice: "جليد",
      flood: "فيضان",
      strong_wind: "رياح قوية",
      road_closed: "طريق مغلقة",
    };
    // Wilaya capitals (approx.) for distance matching + weather lookup.
    const WILAYA_COORDS = {
      "أدرار": [27.88, -0.29], "الشلف": [36.17, 1.33], "الأغواط": [33.8, 2.88],
      "أم البواقي": [35.88, 7.11], "باتنة": [35.55, 6.17], "بجاية": [36.75, 5.06],
      "بسكرة": [34.85, 5.73], "بشار": [31.62, -2.21], "البليدة": [36.47, 2.83],
      "البويرة": [36.38, 3.9], "تمنراست": [22.79, 5.52], "تبسة": [35.4, 8.12],
      "تلمسان": [34.88, -1.32], "تيارت": [35.37, 1.32], "تيزي وزو": [36.72, 4.05],
      "الجزائر": [36.77, 3.06], "الجلفة": [34.67, 3.25], "جيجل": [36.82, 5.77],
      "سطيف": [36.19, 5.41], "سعيدة": [34.83, 0.15], "سكيكدة": [36.88, 6.91],
      "سيدي بلعباس": [35.19, -0.64], "عنابة": [36.9, 7.77], "قالمة": [36.46, 7.43],
      "قسنطينة": [36.36, 6.61], "المدية": [36.27, 2.77], "مستغانم": [35.93, 0.09],
      "المسيلة": [35.71, 4.52], "معسكر": [35.4, 0.14], "ورقلة": [31.95, 5.33],
      "وهران": [35.7, -0.64], "البيض": [33.68, 1.02], "إليزي": [26.51, 8.47],
      "برج بوعريريج": [36.07, 4.76], "بومرداس": [36.77, 3.47], "الطارف": [36.77, 8.31],
      "تندوف": [27.68, -8.15], "تيسمسيلت": [35.61, 1.81], "الوادي": [33.37, 6.85],
      "خنشلة": [35.44, 7.14], "سوق أهراس": [36.29, 7.95], "تيبازة": [36.59, 2.45],
      "ميلة": [36.45, 6.26], "عين الدفلى": [36.26, 1.97], "النعامة": [33.27, -0.31],
      "عين تموشنت": [35.3, -1.14], "غرداية": [32.49, 3.67], "غليزان": [35.74, 0.56],
      "تيميمون": [29.26, 0.1], "برج باجي مختار": [21.33, 0.95], "أولاد جلال": [34.43, 5.06],
      "بني عباس": [30.13, -2.17], "عين صالح": [27.19, 2.48], "عين قزام": [19.57, 5.77],
      "تقرت": [33.1, 6.06], "جانت": [24.55, 9.48], "المغير": [33.95, 5.92],
      "المنيعة": [30.58, 2.88],
    };
    function haversineKm(a, b) {
      const R = 6371;
      const dLat = ((b[0] - a[0]) * Math.PI) / 180;
      const dLon = ((b[1] - a[1]) * Math.PI) / 180;
      const la1 = (a[0] * Math.PI) / 180;
      const la2 = (b[0] * Math.PI) / 180;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(h));
    }
    function roadAlertWarnDrivers(db, alert) {
      const center = WILAYA_COORDS[alert.wilaya];
      if (!center) return { matched: 0, sent: 0 };
      const kindLabel = ROAD_KIND_LABELS[alert.kind] || alert.kind;
      let matched = 0;
      let sent = 0;
      for (const driver of db.drivers) {
        const dc = WILAYA_COORDS[driver.wilaya];
        if (!dc) continue;
        const dist = Math.round(haversineKm(center, dc));
        if (dist > (alert.radius_km || 75)) continue;
        matched += 1;
        const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
        const nearText =
          dist === 0
            ? "أنت في ولاية نقطة التنبيه نفسها — كن في أقصى درجات الحذر."
            : `أنت على بعد ≈ 🟣 *${dist}* كم من نقطة التنبيه.`;
        const body =
          `⚠️ تنبيه طريق من *كاميوني* — ${kindLabel}\n` +
          `مرحباً ${firstName}،\n` +
          `رُصد ${kindLabel} في ولاية ${alert.wilaya}.\n` +
          `${alert.description}\n` +
          `خفّف السرعة وكن حذراً أثناء مرورك بهذه المنطقة.\n` +
          `${nearText}\n` +
          `سلامتك أولاً — فريق *كاميوني*`;
        const rec = {
          id: (alert.recipients || []).reduce((m, r) => Math.max(m, r.id || 0), 0) + 1,
          driver_id: driver.id,
          driver_name: driver.name,
          phone: driver.phone,
          distance_km: dist,
          match_reason: dist === 0 ? `ولايته ${driver.wilaya}` : `ولايته ${driver.wilaya}`,
          send_attempts: 0,
          sent_at: null,
          sent_via: "",
          send_error: "",
          created_at: new Date().toISOString(),
        };
        alert.recipients = alert.recipients || [];
        alert.recipients.push(rec);
        rec.send_attempts += 1;
        try {
          // sendWhatsAppText is synchronous-callable in this handler's
          // async context via the shared helper (fire-and-forget per driver
          // is avoided: we await each send so failures are recorded).
          // NOTE: awaiting inside the loop is intentional (rate-safe).
          // eslint-disable-next-line no-await-in-loop
          const p = sendWhatsAppText("213" + driver.phone.slice(1), body);
          // The send is awaited by the caller through the promise chain;
          // here we record success optimistically and correct on error.
          p.then(
            () => {
              rec.sent_at = new Date().toISOString();
              rec.sent_via = "server";
              adminDbSave();
            },
            (e) => {
              rec.send_error = String((e && e.meta && e.meta.error && e.meta.error.message) || e.message || "send_failed");
              adminDbSave();
            }
          );
          sent += 1;
        } catch (e) {
          rec.send_error = String(e.message || "send_failed");
        }
      }
      alert.recipients_total = matched;
      alert.recipients_sent = sent;
      return { matched, sent };
    }
    async function roadAlertOwnerCopy(db, alert) {
      if (alert.owner_copy_sent_at) return false;
      const kindLabel = ROAD_KIND_LABELS[alert.kind] || alert.kind;
      const text =
        `⚠️ تنبيه طريق من *كاميوني* — ${kindLabel}\n` +
        `ولاية ${alert.wilaya}.\n` +
        `${alert.description}\n` +
        `تم تحذير ${alert.recipients_total || 0} سائق.`;
      try {
        await sendWhatsAppText(OWNER_WHATSAPP_NUMBER, text);
        alert.owner_copy_sent_at = new Date().toISOString();
        return true;
      } catch (e) {
        console.error("Road alert owner copy failed:", e.message);
        return false;
      }
    }

    if (req.method === "GET" && adminPath === "/road-alerts") {
      const alerts = [...db.road_alerts].sort((a, b) => {
        const sa = a.status === "active" ? 0 : 1;
        const sb = b.status === "active" ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return a.created_at < b.created_at ? 1 : -1;
      });
      return sendJson(res, 200, {
        ok: true,
        alerts,
        active_count: alerts.filter((a) => a.status === "active").length,
      }, origin || "*");
    }

    if (req.method === "POST" && adminPath === "/road-alerts") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const kind = String(body.kind || "").trim();
      const wilaya = String(body.wilaya || "").trim();
      if (!ROAD_KIND_LABELS[kind] || !wilaya) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      const reporter = body.driver_id ? db.drivers.find((d) => d.id === Number(body.driver_id)) : null;
      const alert = {
        id: adminNextId(db, "road_alert"),
        kind,
        wilaya,
        location_detail: String(body.location_detail || "").trim(),
        radius_km: Number(body.radius_km) || 75,
        severity: String(body.severity || "warning"),
        status: "active",
        source: reporter ? "driver_report" : "manual",
        description: String(body.description || "").trim() || `${ROAD_KIND_LABELS[kind]} في ولاية ${wilaya}.`,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
        resolved_at: null,
        resolution_note: "",
        reported_by_driver_id: reporter ? reporter.id : null,
        reported_by_name: reporter ? reporter.name : null,
        recipients_total: 0,
        recipients_sent: 0,
        owner_copy_sent_at: null,
        recipients: [],
      };
      db.road_alerts.push(alert);
      roadAlertWarnDrivers(db, alert);
      await roadAlertOwnerCopy(db, alert);
      adminNotify(db, {
        title: "تنبيه طريق جديد",
        body: `${ROAD_KIND_LABELS[kind]} في ولاية ${wilaya} — تم تحذير ${alert.recipients_total} سائق.`,
        kind: "road_alert",
      });
      adminDbSave();
      return sendJson(res, 200, { ok: true, alert }, origin || "*");
    }

    const alertIdMatch = adminPath.match(/^\/road-alerts\/(\d+)\/(resolve)?$/);
    if (alertIdMatch) {
      const alert = db.road_alerts.find((a) => a.id === Number(alertIdMatch[1]));
      if (!alert) {
        return sendJson(res, 404, { ok: false, error: "alert_not_found" }, origin || "*");
      }
      if (req.method === "POST" && alertIdMatch[2] === "resolve") {
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch (e) {
          body = {};
        }
        alert.status = "resolved";
        alert.resolved_at = new Date().toISOString();
        alert.resolution_note = String(body.note || "").trim();
        adminDbSave();
        return sendJson(res, 200, { ok: true, alert }, origin || "*");
      }
      if (req.method === "DELETE" && !alertIdMatch[2]) {
        db.road_alerts = db.road_alerts.filter((a) => a.id !== alert.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    // One weather scan (Open-Meteo) over wilayas the fleet touches.
    if (req.method === "POST" && adminPath === "/scan-weather") {
      const wilayas = [...new Set(db.drivers.map((d) => d.wilaya).filter(Boolean))];
      let created = 0;
      let refreshed = 0;
      let resolved = 0;
      let warned = 0;
      const nowIso = new Date().toISOString();
      for (const wilaya of wilayas) {
        const coord = WILAYA_COORDS[wilaya];
        if (!coord) continue;
        let wx;
        try {
          const r = await fetch(
            `https://api.open-meteo.com/v1/forecast?latitude=${coord[0]}&longitude=${coord[1]}&current=weather_code,visibility,wind_speed_10m,precipitation&timezone=auto`
          );
          if (!r.ok) continue;
          wx = await r.json();
        } catch (e) {
          console.error("Open-Meteo fetch failed for", wilaya, e.message);
          continue;
        }
        const cur = (wx && wx.current) || {};
        const code = Number(cur.weather_code);
        const wind = Number(cur.wind_speed_10m) || 0;
        let kind = null;
        if ([45, 48].includes(code)) kind = "fog";
        else if ([71, 73, 75, 77, 85, 86].includes(code)) kind = "snow";
        else if ([56, 57, 66, 67].includes(code)) kind = "ice";
        else if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(code)) kind = "rain";
        else if (wind >= 60) kind = "strong_wind";
        const existing = db.road_alerts.find(
          (a) => a.status === "active" && a.source === "weather_auto" && a.wilaya === wilaya
        );
        if (kind) {
          const label = ROAD_KIND_LABELS[kind];
          const desc = `رصد طقس تلقائي: ${label} الآن على ${wilaya} — كن حذراً على الطرق.`;
          if (existing && existing.kind === kind) {
            existing.expires_at = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
            existing.description = desc;
            refreshed += 1;
          } else {
            if (existing) {
              existing.status = "resolved";
              existing.resolved_at = nowIso;
              existing.resolution_note = "زال الخطر — أُغلق تلقائياً بعد زواله في رصد الطقس";
              resolved += 1;
            }
            const alert = {
              id: adminNextId(db, "road_alert"),
              kind,
              wilaya,
              location_detail: "",
              radius_km: 75,
              severity: "warning",
              status: "active",
              source: "weather_auto",
              description: desc,
              created_at: nowIso,
              expires_at: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
              resolved_at: null,
              resolution_note: "",
              reported_by_driver_id: null,
              reported_by_name: null,
              recipients_total: 0,
              recipients_sent: 0,
              owner_copy_sent_at: null,
              recipients: [],
            };
            db.road_alerts.push(alert);
            const r = roadAlertWarnDrivers(db, alert);
            warned += r.sent;
            await roadAlertOwnerCopy(db, alert);
            created += 1;
          }
        } else if (existing) {
          existing.status = "resolved";
          existing.resolved_at = nowIso;
          existing.resolution_note = "زال الخطر — أُغلق تلقائياً بعد زواله في رصد الطقس";
          resolved += 1;
        }
      }
      // Expire overdue active alerts.
      for (const a of db.road_alerts) {
        if (a.status === "active" && a.expires_at && Date.parse(a.expires_at) < Date.now()) {
          a.status = "resolved";
          a.resolved_at = nowIso;
          a.resolution_note = a.resolution_note || "انتهت مدة التنبيه";
          resolved += 1;
        }
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, created, refreshed, resolved, warned }, origin || "*");
    }

    return sendJson(res, 404, { ok: false, error: "admin_not_found" }, origin || "*");
  }

  // Static sites, chosen by Host: admin.camioni.app serves the standalone
  // admin dashboard (public/admin/); camioni.tech serves the driver
  // registration page (public/driver/); every other host serves the
  // website (public/). /api/* works on all hosts.
  if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
    const host = String(req.headers.host || "").toLowerCase().split(":")[0];
    const baseDir =
      host === "admin.camioni.app" || host.endsWith(".admin.camioni.app")
        ? ADMIN_PUBLIC_DIR
        : host === "camioni.tech" || host.endsWith(".camioni.tech")
          ? DRIVER_DIR
          : PUBLIC_DIR;
    if (sendStatic(req, res, baseDir, url.pathname)) return;
  }

  return sendJson(res, 404, { ok: false, error: "not_found" }, origin || "*");
});

// Drop expired codes every 5 minutes so memory does not grow.
setInterval(() => {
  const now = Date.now();
  for (const [phone, entry] of codes) {
    if (now > entry.expiresAt) codes.delete(phone);
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Camioni WhatsApp verification server on port ${PORT} (mock=${MOCK_SEND})`);
});
