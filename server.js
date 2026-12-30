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
//   GET  /api/all-registrations (header x-admin-key) — pending + imported,
//                      so the other dashboard can sync registrations the
//                      first importer already marked imported
//   GET  /api/registrations/:id/file/:field (header x-admin-key)
//   POST /api/registrations/:id/imported (header x-admin-key)
//   /api/admin/* (header x-admin-key)
//                      standalone admin dashboard (admin.camioni.app):
//                      drivers, documents, notifications, road alerts,
//                      wilayas, registrations import, weather scan,
//                      fleet/vehicles, work logs, orders, customers,
//                      offers/broadcasts, payments, ratings, tickets,
//                      document/oil reminders, reports, WhatsApp link.
//                      Data lives in uploads/admin/db.json on the volume
//                      (backed up to db.json.bak on every save; deleting a
//                      driver archives it instead of destroying it).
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
// Optional image resizer for lightweight document thumbnails (dashboard
// previews). The server must keep working without it: previews then fall
// back to the original file.
let sharp = null;
try {
  sharp = require("sharp");
  sharp.cache(false); // 256MB machine: never cache decoded images
  sharp.concurrency(1);
} catch { sharp = null; }
let thumbRunning = 0; // thumbnail generations in flight (module-wide cap)
const thumbQueue = [];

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
const WHATSAPP_WELCOME_TEMPLATE_NAME = (process.env.WHATSAPP_WELCOME_TEMPLATE_NAME || "camioni_registration_welcome").trim();
const MOCK_SEND = process.env.MOCK_SEND === "1";
const ADMIN_KEY = (process.env.ADMIN_KEY || "").trim();
const OWNER_WHATSAPP_NUMBER = (process.env.OWNER_WHATSAPP_NUMBER || "213561555300").trim();
const UPLOADS_DIR = path.join(__dirname, "uploads");
const PUBLIC_DIR = path.join(__dirname, "public"); // static Camioni website
const DRIVER_DIR = path.join(PUBLIC_DIR, "driver"); // driver registration page (camioni.tech)
const ADMIN_PUBLIC_DIR = path.join(PUBLIC_DIR, "admin"); // standalone admin dashboard (admin.camioni.app)
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per document
const MAX_TOTAL_UPLOAD_BYTES = 75 * 1024 * 1024; // 7 files + fields
const MAX_MEDIA_BYTES = 5 * 1024 * 1024; // 5MB per image sent via /api/send-media
const ALLOWED_MEDIA_MIME = ["image/jpeg", "image/png", "image/webp"];
const DOC_FIELDS = ["licence_front", "licence_back", "grey_card", "grey_card_back", "insurance", "technical_inspection", "vehicle_photo", "personal_photo", "power_of_attorney", "transport_licence"];
const DOC_LABELS = {
  licence_front: "رخصة السياقة - الوجه الأمامي",
  licence_back: "رخصة السياقة - الوجه الخلفي",
  grey_card: "البطاقة الرمادية - الوجه الأمامي",
  grey_card_back: "البطاقة الرمادية - الوجه الخلفي",
  insurance: "وثيقة التأمين",
  technical_inspection: "الفحص التقني للسيارة (سكانير)",
  vehicle_photo: "صورة المركبة",
  personal_photo: "الصورة الشخصية",
  power_of_attorney: "توكيل المركبة",
};
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_MS = 60 * 1000; // 1 minute between sends
const FREE_RESENDS_PER_BURST = 3; // quick resends allowed before the 60s wait
const MAX_CODE_SENDS_BEFORE_PAUSE = 20; // owner order 2026-12-15: after 20 code sends to one number, pause
const CODE_PAUSE_MS = 60 * 1000; // the pause lasts one minute; the client shows a visible countdown
const MAX_ATTEMPTS = 5;

// phone (213...) -> { code, expiresAt, attempts, lastSentAt, sentAtList, burstResends }
const codes = new Map();

// ---- public customer orders (website "طلب جديد") ----
// phone (213...) -> timestamp of the last successful /api/verify-code for
// that phone. Set ONLY server-side by verify-code on a correct code; the
// public POST /api/orders accepts an order only while this is recent.
// A verification stays good for one 15-minute window (not consumed, so a
// failed POST can be retried without asking the customer for a new code).
const verifiedPhones = new Map();
const ORDER_VERIFIED_TTL_MS = 15 * 60 * 1000;
// phone (213...) -> [timestamps] of public orders, for the per-phone limit.
const publicOrderSends = new Map();
const MAX_PUBLIC_ORDERS_PER_HOUR = 5;

function normalizePhone(input) {
  if (typeof input !== "string") return null;
  let p = input.replace(/[٠-٩]/g, (c) => "٠١٢٣٤٥٦٧٨٩".indexOf(c)).replace(/[\s\-()]/g, "");
  if (p.startsWith("+")) p = p.slice(1);
  if (p.startsWith("00213")) p = p.slice(2);
  else if (p.startsWith("0") && p.length === 10) p = "213" + p.slice(1);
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
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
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
// Link-preview crawlers (WhatsApp, Facebook, X, Telegram…) get a tiny
// OG-only page instead of the 7 MB single-file app: their fetchers abort
// on huge HTML and fall back to a bare-domain preview with no image.
// Search engines are deliberately excluded so indexing keeps the real page.
// The stub's script sends any real browser to /?app=1, which serves the app.
const PREVIEW_CRAWLERS = /WhatsApp|facebookexternalhit|Facebot|Twitterbot|TelegramBot|LinkedInBot|Slackbot|Discordbot|Pinterest|redditbot|SkypeUriPreview|Viber/i;
function previewStub(reqUrl) {
  // Echo the requested URL in og:url: Meta canonicalizes previews to
  // og:url, and the bare camioni.app preview cached before this fix
  // would otherwise swallow fresh cache-busted URLs too.
  const safe = String(reqUrl || "/").replace(/["<>]/g, "");
  const canonical = "https://camioni.app" + (safe.startsWith("/") ? safe : "/");
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<title>كاميوني Camioni — نقل البضائع في الجزائر | اطلب بدون تطبيق</title>
<meta name="description" content="كاميوني Camioni — منصة جزائرية للنقل والشحن. اطلب نقل بضاعتك مباشرة من الموقع بدون تحميل التطبيق، عبر 69 ولاية وبكل أنواع المركبات حتى 60 طن." />
<meta property="og:title" content="كاميوني Camioni — نقل البضائع في الجزائر | اطلب بدون تطبيق" />
<meta property="og:description" content="كاميوني Camioni — منصة جزائرية للنقل والشحن. اطلب نقل بضاعتك مباشرة من الموقع بدون تحميل التطبيق، عبر 69 ولاية وبكل أنواع المركبات حتى 60 طن." />
<meta property="og:type" content="website" />
<meta property="og:url" content="${canonical}" />
<meta property="og:image" content="https://camioni.app/assets/og-image.jpg" />
<meta property="og:image:secure_url" content="https://camioni.app/assets/og-image.jpg" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:type" content="image/jpeg" />
<meta property="og:site_name" content="كاميوني Camioni" />
<meta property="og:locale" content="ar_DZ" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="كاميوني Camioni — نقل البضائع في الجزائر | اطلب بدون تطبيق" />
<meta name="twitter:description" content="كاميوني Camioni — منصة جزائرية للنقل والشحن. اطلب نقل بضاعتك مباشرة من الموقع بدون تحميل التطبيق، عبر 69 ولاية وبكل أنواع المركبات حتى 60 طن." />
<meta name="twitter:image" content="https://camioni.app/assets/og-image.jpg" />
<link rel="canonical" href="${canonical}" />
<script>location.replace("/?app=1");</script>
</head>
<body><a href="/?app=1">كاميوني Camioni</a></body>
</html>`;
}

function sendStatic(req, res, baseDir, pathname) {
  if (
    pathname === "/" &&
    PREVIEW_CRAWLERS.test(req.headers["user-agent"] || "") &&
    !/[?&]app=/.test(req.url || "")
  ) {
    console.log("[preview-crawler]", req.method, req.url, "|", req.headers["user-agent"]);
    const stub = previewStub(req.url);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(stub),
    });
    res.end(stub);
    return true;
  }
  if (pathname === "/" && /bot|crawl|spider|preview|fetch|whatsapp|facebook|meta/i.test(req.headers["user-agent"] || "")) {
    console.log("[root-bot-like]", req.method, req.url, "|", req.headers["user-agent"]);
  }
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

// Owner order 2026-12-15: no automatic WhatsApp message goes out on its
// own — only messages the operator (Muse, with the owner's approval)
// deliberately sends. Automatic welcomes/notices below are OFF; flip a
// flag only on the owner's explicit order. Verification codes are exempt
// (the user requests them by registering).
const AUTO_WELCOME_SENDS = false;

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

// Send the approved registration-welcome utility template. Unlike plain
// text, a template reaches a driver who registered on the website but has
// never messaged the Camioni number (no open 24-hour window, and Business
// Suite cannot start a chat with him). Body parameter {{1}} is the
// driver's first name; the URL button is static (https://camioni.app).
async function sendWhatsAppWelcomeTemplate(to, firstName) {
  if (MOCK_SEND) {
    console.log("[MOCK] would send welcome template", WHATSAPP_WELCOME_TEMPLATE_NAME, `(${WHATSAPP_TEMPLATE_LANGUAGE}) to`, to, "name", firstName);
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
        name: WHATSAPP_WELCOME_TEMPLATE_NAME,
        language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
        components: [
          { type: "body", parameters: [{ type: "text", text: firstName }] },
        ],
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error("WhatsApp welcome template send failed");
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

// ---- admin users & permissions (owner order 2026-12-15) ----
// Named admin accounts with per-section permissions, beside the master
// ADMIN_KEY (which stays the protected SUPER access). A signed-in admin
// sends x-admin-token; every /api/admin route names the permission it
// needs and the server refuses (403) when the admin lacks it.
const ADMIN_PERMISSIONS = [
  { id: "manage_drivers", label: "إدارة السائقين", category: "المستخدمون" },
  { id: "manage_customers", label: "إدارة العملاء", category: "المستخدمون" },
  { id: "manage_orders", label: "إدارة الطلبات", category: "الطلبات" },
  { id: "review_documents", label: "مراجعة الوثائق", category: "الوثائق" },
  { id: "finance_settings", label: "الإعدادات المالية", category: "المالية" },
  { id: "manage_finance", label: "إدارة المالية", category: "المالية" },
  { id: "activity_logs", label: "سجلات النشاط", category: "النظام" },
  { id: "manage_settings", label: "إدارة الإعدادات", category: "النظام" },
  { id: "view_analytics", label: "عرض التحليلات والتقارير", category: "التقارير" },
  { id: "view_audit", label: "عرض سجل التدقيق", category: "التقارير" },
  { id: "manage_fleet", label: "إدارة الأسطول", category: "الأسطول" },
  { id: "manage_vehicle_categories", label: "إدارة فئات المركبات", category: "الأسطول" },
  { id: "manage_offers", label: "إدارة العروض", category: "العروض" },
  { id: "manage_safety", label: "إدارة السلامة", category: "السلامة" },
];
const ADMIN_PERMISSION_IDS = new Set(ADMIN_PERMISSIONS.map((p) => p.id));
function hashAdminPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  const h = crypto.scryptSync(String(pw), salt, 64).toString("hex");
  return `scrypt:${salt}:${h}`;
}
function verifyAdminPassword(pw, stored) {
  try {
    const parts = String(stored || "").split(":");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;
    const calc = crypto.scryptSync(String(pw == null ? "" : pw), parts[1], 64);
    const orig = Buffer.from(parts[2], "hex");
    return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
  } catch {
    return false;
  }
}
function sanitizeAdminUser(u) {
  return {
    id: u.id, name: u.name, username: u.username, role: u.role || "مسؤول",
    protected: !!u.protected, active: u.active !== false,
    permissions: Array.isArray(u.permissions) ? u.permissions : [],
    created_at: u.created_at || "",
  };
}
// System manager (SUPER, id 0) — editable profile (owner order
// 2026-12-16): his name and password live in db.system_manager and only
// he may change them; deleting admin accounts is his authority alone.
// ADMIN_KEY stays a recovery SUPER access.
function systemManagerProfile(db) {
  const sm = (db && db.system_manager) || {};
  return { name: String(sm.name || "").trim() || "مدير النظام", password_hash: String(sm.password_hash || "") };
}
function systemManagerUser(db) {
  const sm = systemManagerProfile(db);
  return { id: 0, name: sm.name, username: "مدير النظام", role: "SUPER USER", protected: true, editable: true, has_password: !!sm.password_hash, active: true, permissions: ADMIN_PERMISSIONS.map((p) => p.id), created_at: "" };
}
function isSuperActor(actor) {
  return !!actor && (actor.kind === "key" || actor.kind === "super");
}
// The permission an /api/admin route needs; null = any signed-in admin.
function requiredPermission(adminPath, method) {
  const p = adminPath;
  if (p === "/login" || p === "/me" || p === "/permissions" || p === "/logout") return null;
  if (p.startsWith("/users")) return "manage_settings";
  if (p.startsWith("/drivers") || p.startsWith("/import-drivers") || p.startsWith("/registrations") || p.startsWith("/import-registrations") || p.startsWith("/last-import")) return "manage_drivers";
  if (p.startsWith("/documents") || p.startsWith("/doc-file") || p.startsWith("/doc-thumb") || p.startsWith("/photo") || p.startsWith("/read-expiry") || p.startsWith("/document-reminders") || p.startsWith("/scan-document-reminders")) return "review_documents";
  if (p.startsWith("/customers") || p.startsWith("/tickets")) return "manage_customers";
  if (p.startsWith("/orders")) return "manage_orders";
  if (p.startsWith("/payments") || p.startsWith("/commission-requests") || p.startsWith("/scan-commission") || p.startsWith("/referral-rewards")) return "manage_finance";
  if (p.startsWith("/commission-settings") || p.startsWith("/calc-settings")) return method === "GET" ? "manage_finance" : "finance_settings";
  if (p.startsWith("/calc-earnings")) return "view_analytics";
  if (p.startsWith("/vehicles") || p.startsWith("/oil-reminders") || p.startsWith("/scan-oil-reminders") || p.startsWith("/oil-changed-today") || p.startsWith("/oil-reply")) return "manage_fleet";
  if (p.startsWith("/vehicle-types")) return "manage_vehicle_categories";
  if (p.startsWith("/offers") || p.startsWith("/offer-image") || p.startsWith("/popup-offers") || p.startsWith("/popup-offer-image") || p.startsWith("/broadcasts")) return "manage_offers";
  if (p.startsWith("/road-alerts") || p.startsWith("/scan-road-alerts") || p.startsWith("/scan-weather")) return "manage_safety";
  if (p.startsWith("/overview") || p.startsWith("/reports") || p.startsWith("/ratings") || p.startsWith("/rating-requests") || p.startsWith("/notifications")) return "view_analytics";
  if (p.startsWith("/worklogs")) return "activity_logs";
  if (p.startsWith("/deleted")) return "view_audit";
  return "manage_settings";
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

// One number = one driver account (owner order 2026-12-15). True when
// this phone already has a COMPLETED driver registration: a website
// registration with documents, or a dashboard driver who already has
// documents or is active. A registration/driver WITHOUT documents is
// NOT blocked — he may come back and complete them with the same
// number. The owner's test number 0561555300 is always exempt.
const OWNER_EXEMPT_PHONES = new Set(["0561555300", "213561555300"]);
// Top-level admin-DB read for the registration guards below. The admin
// block's adminDbLoad() lives inside the request handler and is NOT in
// scope here — calling it from these helpers crashed send-code with a
// ReferenceError (found 2026-12-15 via /api/driver-check 502s). Read
// db.json directly instead; read-only, never cached across requests.
function loadAdminDbTop() {
  try {
    const p = path.join(UPLOADS_DIR, "admin", "db.json");
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    return null;
  }
}
function saveAdminDbTop(db) {
  const dir = path.join(UPLOADS_DIR, "admin");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "db.json");
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, target);
}
// Driver account payload builder (2026-12-22): shared by the driver's
// own WhatsApp-code entry (/api/driver-account) and the owner's admin
// entry (/api/driver-account-admin/*) so both show the exact same
// account. `local` is the 0… phone form, `intl` the 213… form;
// `driverId` (admin entry only) pins the exact driver record.
function buildDriverAccountPayload(local, intl, driverId, adminView) {
  const samePhone = (p) => p === local || p === intl;
  const db = loadAdminDbTop();
  const drv = db
    ? (driverId != null
        ? (db.drivers || []).find((d) => d.id === driverId)
        : (db.drivers || []).find((d) => samePhone(d.phone)))
    : null;
  const reg = listRegistrations().find((r) => samePhone(r.phone));
  if (!drv && !reg) {
    return { ok: true, registered: false, phone: local };
  }
  const DOC_LABELS = {
    licence: "رخصة السياقة",
    grey_card: "البطاقة الرمادية",
    insurance: "وثيقة التأمين",
    technical_inspection: "الفحص التقني (السكانار)",
    personal_photo: "الصورة الشخصية",
    vehicle_photo: "صورة المركبة",
    transport_licence: "رخصة نقل البضائع",
    power_of_attorney: "توكيل",
  };
  const MANDATORY = ["licence", "grey_card", "insurance", "technical_inspection"];
  const FIELD_TO_TYPE = {
    licence_front: "licence",
    grey_card: "grey_card",
    insurance: "insurance",
    technical_inspection: "technical_inspection",
    personal_photo: "personal_photo",
    vehicle_photo: "vehicle_photo",
    transport_licence: "transport_licence",
    power_of_attorney: "power_of_attorney",
  };
  const docsByType = {};
  if (drv && db) {
    for (const d of db.documents || []) {
      if (d.driver_id !== drv.id) continue;
      const cur = docsByType[d.doc_type];
      // Prefer an approved copy when several exist for one type.
      if (!cur || (cur.status !== "approved" && d.status === "approved")) {
        docsByType[d.doc_type] = { type: d.doc_type, status: d.status || "pending", expires_at: d.expires_at || "" };
      }
    }
  }
  if (reg && reg.files) {
    for (const field of Object.keys(reg.files)) {
      const type = FIELD_TO_TYPE[field];
      if (type && !docsByType[type]) {
        docsByType[type] = { type, status: "pending", expires_at: "" };
      }
    }
  }
  const documents = Object.keys(DOC_LABELS)
    .filter((t) => MANDATORY.includes(t) || docsByType[t])
    .map((t) => ({
      type: t,
      label: DOC_LABELS[t],
      mandatory: MANDATORY.includes(t),
      status: docsByType[t] ? docsByType[t].status : "missing",
      expires_at: docsByType[t] ? docsByType[t].expires_at : "",
    }));
  const myOrders = drv && db
    ? (db.orders || []).filter((o) => o.driver_id === drv.id)
    : [];
  const orders = [...myOrders]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .slice(0, 20)
    .map((o) => ({
      id: o.id,
      from_wilaya: o.from_wilaya || "",
      from_commune: o.from_commune || "",
      to_wilaya: o.to_wilaya || "",
      to_commune: o.to_commune || "",
      shipment_type: o.shipment_type || "",
      status: o.status || "new",
      price_dzd: o.price_dzd == null ? null : o.price_dzd,
      customer_name: o.customer_name || "",
      customer_phone: ["assigned", "in_progress", "delivered"].includes(o.status) ? (o.customer_phone || "") : "",
      created_at: o.created_at || "",
    }));
  // A document image as a small data URL (licence portrait, and his
  // own vehicle photo when he uploaded one). Same 600KB guard.
  const docDataUrl = (docType) => {
    if (!drv || !db) return null;
    const docs = (db.documents || []).filter(
      (d) => d.driver_id === drv.id && d.doc_type === docType && d.source
    );
    const doc = docs.find((d) => d.status === "approved") || docs[0];
    if (!doc) return null;
    try {
      let filePath = null;
      let mime = doc.mime_type || "image/jpeg";
      if (doc.source.kind === "admin_upload") {
        filePath = path.join(UPLOADS_DIR, "admin", "docs", path.basename(String(doc.source.file || "")));
      } else if (doc.source.kind === "server_registration") {
        const meta = readRegistration(doc.source.registration_id);
        const info = meta && (meta.files || {})[doc.source.field];
        if (info) {
          filePath = path.join(UPLOADS_DIR, doc.source.registration_id, info.fileName);
          mime = info.mime || mime;
        }
      }
      if (filePath && fs.existsSync(filePath)) {
        const data = fs.readFileSync(filePath);
        if (data.length > 0 && data.length <= 600 * 1024 && /^image\//.test(mime)) {
          return "data:" + mime + ";base64," + data.toString("base64");
        }
      }
    } catch (e) { /* fall through */ }
    return null;
  };
  const photoDataUrl = docDataUrl("personal_photo");
  // Vehicle image for the account header (owner order 2026-12-22):
  // his own vehicle photo processed (background removed), otherwise the
  // site fleet image of the vehicle type he described.
  const vehicleType = (drv && drv.vehicle_type) || (reg && reg.vehicle_type) || "";
  let vehicleImage = null;
  // Owner order 2026-12-22 (12:23): header shows the SITE fleet image
  // matching the vehicle on his GREY CARD (documents decide, not his
  // declared type — e.g. declared small but card shows big). Own
  // vehicle photos are not shown (poor quality). Declared type is
  // only the fallback when no grey-card classification exists.
  const imageType = (drv && drv.grey_card_vehicle_type) || vehicleType;
  if (imageType) {
    const base = imageType.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const ALIASES = {
      "هاربين كابينة واحدة": "هاربين مكشوفة",
      "شاحنة رفع خفيفة": "شاحنة سحب خفيفة",
      "شاحنة مبردة نصف مقطورة كبيرة": "شاحنة مبردة كبيرة سيمي",
    };
    const wanted = ALIASES[base] || base;
    const vt = db && (db.vehicle_types || []).find((t) => String(t.name_ar || "").trim() === wanted);
    if (vt && vt.photo_url) {
      vehicleImage = { src: vt.photo_url, own: false };
    } else {
      const FLEET_IMG = {
        "فورغون طويل": "fleet-van-long", "فورغون قصير": "fleet-van-short",
        "فورغون عادي": "fleet-van-standard", "شانغي صندوق": "fleet-changhe-box",
        "هاربين مكشوفة": "fleet-harbin-single", "هاربين مغطاة": "fleet-harbin-covered",
        "هاربين كابينة مزدوجة": "fleet-harbin-double", "مركبة ثلاثية العجلات": "fleet-trike",
        "شاحنة بجوانب": "fleet-sided", "شاحنة مسطحة": "fleet-flatbed",
        "شاحنة حاوية": "fleet-container", "شاحنة بمقطورة مفتوحة": "fleet-flatbed-trailer",
        "شاحنة قلاب عادية": "fleet-dump", "شاحنة قلاب شاكمان": "fleet-dump-shacman",
        "شاحنة مبردة صغيرة": "fleet-refrigerated-small", "شاحنة مبردة متوسطة": "fleet-refrigerated-medium",
        "شاحنة مبردة كبيرة سيمي": "fleet-refrigerated-large", "صهريج ماء": "fleet-water-tanker",
        "صهريج وقود": "fleet-fuel-tanker", "شاحنة شفط المجاري": "fleet-sewer",
        "شاحنة سحب خفيفة": "fleet-tow-light", "شاحنة سحب متوسطة": "fleet-tow-medium",
        "ناقلة سيارات": "fleet-car-carrier", "شاحنة مضخة خرسانة": "fleet-concrete-pump",
        "رافعة شوكية": "fleet-forklift", "ناقل معدات": "fleet-equipment",
      };
      if (FLEET_IMG[wanted]) vehicleImage = { src: "assets/" + FLEET_IMG[wanted] + ".webp", own: false };
    }
  }
  const name = drv
    ? (drv.name || "")
    : [reg.first_name, reg.last_name].filter(Boolean).join(" ");
  return {
    ok: true,
    registered: true,
    phone: local,
    driver: {
      name,
      status: drv ? (drv.status || "") : "pending",
      wilaya: (drv && drv.wilaya) || (reg && reg.wilaya) || "",
      commune: (drv && drv.commune) || (reg && reg.commune) || "",
      vehicle_type: vehicleType,
      vehicle_image: vehicleImage,
      referral_code: (drv && drv.referral_code) || (reg && reg.own_referral_code) || "",
      year_end_offer: !!((drv && drv.year_end_offer) || (reg && reg.year_end_offer)),
      created_at: (drv && drv.created_at) || (reg && reg.created_at) || "",
      photo: photoDataUrl,
    },
    documents,
    trips: {
      delivered: myOrders.filter((o) => o.status === "delivered").length,
      total: myOrders.length,
      active: myOrders.filter((o) => ["assigned", "in_progress"].includes(o.status)).length,
    },
    orders,
    // Owner-only (order 2026-12-22): how many times this driver opened
    // his own account. Included ONLY on the admin entry payload — the
    // driver's own payload never carries it, so he never sees it.
    ...(adminView
      ? {
          admin_visits: {
            count: drv ? Number(drv.account_visits || 0) : 0,
            last_at: drv ? (drv.last_account_visit_at || "") : "",
            // Latest visits first: entry date/time + seconds he stayed
            // viewing his account (heartbeat-fed, owner order 2026-12-22).
            log: drv && Array.isArray(drv.account_visit_log)
              ? [...drv.account_visit_log].reverse().slice(0, 20).map((v) => ({
                  at: v.at || "",
                  duration_sec: Number(v.duration_sec || 0),
                }))
              : [],
          },
        }
      : {}),
  };
}
// Owner admin entry to driver accounts (owner order 2026-12-22): one
// secret code — the system manager's own password — opens the full
// drivers list on the account page, no WhatsApp code. Failed attempts
// are rate-limited per IP; a correct code issues a short 30-minute
// session scoped "account" (user_id 0) that ONLY opens the two
// driver-account-admin read endpoints — it is rejected as a dashboard
// x-admin-token, unlike a dashboard SUPER session (12h, unscoped).
// Owner security order 2026-12-22: the website keeps this token in
// memory only, so the code is asked again on every page load.
const adminCodeFails = new Map(); // ip -> [timestamps of failed attempts]
function adminCodeRateLimited(ip) {
  const now = Date.now();
  const arr = (adminCodeFails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  adminCodeFails.set(ip, arr);
  return arr.length >= 10;
}
function adminCodeRecordFail(ip) {
  const arr = adminCodeFails.get(ip) || [];
  arr.push(Date.now());
  adminCodeFails.set(ip, arr);
}
function validAdminAccountSession(token) {
  if (!token || typeof token !== "string") return false;
  const db = loadAdminDbTop();
  if (!db) return false;
  const th = crypto.createHash("sha256").update(token).digest("hex");
  return (db.admin_sessions || []).some(
    (s) => s.token_hash === th && s.user_id === 0 && s.scope === "account" && new Date(s.expires_at).getTime() > Date.now()
  );
}
function phoneAlreadyRegistered(phone) {
  if (OWNER_EXEMPT_PHONES.has(phone)) return false;
  // Registrations and dashboard drivers store the LOCAL 0… form, while
  // normalizePhone returns the 213… form — compare in local form.
  const local = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
  if (OWNER_EXEMPT_PHONES.has(local)) return false;
  const reg = listRegistrations().find((r) => r.phone === local || r.phone === phone);
  if (reg && reg.files && Object.keys(reg.files).length) return true;
  const db = loadAdminDbTop();
  if (db) {
    const drv = (db.drivers || []).find((d) => d.phone === local || d.phone === phone);
    if (drv) {
      const hasDocs = (db.documents || []).some((d) => d.driver_id === drv.id);
      if (hasDocs || drv.status === "available") return true;
    }
  }
  return false;
}

// Registration state for a phone, for the «مرحباً بعودتك» completion flow
// (owner order 2026-12-15): "complete" = already registered WITH
// documents (refuse); "returning_no_docs" = registered but documents
// still missing (welcome back, prefill, go straight to upload); "new"
// otherwise. Prefill fields come from the registration, else the
// dashboard driver. The owner's test number always reads "new".
function driverStateForPhone(phone) {
  if (OWNER_EXEMPT_PHONES.has(phone)) return { state: "new" };
  const local = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
  if (OWNER_EXEMPT_PHONES.has(local)) return { state: "new" };
  const reg = listRegistrations().find((r) => r.phone === local || r.phone === phone);
  const db = loadAdminDbTop();
  const drv = db ? (db.drivers || []).find((d) => d.phone === local || d.phone === phone) : null;
  const regHasDocs = !!(reg && reg.files && Object.keys(reg.files).length);
  const drvHasDocs = !!(drv && db && (db.documents || []).some((d) => d.driver_id === drv.id));
  if (regHasDocs || drvHasDocs || (drv && drv.status === "available")) return { state: "complete" };
  if (!reg && !drv) return { state: "new" };
  let first = "", last = "", wilaya = "", commune = "", vehicle = "";
  if (reg) {
    first = reg.first_name || ""; last = reg.last_name || "";
    wilaya = reg.wilaya || ""; commune = reg.commune || ""; vehicle = reg.vehicle_type || "";
  } else if (drv) {
    const parts = String(drv.name || "").trim().split(/\s+/);
    first = parts[0] || ""; last = parts.slice(1).join(" ");
    wilaya = drv.wilaya || ""; commune = drv.commune || ""; vehicle = drv.vehicle_type || "";
  }
  return { state: "returning_no_docs", driver: { first, last, wilaya, commune, vehicle } };
}

// A driver's own referral code (CAM-XXXXXX). Same alphabet as the admin
// genReferralCode, but usable before the admin-db helpers are initialised
// (the registration handler runs before them). Uniqueness against existing
// drivers is enforced at import time, which reuses the code only if unused.
function genOwnReferralCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "CAM-";
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
  return code;
}

// Campaign registration code (owner order 2026-12-17): CAM2027 is printed
// on Camioni's year-end ad designs («رمز التسجيل: CAM2027»). It is a real
// code the site accepts at registration / stage-4 referral entry: it is
// recorded on the registration and the driver record (campaign_code) for
// attribution, but it has no referrer — it never links or credits anyone.
// The driver's free months stay governed by his registration date
// (year-end window: two months; otherwise the standard first month).
const CAMPAIGN_CODE = "CAM2027";
function normalizeCampaignCode(raw) {
  const s = String(raw == null ? "" : raw).trim().toUpperCase().replace(/[\s_]+/g, "");
  return (s === CAMPAIGN_CODE || s === "CAM-2027") ? CAMPAIGN_CODE : null;
}

// Year-end offer (owner order 2026-12-17): drivers who REGISTER between
// 2026-12-17 and 2026-12-31 (Africa/Algiers) get TWO free months (0%
// commission) starting at their first successful trip, REPLACING the
// standard first free month — the two year-end months are the only
// registration free months for this cohort: registering with a referral
// code in the window does NOT link or credit the referrer. Their own
// referral code is still issued and earns normally for drivers they
// invite later. Defined at top level: the registration handler runs
// before the admin-block date helpers.
const YEAR_END_OFFER_START = "2026-12-17";
const YEAR_END_OFFER_END = "2026-12-31";
function algiersDateStr(ts) {
  const d = ts ? new Date(ts) : new Date();
  return isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-CA", { timeZone: "Africa/Algiers" });
}
function algiersTodayStrTop() {
  return algiersDateStr(null);
}
function isYearEndOfferDate(ymd) {
  return !!ymd && ymd >= YEAR_END_OFFER_START && ymd <= YEAR_END_OFFER_END;
}

// Automatic-scans scheduler (parity #6 hourly weather, #7 daily reminders):
// set up once from inside the request handler below, which is the only
// place the in-callback scan functions are reachable. Guarded so it starts
// exactly once; the server is health-checked continuously, so the first
// request arrives at boot.
let autoScansStarted = false;

const server = http.createServer(async (req, res) => {
  const origin = corsOrigin(req);
  // ---- automatic scans scheduler state (parity #6 hourly weather, #7 daily) ----
  // Declared here, at the top of the handler, so the timers capture the
  // first admin request's bindings and keep using them. The scheduler
  // itself is started once from inside the /api/admin block below (see
  // there): the scan functions are declared inside that block, so they
  // are only visible inside it. Algeria is UTC+1 with no DST.
  const AUTO_SCAN_WEATHER_MS = 60 * 60 * 1000;
  const AUTO_SCAN_DOCS_MINUTES = 8 * 60 + 51; // 08:51 Africa/Algiers
  const AUTO_SCAN_OIL_MINUTES = 8 * 60 + 55; // 08:55 Africa/Algiers
  const AUTO_SCAN_COMMISSION_MINUTES = 9 * 60; // 09:00 Africa/Algiers
  let autoScanWeatherRunning = false;
  let autoScanDocsRunning = false;
  let autoScanOilRunning = false;
  let autoScanCommissionRunning = false;
  if (req.method === "OPTIONS") {
    return sendJson(res, 204, {}, origin || "*");
  }
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, mock: MOCK_SEND }, origin || "*");
  }

  // Read-only phone lookup for the registration form: tells the page
  // whether this number is new, a returning driver who still owes his
  // documents (prefill + welcome back), or already fully registered.
  // Sends nothing.
  if (req.method === "POST" && url.pathname === "/api/driver-check") {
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
    const out = driverStateForPhone(phone);
    return sendJson(res, 200, { ok: true, state: out.state, driver: out.driver || null }, origin || "*");
  }

  // Stage-4 referral linking (owner order 2026-12-15): the inviter-code
  // field no longer sits in stage 1 of registration. After his documents
  // are sent, the new driver sees his OWN referral code on the success
  // screen and may enter his inviter's code there; this endpoint links
  // his registration (and his driver record, if already imported) to the
  // code's owner. Same caps as import-time linking: a code that already
  // earned its five referral months stops linking new registrations.
  if (req.method === "POST" && url.pathname === "/api/referral-link") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const code = String((body && body.code) || "").trim().toUpperCase();
    const phone = normalizePhone(body && body.phone);
    if (!phone) {
      return sendJson(res, 400, { ok: false, error: "invalid_phone", message: "رقم الهاتف غير صحيح." }, origin || "*");
    }
    if (normalizeCampaignCode(code)) {
      const local0 = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
      const same0 = (p) => p === local0 || p === phone;
      const db0 = loadAdminDbTop();
      const reg0 = listRegistrations().find((r) => same0(r.phone));
      const drv0 = db0 ? (db0.drivers || []).find((d) => same0(d.phone)) : null;
      if (!reg0 && !drv0) {
        return sendJson(res, 404, { ok: false, error: "not_registered", message: "لم نجد تسجيلاً بهذا الرقم." }, origin || "*");
      }
      if (reg0 && !reg0.campaign_code) {
        reg0.campaign_code = CAMPAIGN_CODE;
        fs.writeFileSync(path.join(UPLOADS_DIR, reg0.id, "registration.json"), JSON.stringify(reg0, null, 2));
      }
      if (drv0 && !drv0.campaign_code) {
        drv0.campaign_code = CAMPAIGN_CODE;
        saveAdminDbTop(db0);
      }
      const yearEnd0 = (reg0 && (reg0.year_end_offer || isYearEndOfferDate(algiersDateStr(reg0.created_at)))) || (drv0 && drv0.year_end_offer);
      return sendJson(res, 200, { ok: true, linked: false, campaign_code: CAMPAIGN_CODE, year_end_offer: !!yearEnd0, message: yearEnd0 ? "🎁 تم تسجيل كود العرض CAM2027 — عرض نهاية السنة: شهراك المجانيان (0% عمولة) يبدآن من أول رحلة ناجحة." : "🎟️ تم تسجيل كود العرض CAM2027 — شهرك الأول مجاني بـ0% عمولة يبدأ من أول رحلة ناجحة." }, origin || "*");
    }
    if (!/^CAM-[A-Z0-9]{6}$/.test(code)) {
      return sendJson(res, 400, { ok: false, error: "invalid_code", message: "صيغة الرمز غير صحيحة — مثال: CAM-K43TY3." }, origin || "*");
    }
    const local = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
    const samePhone = (p) => p === local || p === phone;
    const db = loadAdminDbTop();
    const ref = db ? (db.drivers || []).find((d) => d.referral_code === code) : null;
    if (!ref) {
      return sendJson(res, 404, { ok: false, error: "code_not_found", message: "هذا الرمز غير موجود — تأكد منه وحاول مرة أخرى." }, origin || "*");
    }
    if (samePhone(ref.phone)) {
      return sendJson(res, 400, { ok: false, error: "own_code", message: "هذا رمزك أنت — أدخل رمز السائق الذي دعاك." }, origin || "*");
    }
    const credited = (db.referral_rewards || []).filter((r) => r.referrer_id === ref.id && r.months === 1).length;
    if (ref.referral_exhausted || credited >= 5) {
      return sendJson(res, 409, { ok: false, error: "code_exhausted", message: "هذا الرمز أكمل حدّه الأقصى ولم يعد يقبل ربطاً جديداً." }, origin || "*");
    }
    const reg = listRegistrations().find((r) => samePhone(r.phone));
    const drv = (db.drivers || []).find((d) => samePhone(d.phone));
    if (!reg && !drv) {
      return sendJson(res, 404, { ok: false, error: "not_registered", message: "لم نجد تسجيلاً بهذا الرقم." }, origin || "*");
    }
    // Year-end cohort: a referral code entered at registration is not
    // counted (owner order 2026-12-17) — accept the entry, link nothing.
    if ((reg && (reg.year_end_offer || isYearEndOfferDate(algiersDateStr(reg.created_at)))) || (drv && drv.year_end_offer)) {
      return sendJson(res, 200, { ok: true, linked: false, year_end_offer: true, message: "🎁 عرض نهاية السنة: تسجيلك يمنحك شهرين مجانيين (0% عمولة) يبدآن من أول رحلة ناجحة — رمز الإحالة لا يُحتسب مع هذا العرض." }, origin || "*");
    }
    if ((reg && reg.referral_code && !normalizeCampaignCode(reg.referral_code)) || (drv && drv.referred_by_id)) {
      return sendJson(res, 409, { ok: false, error: "already_linked", message: "تسجيلك مربوط أصلاً بسائق دعاك." }, origin || "*");
    }
    if (reg) {
      reg.referral_code = code;
      fs.writeFileSync(path.join(UPLOADS_DIR, reg.id, "registration.json"), JSON.stringify(reg, null, 2));
    }
    if (drv) {
      drv.referred_by_id = ref.id;
      drv.referred_by_name = ref.name;
      saveAdminDbTop(db);
    }
    return sendJson(res, 200, { ok: true, linked: true }, origin || "*");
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
    // One number = one driver account (owner order 2026-12-15): a driver
    // registration with an already-registered number is refused HERE, at
    // phone entry, before any code is sent — the driver is told plainly
    // that the number already registered. A registration WITHOUT
    // documents (short form) may still come back and complete them, and
    // the owner's own test number 0561555300 is always exempt. Order
    // codes (purpose absent or "order") are never blocked by this.
    if (body.purpose === "driver_registration" && phoneAlreadyRegistered(phone)) {
      return sendJson(res, 409, {
        ok: false,
        error: "phone_already_registered",
        message: "هذا الرقم سبق أن سجل في كاميوني. إذا كنت صاحب الحساب وحبيت تكمل وثائقك أو عندك مشكلة، تواصل معنا في واتساب.",
      }, origin || "*");
    }
    const now = Date.now();
    const existing = codes.get(phone);
    if (existing) {
      pruneOldSends(existing, now);
      // Owner rule (2026-12-15): once a number has been sent 20 codes,
      // sending pauses for one minute. The 429 carries retryAfterSeconds
      // so the client can show a visible ticking countdown under the send
      // button; when the pause ends the counter resets and he can try again.
      if (existing.blockUntil && now < existing.blockUntil) {
        return sendJson(res, 429, { ok: false, error: "too_many_code_requests", retryAfterSeconds: Math.ceil((existing.blockUntil - now) / 1000) }, origin || "*");
      }
      if (existing.blockUntil && now >= existing.blockUntil) {
        existing.blockUntil = 0;
        existing.sendCount = 0;
        existing.sentAtList = [];
        existing.burstResends = 0;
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
      const entry = existing || { sentAtList: [], burstResends: 0, sendCount: 0, blockUntil: 0 };
      entry.code = code;
      entry.expiresAt = now + CODE_TTL_MS;
      entry.attempts = 0;
      // Count this send toward the owner's 20-send pause rule: the 20th
      // send still goes out; the NEXT request meets the one-minute pause.
      entry.sendCount = (entry.sendCount || 0) + 1;
      if (entry.sendCount >= MAX_CODE_SENDS_BEFORE_PAUSE) entry.blockUntil = now + CODE_PAUSE_MS;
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
      // Record the verification server-side: the public order endpoint
      // trusts ONLY this record, never anything the browser claims.
      verifiedPhones.set(phone, Date.now());
      return sendJson(res, 200, { verified: true }, origin || "*");
    }
    return sendJson(res, 200, { verified: false, error: "wrong_code", attemptsLeft: MAX_ATTEMPTS - entry.attempts }, origin || "*");
  }


  // Driver account page (owner order 2026-12-22): «الدخول لحسابي» in the
  // site menu. The driver enters his phone, receives a WhatsApp code
  // (/api/send-code + /api/verify-code above), and only then may this
  // endpoint return HIS OWN account: profile, vehicle, document states,
  // trips and the orders assigned to him. The gate is the server-side
  // verifiedPhones record set by a correct code — never a browser claim.
  // An unregistered number gets registered:false and the page shows the
  // empty dashboard asking him to register and upload his documents.
  if (req.method === "POST" && url.pathname === "/api/driver-account") {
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
    const verifiedAt = verifiedPhones.get(phone) || 0;
    if (!verifiedAt || Date.now() - verifiedAt > ORDER_VERIFIED_TTL_MS) {
      return sendJson(res, 401, { ok: false, error: "not_verified", message: "أدخل رمز واتساب أولاً لفتح حسابك." }, origin || "*");
    }
    const local = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
    // Owner-only visit counting (order 2026-12-22): every successful
    // opening of his own account is recorded with date/time; the page
    // then heartbeats how long he stays. The driver never sees this —
    // his payload carries only an opaque visit_id for the heartbeat.
    let visitId = "";
    try {
      const db = loadAdminDbTop();
      const drv = db ? (db.drivers || []).find((d) => d.phone === local || d.phone === phone) : null;
      if (drv) {
        visitId = crypto.randomBytes(12).toString("hex");
        const nowIso = new Date().toISOString();
        drv.account_visits = Number(drv.account_visits || 0) + 1;
        drv.last_account_visit_at = nowIso;
        if (!Array.isArray(drv.account_visit_log)) drv.account_visit_log = [];
        drv.account_visit_log.push({ id: visitId, at: nowIso, duration_sec: 0 });
        if (drv.account_visit_log.length > 200) {
          drv.account_visit_log = drv.account_visit_log.slice(-200);
        }
        saveAdminDbTop(db);
      }
    } catch (e) { /* counting must never block his account */ }
    const payload = buildDriverAccountPayload(local, phone, null, false);
    if (visitId) payload.visit_id = visitId;
    return sendJson(res, 200, payload, origin || "*");
  }

  // Visit heartbeat: the account page reports elapsed viewing seconds
  // every 15s and once on leave. Same verified-phone gate; only the
  // matching visit record's duration grows (max wins, capped at 2h).
  if (req.method === "POST" && url.pathname === "/api/driver-account-visit") {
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
    const verifiedAt = verifiedPhones.get(phone) || 0;
    if (!verifiedAt || Date.now() - verifiedAt > ORDER_VERIFIED_TTL_MS) {
      return sendJson(res, 401, { ok: false, error: "not_verified" }, origin || "*");
    }
    const local = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
    const seconds = Math.min(7200, Math.max(0, Math.floor(Number(body.seconds) || 0)));
    try {
      const db = loadAdminDbTop();
      const drv = db ? (db.drivers || []).find((d) => d.phone === local || d.phone === phone) : null;
      const visit = drv && Array.isArray(drv.account_visit_log)
        ? drv.account_visit_log.find((v) => v.id === String(body.visit_id || ""))
        : null;
      if (visit && seconds > Number(visit.duration_sec || 0)) {
        visit.duration_sec = seconds;
        saveAdminDbTop(db);
      }
    } catch (e) { /* heartbeat is best-effort */ }
    return sendJson(res, 200, { ok: true }, origin || "*");
  }

  // Owner admin entry (2026-12-22): «دخول المشرف» on the account page.
  // One secret code only — the system manager password — then the full
  // drivers list with search, and any driver's account exactly as the
  // driver sees it. No WhatsApp code, no second login. Normal driver
  // entry above is unchanged.
  if (req.method === "POST" && url.pathname === "/api/driver-account-admin") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()
      || (req.socket && req.socket.remoteAddress) || "unknown";
    if (adminCodeRateLimited(ip)) {
      return sendJson(res, 429, { ok: false, error: "too_many_attempts", message: "محاولات كثيرة. عاود بعد ربع ساعة." }, origin || "*");
    }
    const db = loadAdminDbTop();
    if (!db) {
      return sendJson(res, 503, { ok: false, error: "admin_store_unavailable" }, origin || "*");
    }
    const smProfile = systemManagerProfile(db);
    if (!smProfile.password_hash) {
      return sendJson(res, 409, { ok: false, error: "admin_code_not_set", message: "ما زال ما حطيتش كلمة سر مدير النظام. ادخل لوحة التحكم وحط كلمة سر مدير النظام أولا ثم عاود هنا بنفس الكلمة." }, origin || "*");
    }
    if (!verifyAdminPassword(body && body.code, smProfile.password_hash)) {
      adminCodeRecordFail(ip);
      return sendJson(res, 401, { ok: false, error: "wrong_code", message: "الكود غير صحيح." }, origin || "*");
    }
    adminCodeFails.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    const now = Date.now();
    db.admin_sessions = (db.admin_sessions || []).filter((s) => new Date(s.expires_at).getTime() > now);
    db.admin_sessions.push({ token_hash: crypto.createHash("sha256").update(token).digest("hex"), user_id: 0, scope: "account", created_at: new Date(now).toISOString(), expires_at: new Date(now + 30 * 60 * 1000).toISOString() });
    try { fs.copyFileSync(path.join(UPLOADS_DIR, "admin", "db.json"), path.join(UPLOADS_DIR, "admin", "db.json.bak")); } catch (e) {}
    saveAdminDbTop(db);
    return sendJson(res, 200, { ok: true, token }, origin || "*");
  }
  if (req.method === "POST" && url.pathname === "/api/driver-account-admin/drivers") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    if (!validAdminAccountSession(body && body.token)) {
      return sendJson(res, 401, { ok: false, error: "not_verified", message: "جلسة المشرف انتهت. عاود الدخول بالكود." }, origin || "*");
    }
    const db = loadAdminDbTop();
    let drivers = [...((db && db.drivers) || [])]
      .sort((a, b) => (b.id || 0) - (a.id || 0))
      .map((d) => ({
        id: d.id,
        name: d.name || "",
        phone: d.phone || "",
        vehicle_type: d.vehicle_type || "",
        wilaya: d.wilaya || "",
        commune: d.commune || "",
        status: d.status || "",
        created_at: d.created_at || "",
      }));
    const query = String((body && body.query) || "").trim();
    if (query) {
      const digits = query.replace(/\D/g, "");
      drivers = drivers.filter((d) =>
        (digits && String(d.phone || "").replace(/\D/g, "").includes(digits))
        || String(d.name || "").includes(query)
      );
    }
    return sendJson(res, 200, { ok: true, drivers }, origin || "*");
  }
  if (req.method === "POST" && url.pathname === "/api/driver-account-admin/account") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    if (!validAdminAccountSession(body && body.token)) {
      return sendJson(res, 401, { ok: false, error: "not_verified", message: "جلسة المشرف انتهت. عاود الدخول بالكود." }, origin || "*");
    }
    const db = loadAdminDbTop();
    let drv = null;
    if (body && body.driver_id != null) {
      drv = db ? (db.drivers || []).find((d) => d.id === Number(body.driver_id)) : null;
    } else if (body && body.phone) {
      const phone = normalizePhone(body.phone);
      if (phone) {
        const local0 = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
        drv = db ? (db.drivers || []).find((d) => d.phone === local0 || d.phone === phone) : null;
      }
    }
    if (!drv) {
      return sendJson(res, 404, { ok: false, error: "driver_not_found", message: "هذا السائق ما لقيناهش." }, origin || "*");
    }
    const rawPhone = String(drv.phone || "");
    const local = rawPhone.startsWith("213") ? "0" + rawPhone.slice(3) : rawPhone;
    const intl = local.startsWith("0") ? "213" + local.slice(1) : local;
    return sendJson(res, 200, buildDriverAccountPayload(local, intl, drv.id, true), origin || "*");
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

  // POST /api/send-welcome-template (header x-admin-key)
  // { "phone": "0561555300", "name": "محمد" } -> sends the approved
  // registration-welcome utility template (camioni_registration_welcome).
  // This is the FIRST-SEND path for a driver who registered on the
  // website and has no open WhatsApp conversation: a template reaches
  // him outside the 24-hour window. First send only, enforced here: a
  // phone that already received the welcome template gets 409
  // welcome_already_sent and nothing is sent again.
  if (req.method === "POST" && url.pathname === "/api/send-welcome-template") {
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
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
    if (!name) {
      return sendJson(res, 400, { ok: false, error: "invalid_name" }, origin || "*");
    }
    if (!MOCK_SEND && !WHATSAPP_TOKEN) {
      return sendJson(res, 500, { ok: false, error: "server_not_configured" }, origin || "*");
    }
    const localPhone = phone.startsWith("213") ? "0" + phone.slice(3) : phone;
    const db = loadAdminDbTop();
    if (db && db.welcome_template_sends && db.welcome_template_sends[localPhone]) {
      return sendJson(res, 409, { ok: false, error: "welcome_already_sent", sent_at: db.welcome_template_sends[localPhone] }, origin || "*");
    }
    try {
      const sent = await sendWhatsAppWelcomeTemplate(phone, name);
      if (db) {
        if (!db.welcome_template_sends) db.welcome_template_sends = {};
        db.welcome_template_sends[localPhone] = new Date().toISOString();
        saveAdminDbTop(db);
      }
      console.log(`Welcome template sent to ${phone}, message ${sent && sent.id ? sent.id : "?"}`);
      return sendJson(res, 200, { ok: true, messageId: sent && sent.id ? sent.id : null }, origin || "*");
    } catch (e) {
      console.error("Welcome template send failed:", e.status || "", JSON.stringify(e.meta || e.message));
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
  // (personal_photo — image only, no PDF, no expiry date), plus the OPTIONAL
  // power_of_attorney (توكيل المركبة — only for drivers driving a vehicle
  // registered under someone else's name; never required, never blocks).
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
    // Changi guard (owner order 2026-12-17): Camioni is freight-only.
    // The only Changi served is the cargo BOX version (حتى 985 كغ); the
    // 7-seat passenger version must never register. The website requires
    // an explicit box-confirmation checkbox for Changi — enforce it here
    // too so no client can bypass it.
    if (String(f.vehicle_type).trim().startsWith("شانغي صندوق") && String(f.changi_box_confirmed || "") !== "1") {
      return sendJson(res, 400, {
        ok: false,
        error: "changi_box_unconfirmed",
        message: "الشانغي المقبول في كاميوني هو نسخة الصندوق فقط — نسخة 7 مقاعد (ركاب) غير مقبولة. إذا مركبتك هي الصندوق، أكّد ذلك في خانة التأكيد ثم أعد الإرسال.",
      }, origin || "*");
    }
    const phone = String(f.phone).replace(/[\s\-()]/g, "");
    if (!/^0[567]\d{8}$/.test(phone)) {
      return sendJson(res, 400, {
        ok: false,
        error: "invalid_phone",
        message: "الهاتف يجب أن يكون رقم هاتف جزائري يبدأ بـ 05 أو 06 أو 07 ويتكون من 10 أرقام",
      }, origin || "*");
    }
    // One number = one account. If this phone already has a registration,
    // refuse and say so plainly instead of creating a duplicate driver
    // (duplicates used to pile up in the dashboards and need hand cleanup
    // every time). The website shows the returned message as-is.
    // EXCEPTION (user order 2026-12-02): the owner's own number 0561555300
    // ONLY may repeat — it is his test number (register, test, delete).
    // Every other number stays blocked, including the test number
    // 0555895441, which is kept only as the number tests are run with.
    const existingReg = OWNER_EXEMPT_PHONES.has(phone)
      ? null
      : listRegistrations().find((r) => r.phone === phone) || null;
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
    // A driver who first registered without documents (#/register) must be
    // able to come back and upload them with the SAME number. The old
    // blanket duplicate refusal rejected exactly that upload with
    // «هذا الرقم مربوط بحساب آخر», so his documents never reached the
    // server (Abdessalam Meddi, 2026-12-11). Merge the files into his
    // existing registration instead. BUT (owner order 2026-12-15): a
    // registration that ALREADY has documents is complete — a repeat
    // submission is refused with «هذا الرقم سبق أن سجل» instead of
    // silently overwriting the reviewed documents.
    if (existingReg) {
      const existingHasDocs = existingReg.files && Object.keys(existingReg.files).length > 0;
      if (existingHasDocs || !Object.keys(files).length) {
        return sendJson(res, 409, {
          ok: false,
          error: "phone_already_registered",
          message: "هذا الرقم سبق أن سجل في كاميوني. إذا كنت صاحب الحساب وحبيت تكمل وثائقك أو عندك مشكلة، تواصل معنا في واتساب.",
        }, origin || "*");
      }
      const dir = path.join(UPLOADS_DIR, existingReg.id);
      fs.mkdirSync(dir, { recursive: true });
      existingReg.files = existingReg.files || {};
      for (const [field, file] of Object.entries(files)) {
        const storedName = field + safeExt(file.filename, file.mime);
        fs.writeFileSync(path.join(dir, storedName), file.data);
        existingReg.files[field] = {
          fileName: storedName,
          originalName: file.filename,
          mime: file.mime,
          size: file.data.length,
        };
      }
      existingReg.vehicle_type = String(f.vehicle_type).trim() || existingReg.vehicle_type;
      existingReg.wilaya = String(f.wilaya).trim() || existingReg.wilaya;
      existingReg.commune = String(f.commune).trim() || existingReg.commune;
      existingReg.status = "pending";
      fs.writeFileSync(path.join(dir, "registration.json"), JSON.stringify(existingReg, null, 2));
      console.log(`Driver registration ${existingReg.id} updated with ${Object.keys(files).length} files`);
      return sendJson(res, 200, {
        ok: true,
        registrationId: existingReg.id,
        own_referral_code: existingReg.own_referral_code || null,
        files: Object.keys(existingReg.files),
        updated: true,
      }, origin || "*");
    }
    const registrationId = "REG" + crypto.randomBytes(4).toString("hex").toUpperCase();
    // The driver's OWN referral code is created here, at registration time,
    // so the website can show it (and the share button) on the success screen
    // right away. It used to be created only later, at dashboard import, so
    // the website never had a code to show. The import reuses this code
    // (and generates a fresh one only if it ever collides with an existing
    // driver code). Note: this handler runs before the admin-db helpers are
    // initialised in this file, so the code is generated without a live
    // uniqueness check against the driver table — the space is ~1 in a
    // billion per code and the import guards the collision case.
    const ownReferralCode = genOwnReferralCode();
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
      changi_box_confirmed: String(f.changi_box_confirmed || "") === "1",
      wilaya: String(f.wilaya).trim(),
      commune: String(f.commune).trim(),
      referral_code: (f.referral_code || "").trim() || null,
      own_referral_code: ownReferralCode,
      year_end_offer: isYearEndOfferDate(algiersTodayStrTop()),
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
      own_referral_code: ownReferralCode,
      year_end_offer: meta.year_end_offer,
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
        own_referral_code: r.own_referral_code || null,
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

  // GET /api/all-registrations — EVERY stored registration (pending AND
  // already marked imported), same shape as /api/pending-registrations
  // plus each registration's status. The two dashboards share the single
  // "imported" flag: whichever dashboard imports a registration first
  // marks it imported, and from that moment the pending list hides it
  // from the other dashboard forever — its driver and documents never
  // arrived there (this is exactly how a real registration, Amir
  // Boulbina's, reached admin.camioni.app but never the Muse
  // dashboard). This endpoint lets a dashboard reconcile: it reads the
  // imported registrations too and syncs whichever ones it still lacks
  // (driver missing, or documents missing), deduping per piece on its
  // side. It changes nothing on the server.
  if (req.method === "GET" && url.pathname === "/api/all-registrations") {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const regs = listRegistrations().map((r) => ({
      id: r.id,
      first_name: r.first_name,
      last_name: r.last_name,
      phone: r.phone,
      vehicle_type: r.vehicle_type,
      wilaya: r.wilaya,
      commune: r.commune,
      referral_code: r.referral_code,
      own_referral_code: r.own_referral_code || null,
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

  // DELETE /api/registrations/:id (header x-admin-key) — deletes a driver
  // registration COMPLETELY: registration.json + every uploaded document
  // in its folder. The id is regex-validated above, so the path cannot
  // escape UPLOADS_DIR. Deleting the registration also lifts the v46
  // duplicate-phone block for that number, so a deleted test number can
  // register again.
  const deleteRegMatch = url.pathname.match(/^\/api\/registrations\/(REG[0-9A-F]{8})$/);
  if (req.method === "DELETE" && deleteRegMatch) {
    const auth = checkAdminKey(req);
    if (auth === "not_configured") {
      return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
    }
    if (auth !== "ok") {
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    const meta = readRegistration(deleteRegMatch[1]);
    if (!meta) {
      return sendJson(res, 404, { ok: false, error: "registration_not_found" }, origin || "*");
    }
    fs.rmSync(path.join(UPLOADS_DIR, deleteRegMatch[1]), { recursive: true, force: true });
    return sendJson(res, 200, { ok: true, registrationId: deleteRegMatch[1], deleted: true }, origin || "*");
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
    return adminDbReload();
  }

  function adminDbSave() {
    fs.mkdirSync(ADMIN_DIR, { recursive: true });
    adminDbBackup();
    const tmp = ADMIN_DB_PATH + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(adminDb));
    fs.renameSync(tmp, ADMIN_DB_PATH);
  }
  // ---- persistence safeguards (2026-11-30) ----
  // These definitions live inside the request handler, so the in-memory
  // copy is re-read from disk on every request. That used to leave two
  // hazards: (1) a corrupt or partial db.json left the dashboard with
  // nothing and no way back; (2) a delayed save (road-alert send
  // callbacks) could overwrite newer on-disk data with a stale snapshot.
  // Fixes: every save first copies the previous db.json to db.json.bak,
  // a failed parse falls back to that backup, and delayed/background
  // saves reload the file, apply only their own change, then save
  // (adminDbMergeSave). Deleting a driver also archives it (with its
  // documents) in db.deleted_archive instead of destroying it, so a
  // deletion stays in effect but is never silently unrecoverable.
  const ADMIN_DB_BAK_PATH = ADMIN_DB_PATH + ".bak";
  function adminDbBackup() {
    try {
      if (fs.existsSync(ADMIN_DB_PATH)) fs.copyFileSync(ADMIN_DB_PATH, ADMIN_DB_BAK_PATH);
    } catch (e) {
      console.error("admin backup failed:", e.message);
    }
  }
  function adminDbReload() {
    try {
      adminDb = JSON.parse(fs.readFileSync(ADMIN_DB_PATH, "utf8"));
    } catch {
      try {
        adminDb = JSON.parse(fs.readFileSync(ADMIN_DB_BAK_PATH, "utf8"));
        console.error("admin db.json unreadable — restored from db.json.bak");
        try {
          fs.writeFileSync(ADMIN_DB_PATH, JSON.stringify(adminDb));
        } catch {}
      } catch {
        adminDb = null;
      }
    }
    return adminDb;
  }
  // Reload from disk, apply one small change, save. Used by background
  // send callbacks so they can never clobber newer data.
  function adminDbMergeSave(mutator) {
    try {
      const fresh = JSON.parse(fs.readFileSync(ADMIN_DB_PATH, "utf8"));
      ensureAdminCollections(fresh);
      mutator(fresh);
      adminDbBackup();
      const tmp = ADMIN_DB_PATH + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(fresh));
      fs.renameSync(tmp, ADMIN_DB_PATH);
      adminDb = fresh;
    } catch (e) {
      console.error("adminDbMergeSave failed:", e.message);
    }
  }
  // Default vehicle types (المركبات) — the exact 26 types from the Muse dashboard.
  const DEFAULT_VEHICLE_TYPES = [
    { name_ar: "فورغون طويل", category: "فورغونات ومغلقة", payload: "حتى 2 طن", photo_url: "https://camioni.app/assets/fleet-van-long.webp" },
    { name_ar: "فورغون قصير", category: "فورغونات ومغلقة", payload: "حتى 1.2 طن", photo_url: "https://camioni.app/assets/fleet-van-short.webp" },
    { name_ar: "فورغون عادي", category: "فورغونات ومغلقة", payload: "حتى 1.5 طن", photo_url: "https://camioni.app/assets/fleet-van-standard.webp" },
    { name_ar: "شانغي صندوق", category: "فورغونات ومغلقة", payload: "حتى 1 طن", photo_url: "https://camioni.app/assets/fleet-changhe-box.webp" },
    { name_ar: "هاربين مكشوفة", category: "خفيفة", payload: "حتى 1 طن", photo_url: "https://camioni.app/assets/fleet-harbin-single.webp" },
    { name_ar: "هاربين مغطاة", category: "خفيفة", payload: "حتى 1 طن", photo_url: "https://camioni.app/assets/fleet-harbin-covered.webp" },
    { name_ar: "هاربين كابينة مزدوجة", category: "خفيفة", payload: "حتى 1.5 طن", photo_url: "https://camioni.app/assets/fleet-harbin-double.webp" },
    { name_ar: "مركبة ثلاثية العجلات", category: "خفيفة", payload: "حتى 800 كغ", photo_url: "https://camioni.app/assets/fleet-trike.webp" },
    { name_ar: "شاحنة بجوانب", category: "شاحنات", payload: "2.5–15 طن", photo_url: "https://camioni.app/assets/fleet-sided.webp" },
    { name_ar: "شاحنة مسطحة", category: "شاحنات", payload: "2.5–40 طن", photo_url: "https://camioni.app/assets/fleet-flatbed.webp" },
    { name_ar: "شاحنة حاوية", category: "شاحنات", payload: "2.5–40 طن", photo_url: "https://camioni.app/assets/fleet-container.webp" },
    { name_ar: "شاحنة بمقطورة مفتوحة", category: "شاحنات", payload: "حتى 40 طن", photo_url: "https://camioni.app/assets/fleet-flatbed-trailer.webp" },
    { name_ar: "شاحنة قلاب عادية", category: "شاحنات", payload: "حتى 15 طن", photo_url: "https://camioni.app/assets/fleet-dump.webp" },
    { name_ar: "شاحنة قلاب شاكمان", category: "شاحنات", payload: "حتى 40 طن", photo_url: "https://camioni.app/assets/fleet-dump-shacman.webp" },
    { name_ar: "شاحنة مبردة صغيرة", category: "مبردة", payload: "حتى 5 طن", photo_url: "https://camioni.app/assets/fleet-refrigerated-small.webp" },
    { name_ar: "شاحنة مبردة متوسطة", category: "مبردة", payload: "حتى 15 طن", photo_url: "https://camioni.app/assets/fleet-refrigerated-medium.webp" },
    { name_ar: "شاحنة مبردة كبيرة سيمي", category: "مبردة", payload: "حتى 40 طن", photo_url: "https://camioni.app/assets/fleet-refrigerated-large.webp" },
    { name_ar: "صهريج ماء", category: "صهاريج", payload: "6000–27000 لتر", photo_url: "https://camioni.app/assets/fleet-water-tanker.webp" },
    { name_ar: "صهريج وقود", category: "صهاريج", payload: "18000–40000 لتر", photo_url: "https://camioni.app/assets/fleet-fuel-tanker.webp" },
    { name_ar: "شاحنة شفط المجاري", category: "صهاريج", payload: "—", photo_url: "https://camioni.app/assets/fleet-sewer.webp" },
    { name_ar: "شاحنة سحب خفيفة", category: "سحب", payload: "حتى 5 طن", photo_url: "https://camioni.app/assets/fleet-tow-light.webp" },
    { name_ar: "شاحنة سحب متوسطة", category: "سحب", payload: "حتى 10 طن", photo_url: "https://camioni.app/assets/fleet-tow-medium.webp" },
    { name_ar: "ناقلة سيارات", category: "سحب", payload: "—", photo_url: "https://camioni.app/assets/fleet-car-carrier.webp" },
    { name_ar: "شاحنة مضخة خرسانة", category: "أشغال", payload: "—", photo_url: "https://camioni.app/assets/fleet-concrete-pump.webp" },
    { name_ar: "رافعة شوكية", category: "أشغال", payload: "عدة أنواع متوفرة", photo_url: "https://camioni.app/assets/fleet-forklift.webp" },
    { name_ar: "ناقل معدات", category: "أشغال", payload: "—", photo_url: "https://camioni.app/assets/fleet-equipment.webp" },
  ];
  function ensureAdminCollections(db) {
    if (!db || typeof db !== "object") return db;
    const hadVehicleTypes = Array.isArray(db.vehicle_types);
    const arrs = ["drivers", "documents", "notifications", "road_alerts", "wilaya_settings", "orders", "customers", "payments", "ratings", "tickets", "vehicles", "vehicle_types", "offers", "popup_offers", "broadcasts", "worklogs", "document_reminders", "oil_reminders", "rating_requests", "referral_rewards", "deleted_archive", "commission_requests", "admin_users", "admin_sessions"];
    for (const k of arrs) if (!Array.isArray(db[k])) db[k] = [];
    if (!db.calc_settings || typeof db.calc_settings !== "object") {
      db.calc_settings = { price_diesel_dzd: 31, price_petrol_dzd: 47, price_lpg_dzd: 12, price_electric_dzd: 5, consumption_diesel: 14, consumption_petrol: 9, consumption_lpg: 11, consumption_electric: 20, daily_wage_dzd: 3000, commission_percent: 4 };
    }
    // Backfill for existing stores created before commission_percent existed.
    if (db.calc_settings.commission_percent === undefined || db.calc_settings.commission_percent === null) db.calc_settings.commission_percent = 4;
    if (!db.app_settings || typeof db.app_settings !== "object") {
      db.app_settings = { whatsapp_server_url: "", whatsapp_admin_key: "", gemini_api_key: "", commission_threshold_dzd: 2000, commission_grace_days: 3, commission_baridimob: "", commission_ccp: "" };
    }
    // Backfill for existing stores created before the collection settings.
    if (db.app_settings.commission_threshold_dzd === undefined || db.app_settings.commission_threshold_dzd === null) db.app_settings.commission_threshold_dzd = 2000;
    if (db.app_settings.commission_grace_days === undefined || db.app_settings.commission_grace_days === null) db.app_settings.commission_grace_days = 3;
    if (typeof db.app_settings.commission_baridimob !== "string") db.app_settings.commission_baridimob = "";
    if (typeof db.app_settings.commission_ccp !== "string") db.app_settings.commission_ccp = "";
    if (!db.next_ids || typeof db.next_ids !== "object") db.next_ids = {};
    const collFor = { driver: "drivers", document: "documents", notification: "notifications", road_alert: "road_alerts", order: "orders", customer: "customers", payment: "payments", rating: "ratings", rating_request: "rating_requests", ticket: "tickets", vehicle: "vehicles", vehicle_type: "vehicle_types", offer: "offers", popup_offer: "popup_offers", broadcast: "broadcasts", broadcast_recipient: null, worklog: "worklogs", document_reminder: "document_reminders", oil_reminder: "oil_reminders", referral_reward: "referral_rewards", admin_user: "admin_users" };
    for (const kind of Object.keys(collFor)) {
      if (!db.next_ids[kind]) {
        const coll = collFor[kind];
        const maxId = coll ? (db[coll] || []).reduce((m, r) => Math.max(m, r.id || 0), 0) : 0;
        db.next_ids[kind] = Math.max(1, maxId + 1);
      }
    }
    if (!hadVehicleTypes) {
      db.vehicle_types = DEFAULT_VEHICLE_TYPES.map((t, i) => ({ id: i + 1, name_ar: t.name_ar, name_en: "", name_fr: "", category: t.category, payload: t.payload, photo_url: t.photo_url, status: "active", show_on_website: true, max_drivers: null, sort_order: i + 1, created_at: new Date().toISOString() }));
      db.next_ids.vehicle_type = 27;
    }
    if (!("last_registration_import" in db)) db.last_registration_import = null;
    // One-time permanent-deletion migration (owner rule, 2026-12-16):
    // archived driver entries used to keep their document records; strip
    // them and destroy the files so deleted documents are unrecoverable.
    if (Array.isArray(db.deleted_archive) && db.deleted_archive.some((e) => e && Array.isArray(e.documents) && e.documents.length)) {
      for (const entry of db.deleted_archive) {
        if (entry && Array.isArray(entry.documents)) {
          for (const doc of entry.documents) adminDeleteDocFile(db, doc);
          delete entry.documents;
        }
      }
    }
    return db;
  }
  // Permanent document deletion (owner rule, 2026-12-16): deleting a
  // document destroys its file for good — no archive, no restore — so
  // storage never grows with dead files. A file shared by another live
  // document record is kept until the last reference is deleted.
  function adminDeleteDocFile(db, doc) {
    try {
      const resolved = adminDocFilePath(doc);
      if (!resolved || !resolved.filePath) return;
      const stillUsed = (db.documents || []).some((d) => {
        if (d.id === doc.id) return false;
        const other = adminDocFilePath(d);
        return other && other.filePath === resolved.filePath;
      });
      if (!stillUsed) fs.unlinkSync(resolved.filePath);
    } catch {}
  }

  function adminArchiveDriver(db, driver) {
    // Only the driver record is archived; his documents are destroyed
    // permanently with the deletion (owner rule, 2026-12-16).
    db.deleted_archive = db.deleted_archive || [];
    db.deleted_archive.unshift({ driver, deleted_at: new Date().toISOString() });
    if (db.deleted_archive.length > 200) db.deleted_archive.length = 200;
    // Tombstone his source registration so the website import never
    // resurrects a deleted driver (2026-12-16: deleted duplicates
    // came back as new drivers on the next import). Skipped when
    // another living driver holds the same source registration.
    if (driver.source_registration && !(db.drivers || []).some((d) => d.id !== driver.id && d.source_registration === driver.source_registration)) {
      db.deleted_registrations = db.deleted_registrations || [];
      if (!db.deleted_registrations.includes(driver.source_registration)) db.deleted_registrations.push(driver.source_registration);
    }
  }

  // ---- shared format / date helpers (mirror the Muse dashboard) ----
  function fmtDzd(n) {
    return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  function algiersTodayStr() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Algiers" });
  }
  // (Year-end offer helpers live at top level, near genOwnReferralCode —
  // the registration handler runs before this block.)
  function daysBetweenYmd(a, b) {
    const pa = a.split("-").map(Number), pb = b.split("-").map(Number);
    const da = Date.UTC(pa[0], pa[1] - 1, pa[2]), db2 = Date.UTC(pb[0], pb[1] - 1, pb[2]);
    return Math.round((db2 - da) / 86400000);
  }
  function addDaysYmd(ymd, days) {
    const p = ymd.split("-").map(Number);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2]) + days * 86400000).toISOString().slice(0, 10);
  }
  function daysWordAr(n) {
    if (n === 1) return "يوم واحد";
    if (n === 2) return "يومان";
    if (n >= 3 && n <= 10) return n + " أيام";
    return n + " يوماً";
  }
  function isValidYmd(v) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v || "")) return false;
    const p = v.split("-").map(Number);
    const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return dt.getUTCFullYear() === p[0] && dt.getUTCMonth() === p[1] - 1 && dt.getUTCDate() === p[2];
  }
  function normalizeLocalPhone(raw) {
    let d = String(raw || "").replace(/[^\d+]/g, "");
    if (d.startsWith("+")) d = d.slice(1);
    if (d.startsWith("00213")) d = "0" + d.slice(5);
    else if (d.startsWith("213") && d.length === 12) d = "0" + d.slice(3);
    return /^0[567]\d{8}$/.test(d) ? d : null;
  }
  function toIntlPhone(local) {
    return "213" + String(local || "").slice(1);
  }

  // ---- trip net-earnings calculator (Muse rule) ----
  // net = price − fuel cost − reference daily wage. Fuel cost uses the
  // driver's own vehicle (fuel type + consumption) when known, otherwise
  // the default consumption for diesel. The message only informs the
  // driver — it never asks him to accept or reply yes/no.
  const FUEL_LABELS = { diesel: "المازوت", petrol: "البنزين", lpg: "الغاز GPL", electric: "الكهرباء" };
  const FUEL_UNITS = { diesel: "لتر", petrol: "لتر", lpg: "لتر", electric: "كيلوواط" };
  function computeTripEarnings(db, args) {
    const s = db.calc_settings || {};
    const vehicle = args.driver_id ? (db.vehicles || []).find((v) => v.driver_id === Number(args.driver_id)) : null;
    const fuelType = vehicle && ["petrol", "diesel", "lpg", "electric"].includes(vehicle.fuel_type) ? vehicle.fuel_type : "diesel";
    const ownConsumption = vehicle && vehicle.fuel_type === fuelType && vehicle.fuel_consumption > 0 ? vehicle.fuel_consumption : null;
    const consumption = ownConsumption != null ? ownConsumption : (Number(s["consumption_" + fuelType]) || 0);
    const fuelPrice = Number(s["price_" + fuelType + "_dzd"]) || 0;
    const fuelUnits = (Number(args.distance_km) || 0) * consumption / 100;
    const fuelCost = fuelUnits * fuelPrice;
    const dailyWage = Number(s.daily_wage_dzd) || 0;
    const net = (Number(args.price_dzd) || 0) - fuelCost - dailyWage;
    const unit = FUEL_UNITS[fuelType];
    const text = [
      "—— حساب صافي أرباحك من هذه الشحنة ——",
      `المسار: ${args.from_wilaya} ← ${args.to_wilaya}`,
      `المسافة: ≈ 🟣 *${fmtDzd(args.distance_km)}* كم`,
      `المبلغ الإجمالي: 🔴 *${fmtDzd(args.price_dzd)}* دج`,
      `الوقود (${FUEL_LABELS[fuelType]}): استهلاك *${consumption}* ${unit}/100كم ≈ *${fuelUnits.toFixed(1)}* ${unit} × *${fmtDzd(fuelPrice)}* دج = 🟠 *${fmtDzd(fuelCost)}* دج`,
      `الراتب اليومي المرجعي للسائق: 🔵 *${fmtDzd(dailyWage)}* دج`,
      `صافي الربح التقديري: 🟢 *${fmtDzd(net)}* دج`,
      ownConsumption != null ? "(محسوب حسب نوع وقود مركبتك واستهلاكها المسجّل)" : "(محسوب بقيم استهلاك افتراضية — سجّل استهلاك مركبتك عند الإدارة لرقم أدق)",
    ].join("\n");
    return { gross_dzd: Number(args.price_dzd) || 0, distance_km: Number(args.distance_km) || 0, from_wilaya: args.from_wilaya || "", to_wilaya: args.to_wilaya || "", fuel_type: fuelType, consumption_per_100km: consumption, fuel_units: Math.round(fuelUnits * 10) / 10, fuel_price_dzd: fuelPrice, fuel_cost_dzd: Math.round(fuelCost), daily_wage_dzd: dailyWage, net_dzd: Math.round(net), basis: ownConsumption != null ? "vehicle" : "default", text };
  }

  // ---- WhatsApp reminder bodies (Muse wording) ----
  function expiryReminderBody(driverName, docs, stage) {
    const lines = docs.map((d) => {
      const label = ADMIN_DOC_TYPE_LABELS[d.doc_type] || d.doc_type;
      if (d.days_left < 0) return `• ${label}: انتهت صلاحيتها في ${d.expires_at}`;
      if (d.days_left === 0) return `• ${label}: تنتهي صلاحيتها اليوم (${d.expires_at})`;
      return `• ${label}: تنتهي صلاحيتها في ${d.expires_at} — تبقّى 🟡 *${daysWordAr(d.days_left)}*`;
    });
    return [
      `مرحباً ${driverName}،`,
      stage === 2
        ? "تذكير أخير من *كاميوني*: الوثائق التالية تنتهي صلاحيتها خلال يومين أو أقل — أو انتهت — وتحتاج إلى تجديد فوري:"
        : "تذكير من *كاميوني*: الوثائق التالية تحتاج إلى تجديد لقرب انتهاء صلاحيتها:",
      ...lines,
      stage === 2
        ? "⚠️ مهم جداً: جدّدها فوراً، وبمجرد تجديد أي وثيقة أرسل إلينا نسخة منها مباشرة (صورة واضحة عبر واتساب) حتى نحدّث ملفك — بدون نسخة التجديد يبقى ملفك ناقصاً وقد يتوقّف حسابك."
        : "يرجى تجديدها في أقرب وقت. ومهم: فور تجديد أي وثيقة، أرسل إلينا نسخة منها مباشرة (صورة واضحة عبر واتساب) حتى نحدّث ملفك ويبقى حسابك مفعّلاً.",
      "شكراً لتعاونك — فريق *كاميوني*",
    ].join("\n");
  }
  function oilReminderBody(args) {
    const when = args.days_left < 0
      ? `موعد تغيير زيت مركبتك (${args.vehicle_name}) كان في ${args.next_change_date} وقد فات — غيّر الزيت في أقرب وقت.`
      : args.days_left === 0
        ? `موعد تغيير زيت مركبتك (${args.vehicle_name}) هو اليوم (${args.next_change_date}).`
        : `موعد تغيير زيت مركبتك (${args.vehicle_name}) يقترب: ${args.next_change_date} — تبقّى 🟡 *${daysWordAr(args.days_left)}*.`;
    return [
      `مرحباً ${args.driver_name}،`,
      args.stage === 2 ? "تذكير أخير من *كاميوني* بخصوص صيانة مركبتك:" : "تذكير من *كاميوني* بخصوص صيانة مركبتك:",
      when,
      ...(args.remaining_km != null ? [args.remaining_km > 0 ? `تبقّى على الزيت الحالي ≈ 🟣 *${fmtDzd(args.remaining_km)}* كم حسب عدّاد مركبتك.` : "تجاوزت مركبتك مسافة تغيير الزيت حسب عدّادها."] : []),
      "يرجى تغيير الزيت في الموعد حفاظاً على محرك مركبتك، وإخبارنا بالتاريخ الجديد بعد التغيير.",
      "شكراً لتعاونك — فريق *كاميوني*",
    ].join("\n");
  }
  // Send one reminder/offer text (or poster image + caption) to a driver.
  // Returns { sentVia: "server"|"", error: "" }. Never throws.
  async function adminSendOne(db, phoneLocal, text, image) {
    const to = toIntlPhone(phoneLocal);
    try {
      if (image && image.data) {
        const media = await uploadWhatsAppMedia(image.data, image.mime, image.filename || "poster.jpg");
        await sendWhatsAppMedia(to, media.id, image.mime, text.slice(0, 1024), image.filename || "poster.jpg");
      } else {
        await sendWhatsAppText(to, text);
      }
      return { sentVia: "server", error: "" };
    } catch (e) {
      return { sentVia: "", error: String((e && e.meta && e.meta.error && e.meta.error.message) || (e && e.message) || "send_failed") };
    }
  }
  // Document expiry guard (owner order 2026-12-16): every uploaded
  // document records its expiry date automatically (AI read below);
  // an expired document can never be approved, and a driver whose
  // approved documents include an expired one cannot be activated.
  const EXPIRY_DOC_TYPES = new Set(["licence", "grey_card", "insurance", "technical_inspection"]);
  function todayAlgiers() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Algiers" });
  }
  function docIsExpired(doc) {
    return !!(doc && isValidYmd(String(doc.expires_at || "")) && String(doc.expires_at) < todayAlgiers());
  }
  // AI expiry read (Gemini 2.5-flash, only when a key is saved in
  // Settings). Mirrors the Muse dashboard: only a real, clearly readable
  // expiry date is accepted — never a guess. Returns "" when not found.
  async function readExpiryViaGemini(db, docType, mimeType, dataBase64) {
    const key = (db.app_settings && db.app_settings.gemini_api_key) || "";
    if (!key) return "";
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") return "";
    const label = ADMIN_DOC_TYPE_LABELS[docType] || "وثيقة سائق";
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: `الصورة المرفقة هي وثيقة جزائرية رسمية: ${label}. اقرأ تاريخ انتهاء صلاحية الوثيقة المطبوع عليها — قد يظهر بصيغ مثل «صالحة إلى غاية» أو «تاريخ انتهاء الصلاحية» أو «صالحة من … إلى …» أو «Date d'expiration» أو «Valable jusqu'au». المطلوب هو تاريخ انتهاء الصلاحية (نهاية الصلاحية) فقط، وليس تاريخ الإصدار ولا تاريخ الميلاد ولا أي تاريخ آخر. أعد التاريخ بصيغة YYYY-MM-DD. إذا لم يظهر تاريخ انتهاء صلاحية واضح ومقروء في الصورة، أعد found=false واترك expires_at فارغاً — لا تخمّن أبداً.` },
            { inline_data: { mime_type: mimeType, data: dataBase64 } },
          ] }],
          generationConfig: { response_mime_type: "application/json", response_schema: { type: "OBJECT", properties: { found: { type: "BOOLEAN" }, expires_at: { type: "STRING" } }, required: ["found", "expires_at"] } },
        }),
      });
      if (!res.ok) return "";
      const data = await res.json().catch(() => null);
      const txt = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
      if (!txt) return "";
      const parsed = JSON.parse(txt);
      if (!parsed || parsed.found !== true) return "";
      const v = String(parsed.expires_at || "").trim();
      return isValidYmd(v) ? v : "";
    } catch {
      return "";
    }
  }
  // Grey-card vehicle identity (owner order 2026-12-16): the chassis
  // number (VIN) and plate number printed on the grey card are always
  // recorded on the driver — whether the card is valid or expired.
  async function readGreyCardViaGemini(db, mimeType, dataBase64) {
    const key = (db.app_settings && db.app_settings.gemini_api_key) || "";
    if (!key) return null;
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") return null;
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: `الصورة المرفقة هي بطاقة رمادية جزائرية (شهادة تسجيل مركبة) أو وصل مؤقت لها. اقرأ قيمتين فقط: (1) رقم الهيكل — يظهر بعنوان «الرقم التسلسلي في الطراز» أو «N° DANS LA SERIE DU TYPE» أو «رقم التسلسلي في السلسلة» — وهو رمز أبجدي رقمي طويل (عادة 17 حرفاً). (2) رقم اللوحة — يظهر بعنوان «رقم التسجيل» أو «NUMERO D'IMMATRICULATION». أعد القيمتين كما هما مطبوعتين تماماً. إذا لم تظهر قيمة واضحة ومقروءة، اتركها فارغة — لا تخمّن أبداً.` },
            { inline_data: { mime_type: mimeType, data: dataBase64 } },
          ] }],
          generationConfig: { response_mime_type: "application/json", response_schema: { type: "OBJECT", properties: { vin: { type: "STRING" }, plate_number: { type: "STRING" } }, required: ["vin", "plate_number"] } },
        }),
      });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      const txt = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
      if (!txt) return null;
      const parsed = JSON.parse(txt);
      if (!parsed) return null;
      return { vin: String(parsed.vin || ""), plate_number: String(parsed.plate_number || "") };
    } catch {
      return null;
    }
  }
  // AI holder-name read (owner order 2026-12-19): the document holder's
  // name exactly as printed on the document, so the verification card
  // shows it in its field the moment the document arrives. Only a
  // clearly readable printed name is accepted — never a guess, and
  // never the registration name (name matching is documents-only).
  async function readHolderViaGemini(db, docType, mimeType, dataBase64) {
    const key = (db.app_settings && db.app_settings.gemini_api_key) || "";
    if (!key) return "";
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") return "";
    const label = ADMIN_DOC_TYPE_LABELS[docType] || "وثيقة سائق";
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: `الصورة المرفقة هي وثيقة جزائرية رسمية: ${label}. اقرأ اسم صاحب الوثيقة كما هو مطبوع عليها تماماً — قد يظهر بعناوين مثل «الاسم واللقب» أو «Nom et prénoms» أو «المسلم للسيد» أو «Attribué à» أو «صاحب المركبة» أو اسم المؤمَّن له. أعد الاسم بالأحرف اللاتينية كما هو مطبوع إن وُجد، وإلا كما هو مكتوب. المطلوب اسم صاحب الوثيقة فقط، وليس اسم أي شخص آخر مذكور في الصورة (لا اسم الوكيل ولا المراقب ولا الموظف). إذا لم يظهر اسم واضح ومقروء لصاحب الوثيقة، أعد found=false واترك holder_name فارغاً — لا تخمّن أبداً.` },
            { inline_data: { mime_type: mimeType, data: dataBase64 } },
          ] }],
          generationConfig: { response_mime_type: "application/json", response_schema: { type: "OBJECT", properties: { found: { type: "BOOLEAN" }, holder_name: { type: "STRING" } }, required: ["found", "holder_name"] } },
        }),
      });
      if (!res.ok) return "";
      const data = await res.json().catch(() => null);
      const txt = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
      if (!txt) return "";
      const parsed = JSON.parse(txt);
      if (!parsed || parsed.found !== true) return "";
      return String(parsed.holder_name || "").trim().slice(0, 120);
    } catch {
      return "";
    }
  }
  function recordVehicleIdentity(driver, vin, plateNumber) {
    if (!driver) return;
    const v = String(vin || "").toUpperCase().replace(/[\s\-]/g, "").slice(0, 32);
    const p = String(plateNumber || "").trim().slice(0, 32);
    if (v) driver.vin = v;
    if (p) driver.plate_number = p;
  }
  function offerPublic(offer) {
    return { id: offer.id, title: offer.title, body: offer.body, is_active: !!offer.is_active, has_image: !!offer.image_file, image_url: offer.image_file ? `/api/admin/offer-image/${offer.id}` : "", created_at: offer.created_at || "" };
  }
  // Popup offer image (owner order 2026-12-30): a designed image shown
  // as a closable popup on the website/app during a set window. Managed
  // from the Offers tab; the public read endpoint exposes only the
  // currently-live image and its window, nothing else.
  function popupOfferPublic(p) {
    return { id: p.id, starts_at: p.starts_at || "", ends_at: p.ends_at || "", is_active: !!p.is_active, has_image: !!p.image_file, image_url: p.image_file ? `/api/admin/popup-offer-image/${p.id}` : "", created_at: p.created_at || "", updated_at: p.updated_at || "" };
  }
  function popupOfferLive(db, nowMs) {
    const live = (db.popup_offers || []).filter((p) => p && p.is_active && p.image_file && Date.parse(p.starts_at) <= nowMs && nowMs < Date.parse(p.ends_at));
    live.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return live[0] || null;
  }
  function vehiclePublic(db, v) {
    const d = (db.drivers || []).find((x) => x.id === v.driver_id);
    return { ...v, driver_name: d ? d.name : "" };
  }
  function orderPublic(db, o) {
    const d = o.driver_id ? (db.drivers || []).find((x) => x.id === o.driver_id) : null;
    return { id: o.id, customer_name: o.customer_name || "", customer_phone: o.customer_phone || "", shipment_type: o.shipment_type || "", vehicle_type: o.vehicle_type || "", from_wilaya: o.from_wilaya || "", from_commune: o.from_commune || "", to_wilaya: o.to_wilaya || "", to_commune: o.to_commune || "", goods_description: o.goods_description || "", weight_kg: o.weight_kg == null ? null : o.weight_kg, schedule_type: o.schedule_type || "now", scheduled_date: o.scheduled_date || "", time_slot: o.time_slot || "", helpers_needed: o.helpers_needed || 0, status: o.status || "new", driver_id: o.driver_id || null, driver_name: d ? d.name : (o.driver_name || null), price_dzd: o.price_dzd == null ? null : o.price_dzd, delivery_code: o.delivery_code || "", notes: o.notes || "", created_at: o.created_at || "", updated_at: o.updated_at || "" };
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

  // ---- notification dedupe (parity fix #5 — mirrors the Muse dashboard) ----
  // At most ONE notification per driver for "new_driver" and
  // "driver_documents"; the documents notification updates in place with
  // the driver's total pending count. All other kinds keep their old
  // behaviour exactly.
  // Only documents the DRIVER submitted count toward a "driver sent
  // documents" notification. Admin-side uploads (e.g. the profile photo
  // cropped from his licence) are our own actions and must never read
  // as the driver sending documents (owner report 2026-12-21).
  function driverSubmittedPendingDocs(db, driverId) {
    return (db.documents || []).filter(
      (d) => d && d.driver_id === driverId && d.status === "pending" &&
        !(d.source && d.source.kind === "admin_upload")
    );
  }
  function driverDocsPendingCount(db, driverId) {
    return driverSubmittedPendingDocs(db, driverId).length;
  }
  function driverDocsNotifBody(db, driverId) {
    const driver = (db.drivers || []).find((d) => d.id === driverId);
    if (!driver) return null;
    const count = driverDocsPendingCount(db, driverId);
    return `${driver.name} أرسل ${count} وثيقة — بانتظار مراجعتك واعتمادها في توثيق السائقين`;
  }

  // Merge pre-existing same-driver + same-kind duplicates (new_driver and
  // driver_documents only) into a single notification: keep the newest,
  // refresh the documents body with the driver's current pending count,
  // keep it unread if ANY of the merged copies was unread. Other kinds
  // and other drivers are never touched. Returns true if anything merged.
  function collapseDuplicateNotifications(db) {
    const list = db.notifications || [];
    if (!list.length) return false;
    const keptIndexByKey = new Map(); // "kind:driver_id" -> index in `kept`
    const kept = [];
    let removed = 0;
    for (const n of list) {
      // A non-object entry (e.g. null) is corruption, not a notification:
      // reading n.kind would throw and abort the whole merge (and the
      // /notifications sort would then crash the process). Drop it so one
      // bad entry can never block the merge or the save.
      if (!n || typeof n !== "object") { removed += 1; continue; }
      const deduped =
        (n.kind === "new_driver" || n.kind === "driver_documents") && n.driver_id != null;
      if (!deduped) { kept.push(n); continue; }
      const key = n.kind + ":" + n.driver_id;
      if (!keptIndexByKey.has(key)) {
        keptIndexByKey.set(key, kept.length);
        kept.push({ ...n });
        continue;
      }
      // Duplicate: keep the newest copy; never lose an unread signal.
      const idx = keptIndexByKey.get(key);
      const cur = kept[idx];
      const curTime = Date.parse(cur.created_at || "") || 0;
      const nTime = Date.parse(n.created_at || "") || 0;
      const anyUnseen = !cur.seen || !n.seen;
      if (nTime >= curTime) kept[idx] = { ...n };
      kept[idx].seen = !anyUnseen;
      removed += 1;
    }
    // Reconcile every kept documents notification with the documents the
    // driver actually submitted and that still await review: refresh the
    // body count, date it by the newest such document (never by an
    // admin-side upload), and drop it when nothing the driver sent is
    // pending anymore. Each item is guarded on its own: a bad documents
    // row (or a missing driver) must never abort the merge.
    let changed = removed > 0;
    const reconciled = [];
    for (const n of kept) {
      if (n.kind === "driver_documents" && n.driver_id != null) {
        try {
          const pend = driverSubmittedPendingDocs(db, n.driver_id);
          if (!pend.length) { changed = true; continue; }
          const body = driverDocsNotifBody(db, n.driver_id);
          const newest = pend.reduce(
            (m, d) => (String(d.created_at || "") > m ? String(d.created_at) : m), ""
          );
          if (body && body !== n.body) { n.body = body; changed = true; }
          if (newest && newest !== n.created_at) { n.created_at = newest; changed = true; }
        } catch (e) {
          console.error("notification reconcile failed:", e.message);
        }
      }
      reconciled.push(n);
    }
    if (!changed) return false;
    db.notifications = reconciled;
    return true;
  }

  function adminNotify(db, n) {
    const kind = n.kind || "info";
    const driverId = n.driver_id || null;
    // Dedupe: one notification per driver for new_driver and
    // driver_documents, updated in place instead of stacking.
    if (driverId != null && (kind === "new_driver" || kind === "driver_documents")) {
      const existing = (db.notifications || []).find(
        (x) => x.kind === kind && x.driver_id === driverId
      );
      if (existing) {
        if (kind === "driver_documents") {
          // New documents arrived: refresh the count + timestamp and
          // surface it as unread again. The document itself was already
          // pushed to db.documents by the caller, so the count is live.
          const body = driverDocsNotifBody(db, driverId);
          if (body) existing.body = body;
          existing.created_at = new Date().toISOString();
          existing.seen = false;
          // Keep it at the top (newest first), like a fresh insert.
          const idx = db.notifications.indexOf(existing);
          if (idx > 0) { db.notifications.splice(idx, 1); db.notifications.unshift(existing); }
        }
        // new_driver is a one-time event: never a second copy, and the
        // original notification is left exactly as it was.
        return existing;
      }
    }
    const notif = {
      id: adminNextId(db, "notification"),
      title: n.title,
      body:
        kind === "driver_documents" && driverId != null
          ? driverDocsNotifBody(db, driverId) || n.body
          : n.body,
      kind,
      driver_id: driverId,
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

  // Lightweight preview of a document image: resized JPEG (default 800px
  // wide, ~50-100KB instead of the 3MB+ phone photo), cached on the volume
  // keyed by document id + source mtime/size, so each thumbnail is generated
  // once. The original stays untouched and is served by /doc-file on click.
  // At most 2 generations run at once (256MB machine).
  function thumbSlot(fn) {
    return new Promise((resolve, reject) => {
      const run = () => {
        thumbRunning++;
        fn().then(resolve, reject).finally(() => {
          thumbRunning--;
          const next = thumbQueue.shift();
          if (next) next();
        });
      };
      if (thumbRunning < 2) run(); else thumbQueue.push(run);
    });
  }
  async function sendDocThumb(req, res, doc, origin, width) {
    const resolved = doc ? adminDocFilePath(doc) : null;
    if (!resolved || !fs.existsSync(resolved.filePath)) {
      return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
    }
    const mime = resolved.mime || doc.mime_type || "";
    const stat = fs.statSync(resolved.filePath);
    const etag = `"thumb-${doc.id}-${width}-${Math.round(stat.mtimeMs)}-${stat.size}"`;
    const headers = {
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, max-age=86400",
      ETag: etag,
    };
    if (origin) headers["Access-Control-Allow-Origin"] = origin;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const sendOriginal = () => {
      const data = fs.readFileSync(resolved.filePath);
      res.writeHead(200, { ...headers, "Content-Type": mime || "application/octet-stream", "Content-Length": data.length });
      return res.end(data);
    };
    if (!sharp || !mime.startsWith("image/") || mime === "image/gif" || stat.size < 120 * 1024) {
      return sendOriginal();
    }
    const thumbDir = path.join(UPLOADS_DIR, "thumbs");
    const thumbPath = path.join(thumbDir, `doc-${doc.id}-w${width}-${Math.round(stat.mtimeMs)}-${stat.size}.jpg`);
    try {
      let data;
      if (fs.existsSync(thumbPath)) {
        data = fs.readFileSync(thumbPath);
      } else {
        data = await thumbSlot(async () => {
          if (fs.existsSync(thumbPath)) return fs.readFileSync(thumbPath);
          const buf = await sharp(resolved.filePath)
            .rotate()
            .resize({ width, withoutEnlargement: true })
            .jpeg({ quality: 72, mozjpeg: true })
            .toBuffer();
          try {
            fs.mkdirSync(thumbDir, { recursive: true });
            const tmp = thumbPath + ".tmp-" + process.pid;
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, thumbPath);
          } catch { /* cache write is best-effort */ }
          return buf;
        });
      }
      res.writeHead(200, { ...headers, "Content-Length": data.length });
      return res.end(data);
    } catch {
      return sendOriginal();
    }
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
    technical_inspection: "الفحص التقني للسيارة (سكانير)",
    personal_photo: "الصورة الشخصية",
    power_of_attorney: "توكيل",
    vehicle_photo: "صورة المركبة",
    vehicle_photo_processed: "صورة المركبة (بدون خلفية)",
    transport_licence: "رخصة نقل البضائع",
  };

  // ---- /api/admin/* (header x-admin-key) ----
  if (url.pathname.startsWith("/api/admin/")) {
    const adminPath = url.pathname.slice("/api/admin".length);
    // Admin login (username + password) — the only unauthenticated
    // /api/admin route. Issues the session token used as x-admin-token.
    if (req.method === "POST" && adminPath === "/login") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const ldb = adminDbLoad();
      if (!ldb) {
        return sendJson(res, 503, { ok: false, error: "admin_store_unavailable" }, origin || "*");
      }
      ensureAdminCollections(ldb);
      const username = String((body && body.username) || "").trim();
      // System manager sign-in (name + his own password) → SUPER session.
      const smProfile = systemManagerProfile(ldb);
      if (smProfile.password_hash && (username === "مدير النظام" || username === smProfile.name) && verifyAdminPassword(body && body.password, smProfile.password_hash)) {
        const smToken = crypto.randomBytes(32).toString("hex");
        const smNow = Date.now();
        ldb.admin_sessions = (ldb.admin_sessions || []).filter((s) => new Date(s.expires_at).getTime() > smNow);
        ldb.admin_sessions.push({ token_hash: crypto.createHash("sha256").update(smToken).digest("hex"), user_id: 0, created_at: new Date(smNow).toISOString(), expires_at: new Date(smNow + 12 * 60 * 60 * 1000).toISOString() });
        adminDbSave();
        return sendJson(res, 200, { ok: true, token: smToken, user: systemManagerUser(ldb) }, origin || "*");
      }
      const user = (ldb.admin_users || []).find((u) => u.username === username && u.active !== false);
      if (!user || !verifyAdminPassword(body && body.password, user.password_hash)) {
        return sendJson(res, 401, { ok: false, error: "invalid_credentials", message: "اسم المستخدم أو كلمة المرور غير صحيحة." }, origin || "*");
      }
      const token = crypto.randomBytes(32).toString("hex");
      const now = Date.now();
      ldb.admin_sessions = (ldb.admin_sessions || []).filter((s) => new Date(s.expires_at).getTime() > now);
      ldb.admin_sessions.push({ token_hash: crypto.createHash("sha256").update(token).digest("hex"), user_id: user.id, created_at: new Date(now).toISOString(), expires_at: new Date(now + 12 * 60 * 60 * 1000).toISOString() });
      adminDbSave();
      return sendJson(res, 200, { ok: true, token, user: sanitizeAdminUser(user) }, origin || "*");
    }
    // Master key (SUPER) or a named admin's session token.
    const auth = checkAdminKey(req);
    let adminActor = null;
    if (auth === "ok") {
      adminActor = { kind: "key" };
    } else {
      const token = req.headers["x-admin-token"];
      if (typeof token === "string" && token) {
        const tdb = loadAdminDbTop();
        const th = crypto.createHash("sha256").update(token).digest("hex");
        const sess = tdb ? (tdb.admin_sessions || []).find((s) => s.token_hash === th && s.scope !== "account" && new Date(s.expires_at).getTime() > Date.now()) : null;
        if (sess && sess.user_id === 0) {
          adminActor = { kind: "super", user: systemManagerUser(tdb) };
        } else {
          const user = sess ? (tdb.admin_users || []).find((u) => u.id === sess.user_id && u.active !== false) : null;
          if (user) adminActor = { kind: "user", user };
        }
      }
    }
    if (!adminActor) {
      if (auth === "not_configured") {
        return sendJson(res, 503, { ok: false, error: "admin_key_not_configured" }, origin || "*");
      }
      return sendJson(res, 401, { ok: false, error: "unauthorized" }, origin || "*");
    }
    if (adminActor.kind === "user") {
      const need = requiredPermission(adminPath, req.method);
      if (need && !(adminActor.user.permissions || []).includes(need)) {
        const perm = ADMIN_PERMISSIONS.find((p) => p.id === need);
        return sendJson(res, 403, { ok: false, error: "forbidden", permission: need, message: `ليست لديك صلاحية «${perm ? perm.label : need}».` }, origin || "*");
      }
    }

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
      ensureAdminCollections(adminDb);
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
    ensureAdminCollections(db);

    // ---- admin users & permissions (owner order 2026-12-15) ----
    if (req.method === "GET" && adminPath === "/permissions") {
      return sendJson(res, 200, { ok: true, permissions: ADMIN_PERMISSIONS }, origin || "*");
    }
    if (req.method === "GET" && adminPath === "/me") {
      if (isSuperActor(adminActor)) {
        return sendJson(res, 200, { ok: true, kind: adminActor.kind, user: systemManagerUser(db) }, origin || "*");
      }
      return sendJson(res, 200, { ok: true, kind: "user", user: sanitizeAdminUser(adminActor.user) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/logout") {
      if (adminActor.kind !== "key") {
        const th = crypto.createHash("sha256").update(String(req.headers["x-admin-token"] || "")).digest("hex");
        db.admin_sessions = (db.admin_sessions || []).filter((s) => s.token_hash !== th);
        adminDbSave();
      }
      return sendJson(res, 200, { ok: true }, origin || "*");
    }
    if (req.method === "GET" && adminPath === "/users") {
      const list = (db.admin_users || []).map(sanitizeAdminUser);
      list.unshift(systemManagerUser(db));
      return sendJson(res, 200, { ok: true, users: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/users") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      const name = String((body && body.name) || "").trim();
      const usernameRaw = String((body && body.username) || "").replace(/\D/g, "");
      const username = usernameRaw.startsWith("213") ? "0" + usernameRaw.slice(3) : usernameRaw;
      const password = String((body && body.password) || "");
      const permissions = [...new Set((Array.isArray(body && body.permissions) ? body.permissions : []).filter((p) => ADMIN_PERMISSION_IDS.has(p)))];
      if (name.length < 2) return sendJson(res, 400, { ok: false, error: "invalid_name", message: "أدخل اسم المسؤول." }, origin || "*");
      if (!/^0[567]\d{8}$/.test(username)) return sendJson(res, 400, { ok: false, error: "invalid_username", message: "اسم المستخدم يجب أن يكون رقم هاتف صحيحاً." }, origin || "*");
      if ((db.admin_users || []).some((u) => u.username === username)) return sendJson(res, 409, { ok: false, error: "username_taken", message: "هذا الرقم مستعمل لمسؤول آخر." }, origin || "*");
      if (password.length < 6) return sendJson(res, 400, { ok: false, error: "weak_password", message: "كلمة المرور 6 أحرف على الأقل." }, origin || "*");
      if (!permissions.length) return sendJson(res, 400, { ok: false, error: "no_permissions", message: "اختر صلاحية واحدة على الأقل." }, origin || "*");
      const user = { id: adminNextId(db, "admin_user"), name, username, password_hash: hashAdminPassword(password), permissions, role: "مسؤول", protected: false, active: true, created_at: new Date().toISOString() };
      db.admin_users.push(user);
      adminDbSave();
      return sendJson(res, 200, { ok: true, user: sanitizeAdminUser(user) }, origin || "*");
    }
    const adminUserMatch = adminPath.match(/^\/users\/(\d+)$/);
    if (adminUserMatch && (req.method === "PATCH" || req.method === "DELETE")) {
      const uid = Number(adminUserMatch[1]);
      if (uid === 0) {
        // System manager profile: editable by the system manager alone
        // (name + password); he himself can never be deleted.
        if (req.method === "DELETE") return sendJson(res, 400, { ok: false, error: "protected", message: "مدير النظام لا يمكن حذفه." }, origin || "*");
        if (!isSuperActor(adminActor)) return sendJson(res, 403, { ok: false, error: "forbidden", message: "تعديل مدير النظام من صلاحيات مدير النظام وحده." }, origin || "*");
        let smBody;
        try {
          smBody = await readJsonBody(req);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
        }
        const sm = systemManagerProfile(db);
        if (smBody && smBody.name !== undefined) {
          const smName = String(smBody.name || "").trim();
          if (smName.length < 2) return sendJson(res, 400, { ok: false, error: "invalid_name", message: "أدخل اسم مدير النظام." }, origin || "*");
          sm.name = smName;
        }
        if (smBody && smBody.password) {
          const smPassword = String(smBody.password);
          if (sm.password_hash && !verifyAdminPassword(smBody.current_password, sm.password_hash)) {
            return sendJson(res, 401, { ok: false, error: "wrong_current_password", message: "كلمة المرور الحالية غير صحيحة." }, origin || "*");
          }
          if (smPassword.length < 6) return sendJson(res, 400, { ok: false, error: "weak_password", message: "كلمة المرور 6 أحرف على الأقل." }, origin || "*");
          sm.password_hash = hashAdminPassword(smPassword);
          // Force system-manager sessions to sign in again with the new password.
          db.admin_sessions = (db.admin_sessions || []).filter((s) => s.user_id !== 0);
        }
        db.system_manager = sm;
        adminDbSave();
        return sendJson(res, 200, { ok: true, user: systemManagerUser(db) }, origin || "*");
      }
      // Deleting admin accounts is the system manager's authority alone.
      if (req.method === "DELETE" && !isSuperActor(adminActor)) {
        return sendJson(res, 403, { ok: false, error: "forbidden", message: "حذف الحسابات من صلاحيات مدير النظام وحده." }, origin || "*");
      }
      const user = (db.admin_users || []).find((u) => u.id === uid);
      if (!user) return sendJson(res, 404, { ok: false, error: "not_found" }, origin || "*");
      if (req.method === "DELETE") {
        db.admin_users = db.admin_users.filter((u) => u.id !== uid);
        db.admin_sessions = (db.admin_sessions || []).filter((s) => s.user_id !== uid);
        adminDbSave();
        return sendJson(res, 200, { ok: true, deleted: true }, origin || "*");
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
      }
      if (body && body.name !== undefined) {
        const name = String(body.name || "").trim();
        if (name.length < 2) return sendJson(res, 400, { ok: false, error: "invalid_name", message: "أدخل اسم المسؤول." }, origin || "*");
        user.name = name;
      }
      if (body && body.permissions !== undefined) {
        const permissions = [...new Set((Array.isArray(body.permissions) ? body.permissions : []).filter((p) => ADMIN_PERMISSION_IDS.has(p)))];
        if (!permissions.length) return sendJson(res, 400, { ok: false, error: "no_permissions", message: "اختر صلاحية واحدة على الأقل." }, origin || "*");
        user.permissions = permissions;
      }
      if (body && body.active !== undefined) user.active = !!body.active;
      if (body && body.password) {
        const password = String(body.password);
        if (password.length < 6) return sendJson(res, 400, { ok: false, error: "weak_password", message: "كلمة المرور 6 أحرف على الأقل." }, origin || "*");
        user.password_hash = hashAdminPassword(password);
        db.admin_sessions = (db.admin_sessions || []).filter((s) => s.user_id !== uid);
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, user: sanitizeAdminUser(user) }, origin || "*");
    }
    // Start the automatic-scans scheduler once (parity #6/#7). This must
    // live inside the /api/admin block: the scan functions are declared
    // here, so they are only visible inside it. The dashboard polls these
    // endpoints continuously, so the first admin request arrives at boot
    // in production; if the server restarts after a daily scan's time,
    // that scan catches up the same day on the next admin request
    // (last-run dates persist in db.app_settings).
    if (!autoScansStarted) {
      autoScansStarted = true;
      setupAutoScans();
    }

    // Lookup tables the auto-scan scheduler reads (parity #6/#7).
    // They MUST live here, before setupAutoScans() runs: the scheduler's
    // timers close over this request's bindings, and any admin request
    // may return before execution would reach their old positions
    // further down this block, which left them uninitialised (TDZ)
    // and made the hourly weather tick throw on every run.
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

    const EXPIRING_DOC_TYPES = ["licence", "grey_card", "insurance", "technical_inspection"];
    // Collapse pre-existing duplicate notifications (parity fix #5).
    // Idempotent: after the first merge there is nothing left to merge,
    // so later requests are a cheap no-op and never save. Runs on every
    // admin request because the db is re-read from disk each request.
    try { if (collapseDuplicateNotifications(db)) adminDbSave(); } catch (e) { console.error("notification dedupe collapse failed:", e.message); }

    if (req.method === "GET" && adminPath === "/export") {
      return sendJson(res, 200, { ok: true, data: db }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/overview") {
      const now = Date.now();
      const orders = db.orders || [];
      const counts = { new: 0, assigned: 0, in_progress: 0, delivered: 0, cancelled: 0, total: orders.length };
      let revenue = 0;
      const dayCounts = new Map();
      for (const o of orders) {
        if (o.status in counts) counts[o.status] += 1;
        if (o.status === "delivered" && o.price_dzd != null) revenue += Number(o.price_dzd) || 0;
        const day = String(o.created_at || "").slice(0, 10);
        if (day) dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
      }
      const last7 = [];
      for (let i = 6; i >= 0; i--) {
        const day = new Date(now - i * 86400000).toISOString().slice(0, 10);
        last7.push({ day, count: dayCounts.get(day) || 0 });
      }
      const vehicles = db.vehicles || [];
      const fleet = { total: vehicles.length, on_the_way: 0, loading: 0, unloading: 0, waiting: 0, maintenance: 0 };
      for (const v of vehicles) if (v.status in fleet) fleet[v.status] += 1;
      const workByDay = new Map();
      for (const w of db.worklogs || []) workByDay.set(w.day, (workByDay.get(w.day) || 0) + (Number(w.hours) || 0));
      const work7 = [];
      for (let i = 6; i >= 0; i--) {
        const day = new Date(now - i * 86400000).toISOString().slice(0, 10);
        work7.push({ day, hours: workByDay.get(day) || 0 });
      }
      const activeRoutes = orders.filter((o) => ["assigned", "in_progress"].includes(o.status)).slice(0, 10).map((o) => ({ order_id: o.id, from_wilaya: o.from_wilaya || "", to_wilaya: o.to_wilaya || "", shipment_type: o.shipment_type || "", weight_kg: o.weight_kg == null ? null : o.weight_kg, status: o.status, driver_name: orderPublic(db, o).driver_name }));
      const recentOrders = [...orders].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, 8).map((o) => orderPublic(db, o));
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
          orders_new: counts.new,
          orders_total: orders.length,
          revenue_delivered: revenue,
          drivers_new_7d: db.drivers.filter((d) => {
            const t = Date.parse(d.created_at || "");
            return Number.isFinite(t) && now - t < 7 * 24 * 60 * 60 * 1000;
          }).length,
          counts, delivered_revenue_dzd: revenue, last_7_days: last7, recent_orders: recentOrders,
          fleet, work_hours_7_days: work7, active_routes: activeRoutes,
        },
      }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/drivers") {
      // Average driver rating (parity #12): null when the driver has no
      // ratings yet — the driver card shows «لا تقييم بعد» in that case.
      // Same 1-decimal rounding as the /ratings driver_averages.
      const driverAvgRating = (driverId) => {
        const rs = (db.ratings || []).filter((r) => r.target === "driver" && r.driver_id === driverId);
        if (!rs.length) return null;
        return Math.round((rs.reduce((s, r) => s + (Number(r.stars) || 0), 0) / rs.length) * 10) / 10;
      };
      const drivers = [...db.drivers].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).map((d) => ({
        ...d,
        orders_count: (db.orders || []).filter((o) => o.driver_id === d.id).length,
        referrals_count: (db.drivers || []).filter((x) => x.referred_by_id === d.id).length,
        avg_rating: driverAvgRating(d.id),
        // Same vehicle registered twice (owner order 2026-12-15): another
        // driver sharing this chassis number (VIN) or plate number. The
        // document reviewer sees this warning and must not approve until
        // the duplicate is resolved.
        vin_duplicate_with: (db.drivers || [])
          .filter((x) => x.id !== d.id && (
            (d.vin && String(d.vin).length >= 6 && x.vin === d.vin) ||
            (d.plate_number && String(d.plate_number).length >= 4 && x.plate_number === d.plate_number)
          ))
          .map((x) => ({ id: x.id, name: x.name, phone: x.phone })),
      }));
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
        year_end_offer: isYearEndOfferDate(algiersTodayStr()),
        free_months_total: 0,
        free_months_until: "",
        notes: String(body.notes || "").trim(),
        created_at: new Date().toISOString(),
        photo_source: null,
      };
      if (normalizeCampaignCode(body.referral_code) || normalizeCampaignCode(body.campaign_code)) {
        driver.campaign_code = CAMPAIGN_CODE;
      } else if (body.referral_code && !driver.year_end_offer) {
        const ref = db.drivers.find((d) => d.referral_code === String(body.referral_code).trim());
        if (ref) { driver.referred_by_id = ref.id; driver.referred_by_name = ref.name; }
      }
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
        for (const k of ["name", "wilaya", "commune", "vehicle_type", "grey_card_vehicle_type", "notes", "free_months_until"]) {
          if (body[k] !== undefined) driver[k] = String(body[k]);
        }
        // Vehicle identity from the grey card (owner order 2026-12-15):
        // the reviewer records the chassis number (VIN) and the plate
        // number; duplicates across drivers surface as vin_duplicate_with
        // in GET /drivers so the reviewer is warned before approving.
        if (body.vin !== undefined) driver.vin = String(body.vin).toUpperCase().replace(/[\s\-]/g, "").slice(0, 32);
        if (body.plate_number !== undefined) driver.plate_number = String(body.plate_number).trim().slice(0, 32);
        if (body.status !== undefined) {
          if (!["available", "suspended", "blocked"].includes(body.status)) {
            return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
          }
          // A driver whose approved documents include an expired one
          // cannot be activated (owner order 2026-12-16).
          if (body.status === "available") {
            // Owner order 2026-12-16 (revised standard): only the three
            // mandatory document types block activation when expired.
            const MANDATORY_DOC_TYPES = new Set(["licence", "grey_card", "insurance", "technical_inspection"]);
            const expiredApproved = db.documents.filter((d) => d.driver_id === id && d.status === "approved" && MANDATORY_DOC_TYPES.has(d.doc_type) && docIsExpired(d));
            if (expiredApproved.length) {
              const labels = [...new Set(expiredApproved.map((d) => ADMIN_DOC_TYPE_LABELS[d.doc_type] || d.doc_type))].join("، ");
              return sendJson(res, 409, { ok: false, error: "documents_expired", message: `لا يمكن تفعيل السائق: وثائق معتمدة منتهية الصلاحية (${labels}). يجب تجديدها واعتمادها أولاً.` }, origin || "*");
            }
          }
          driver.status = body.status;
        }
        if (body.free_months_total !== undefined) {
          driver.free_months_total = Number(body.free_months_total) || 0;
        }
        if (body.referral_code !== undefined) {
          const code = String(body.referral_code).trim().toUpperCase();
          if (code && !/^CAM-[A-Z0-9]{6}$/.test(code)) {
            return sendJson(res, 400, { ok: false, error: "invalid_referral_code" }, origin || "*");
          }
          if (code && db.drivers.some((d) => d.id !== id && d.referral_code === code)) {
            return sendJson(res, 400, { ok: false, error: "duplicate_referral_code" }, origin || "*");
          }
          driver.referral_code = code;
        }
        adminDbSave();
        return sendJson(res, 200, { ok: true, driver }, origin || "*");
      }
      if (req.method === "DELETE") {
        const hisDocs = (db.documents || []).filter((d) => d.driver_id === id);
        adminArchiveDriver(db, driver);
        db.drivers = db.drivers.filter((d) => d.id !== id);
        db.documents = db.documents.filter((d) => d.driver_id !== id);
        for (const doc of hisDocs) adminDeleteDocFile(db, doc);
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
      let aiExpiresAt = "";
      let expiryFromAi = false;
      const givenExpiry = String(parsed.fields.expires_at || "").trim();
      // Every expiry-bearing document gets its expiry date read
      // automatically (owner order 2026-12-16). Final grey cards print
      // no expiry, so the AI read simply finds nothing for them;
      // provisional grey-card receipts do expire and are caught.
      if (EXPIRY_DOC_TYPES.has(docType) && !givenExpiry && /^image\//.test(file.mime)) {
        aiExpiresAt = await readExpiryViaGemini(db, docType, file.mime, file.data.toString("base64"));
        if (aiExpiresAt) expiryFromAi = true;
      }
      // Holder name read the same way (owner order 2026-12-19), so the
      // verification card shows it in its field on arrival.
      let aiHolderName = "";
      if (EXPIRY_DOC_TYPES.has(docType) && /^image\//.test(file.mime)) {
        aiHolderName = await readHolderViaGemini(db, docType, file.mime, file.data.toString("base64"));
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
        holder_name: aiHolderName,
        expires_at: EXPIRY_DOC_TYPES.has(docType) ? (givenExpiry || aiExpiresAt) : "",
        note: "",
        created_at: new Date().toISOString(),
        reminder_sent_at: null,
        source: { kind: "admin_upload", file: storedName },
      };
      db.documents.push(doc);
      // Grey card: record VIN + plate from the card itself, expired or
      // not (owner order 2026-12-16).
      if (docType === "grey_card" && /^image\//.test(file.mime)) {
        const ident = await readGreyCardViaGemini(db, file.mime, file.data.toString("base64"));
        if (ident) recordVehicleIdentity(driver, ident.vin, ident.plate_number);
      }
      // No "driver sent documents" notification here: an admin upload is
      // our own action (e.g. the licence portrait), not the driver
      // sending anything (owner report 2026-12-21).
      adminDbSave();
      return sendJson(res, 200, { ok: true, document: doc, expiry_from_ai: expiryFromAi }, origin || "*");
    }

    const docIdMatch = adminPath.match(/^\/documents\/(\d+)\/(status|expiry|holder)$/);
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
      let whatsappSent = null;
      let whatsappError = "";
      if (docIdMatch[2] === "status") {
        if (!["approved", "rejected", "pending"].includes(body.status)) {
          return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        }
        // Grey-card review (owner order 2026-12-16): the chassis number
        // and plate read from the card are saved on the driver at review
        // time — before the duplicate/expiry guards — so they are kept
        // whether the card is approved, rejected, valid or expired.
        if (doc.doc_type === "grey_card") {
          const drv0 = db.drivers.find((d) => d.id === doc.driver_id);
          if (body.vin !== undefined || body.plate_number !== undefined) {
            recordVehicleIdentity(drv0, body.vin, body.plate_number);
          } else if (drv0 && (!drv0.vin || !drv0.plate_number)) {
            const resolved0 = adminDocFilePath(doc);
            if (resolved0 && fs.existsSync(resolved0.filePath) && /^image\//.test(resolved0.mime || "")) {
              const ident0 = await readGreyCardViaGemini(db, resolved0.mime, fs.readFileSync(resolved0.filePath).toString("base64"));
              if (ident0) recordVehicleIdentity(drv0, ident0.vin, ident0.plate_number);
            }
          }
        }
        // Same vehicle registered twice (owner order 2026-12-15): while
        // this driver's chassis number (VIN) or plate matches another
        // driver's, his documents cannot be approved — the reviewer
        // rejects with «المركبة مسجلة سابقاً» or corrects the number.
        if (body.status === "approved") {
          const drv = db.drivers.find((d) => d.id === doc.driver_id);
          const dup = drv && (db.drivers || []).find((x) => x.id !== drv.id && (
            (drv.vin && String(drv.vin).length >= 6 && x.vin === drv.vin) ||
            (drv.plate_number && String(drv.plate_number).length >= 4 && x.plate_number === drv.plate_number)
          ));
          if (dup) {
            return sendJson(res, 409, {
              ok: false,
              error: "vin_duplicate",
              message: `تنبيه: رقم هيكل هذه المركبة مسجل سابقاً عند سائق آخر (${dup.name} — ${dup.phone}). لا يمكن اعتماد الوثائق قبل حل التكرار.`,
            }, origin || "*");
          }
          // Expired documents can never be approved (owner order
          // 2026-12-16). When the expiry is still unknown, read it
          // from the document image first so an expired document
          // cannot slip through unrecorded.
          if (EXPIRY_DOC_TYPES.has(doc.doc_type)) {
            if (!isValidYmd(String(doc.expires_at || "")) || !String(doc.holder_name || "").trim()) {
              const resolved = adminDocFilePath(doc);
              if (resolved && fs.existsSync(resolved.filePath) && /^image\//.test(resolved.mime || "")) {
                const imgB64 = fs.readFileSync(resolved.filePath).toString("base64");
                if (!isValidYmd(String(doc.expires_at || ""))) {
                  const aiExp = await readExpiryViaGemini(db, doc.doc_type, resolved.mime, imgB64);
                  if (aiExp) doc.expires_at = aiExp;
                }
                // Holder name backfilled at review too (owner order
                // 2026-12-19), so the card never shows an empty field
                // for a document whose name is printed and readable.
                if (!String(doc.holder_name || "").trim()) {
                  const aiHolder = await readHolderViaGemini(db, doc.doc_type, resolved.mime, imgB64);
                  if (aiHolder) doc.holder_name = aiHolder;
                }
              }
            }
            if (docIsExpired(doc)) {
              return sendJson(res, 409, {
                ok: false,
                error: "document_expired",
                message: `هذه الوثيقة منتهية الصلاحية (انتهت في ${doc.expires_at}) — لا يمكن اعتمادها. يرجى رفضها وطلب وثيقة سارية من السائق.`,
              }, origin || "*");
            }
          }
        }
        // The rejection reason (picked from the dropdown in the UI, or
        // free text for "أخرى") is stored as the document note.
        const reason = String(body.reason || body.note || "").trim();
        doc.status = body.status;
        if (reason) doc.note = reason;
        if (body.status === "rejected") {
          // Notify the driver on WhatsApp so he re-uploads a correct
          // document. Approve sends nothing. The send is non-blocking:
          // a failure is reported but never blocks the rejection itself.
          whatsappSent = false;
          const driver = db.drivers.find((d) => d.id === doc.driver_id);
          const label = ADMIN_DOC_TYPE_LABELS[doc.doc_type] || doc.doc_type;
          if (!driver || !driver.phone) {
            whatsappError = "driver_not_found";
          } else {
            const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
            const text =
              `مرحباً ${firstName}، تم رفض وثيقة ${label} من طرف إدارة *كاميوني*.` +
              (reason ? ` السبب: ${reason}.` : "") +
              ` يرجى إعادة تحميل وثيقة أخرى صحيحة. — فريق *كاميوني*`;
            try {
              await sendWhatsAppText(toIntlPhone(driver.phone), text);
              whatsappSent = true;
            } catch (e) {
              whatsappError = String((e && e.meta && e.meta.error && e.meta.error.message) || (e && e.message) || "send_failed");
            }
          }
        }
      } else if (docIdMatch[2] === "expiry") {
        // Expiry dates are stored for every expiry-bearing document,
        // grey cards included (provisional receipts expire — owner
        // order 2026-12-16).
        if (!EXPIRY_DOC_TYPES.has(doc.doc_type)) {
          doc.expires_at = "";
        } else {
          const exp = String(body.expires_at || "").trim();
          if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
            return sendJson(res, 400, { ok: false, error: "invalid_date" }, origin || "*");
          }
          doc.expires_at = exp;
        }
      } else {
        // Holder name typed by the manager in the dashboard. The
        // licence-mismatch / توكيل check needs holder names, which the
        // server import never carries. Empty clears the name.
        doc.holder_name = String(body.holder_name || "").trim().slice(0, 120);
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, document: doc, ...(whatsappSent === null ? {} : { whatsapp_sent: whatsappSent, whatsapp_error: whatsappError }) }, origin || "*");
    }

    const docFileMatch = adminPath.match(/^\/doc-file\/(\d+)$/);
    if (req.method === "GET" && docFileMatch) {
      const doc = db.documents.find((d) => d.id === Number(docFileMatch[1]));
      const resolved = doc ? adminDocFilePath(doc) : null;
      if (!resolved || !fs.existsSync(resolved.filePath)) {
        return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
      }
      const stat = fs.statSync(resolved.filePath);
      const etag = `"doc-${doc.id}-${Math.round(stat.mtimeMs)}-${stat.size}"`;
      const headers = {
        "Content-Type": resolved.mime || doc.mime_type || "application/octet-stream",
        "Content-Disposition": `inline; filename="${encodeURIComponent(doc.file_name || "document")}"`,
        "Cache-Control": "private, max-age=3600",
        ETag: etag,
      };
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      const data = fs.readFileSync(resolved.filePath);
      headers["Content-Length"] = data.length;
      res.writeHead(200, headers);
      return res.end(data);
    }

    const docThumbMatch = adminPath.match(/^\/doc-thumb\/(\d+)$/);
    if (req.method === "GET" && docThumbMatch) {
      const doc = db.documents.find((d) => d.id === Number(docThumbMatch[1]));
      const w = Math.min(1200, Math.max(100, Number(url.searchParams.get("w")) || 800));
      return sendDocThumb(req, res, doc, origin, w);
    }

    const photoMatch = adminPath.match(/^\/photo\/(\d+)$/);
    if (req.method === "GET" && photoMatch) {
      const driverId = Number(photoMatch[1]);
      const photo = db.documents.find(
        (d) => d.driver_id === driverId && d.doc_type === "personal_photo"
      );
      if (photo && url.searchParams.get("w")) {
        const w = Math.min(400, Math.max(80, Number(url.searchParams.get("w")) || 160));
        return sendDocThumb(req, res, photo, origin, w);
      }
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
        grey_card_back: "grey_card",
        insurance: "insurance",
        technical_inspection: "technical_inspection",
        vehicle_photo: "vehicle_photo",
        personal_photo: "personal_photo",
        power_of_attorney: "power_of_attorney",
        transport_licence: "transport_licence",
      };
      // Registrations that must NEVER sync to this dashboard.
      // REGF12E91A2 is the owner's own test registration (حفة, phone
      // 0561555300) — he ordered it kept out of admin.camioni.app for
      // good. REGF3BE54FA is the permanent test driver 180 (phone
      // 0555895441) — the user ordered the driver deleted 2026-12-01.
      // Without this skip the re-import below recreates its driver
      // every time a new registration triggers an import.
      const NEVER_SYNC_REGISTRATIONS = new Set(["REGF12E91A2", "REGF3BE54FA"]);
      // EXCEPTION (user order 2026-12-02): the owner's own number 0561555300
      // is NO LONGER skipped — its registrations DO sync here, so he can
      // test the full flow (register → review in this dashboard) and the
      // test registration is deleted afterwards. The old phone skip
      // (OWNER_TEST_PHONES) was removed; only the by-ID set above remains,
      // and both of its IDs are already deleted from the server.
      // A registration is picked up when this dashboard still has work to
      // do for it — not only while its status is "pending". The other
      // dashboard (Muse) marks a registration "imported" as soon as it
      // imports it, so a pending-only filter here meant this dashboard
      // never saw registrations the other dashboard consumed first
      // (no driver, no documents, no notifications here). Dedupe stays
      // per-piece below: existing driver → skip creation/notification,
      // already-attached document → skip, welcome only for a new driver.
      // Permanent record of every registration file ever attached, so
      // a re-import never re-attaches the same file (2026-12-16: the
      // same 8 files came back as duplicate documents after the first
      // copies were deleted). Seeded once from live documents.
      if (!Array.isArray(db.imported_doc_keys)) {
        db.imported_doc_keys = [];
        for (const d of db.documents || []) {
          if (d.source && d.source.kind === "server_registration" && d.source.registration_id && d.source.field) {
            const reg0 = listRegistrations().find((r) => r.id === d.source.registration_id);
            const fn0 = reg0 && reg0.files && reg0.files[d.source.field] ? reg0.files[d.source.field].fileName : "";
            const k0 = `${d.source.registration_id}|${d.source.field}|${fn0}`;
            if (!db.imported_doc_keys.includes(k0)) db.imported_doc_keys.push(k0);
          }
        }
      }
      const importedDocKeys = new Set(db.imported_doc_keys);
      const deletedRegs = new Set(db.deleted_registrations || []);
      const pending = listRegistrations().filter((r) => {
        if (NEVER_SYNC_REGISTRATIONS.has(r.id)) return false;
        if (deletedRegs.has(r.id)) return false;
        if (r.status === "pending") return true;
        if (r.status !== "imported") return false;
        const drv = db.drivers.find((d) => d.source_registration === r.id) || db.drivers.find((d) => d.phone === r.phone);
        if (!drv) return true;
        return Object.entries(r.files || {}).some(([field, info]) => {
          const docType = FIELD_TO_DOC[field];
          if (!docType) return false;
          if (importedDocKeys.has(`${r.id}|${field}|${info.fileName}`)) return false;
          return !db.documents.some(
            (d) =>
              d.driver_id === drv.id &&
              d.doc_type === docType &&
              d.source &&
              d.source.kind === "server_registration" &&
              d.source.field === field &&
              (d.status === "pending" || d.status === "approved")
          );
        });
      });
      let imported = 0;
      let welcomeSent = 0;
      let skippedExisting = 0;
      let docsAttached = 0;
      const details = [];
      for (const reg of pending) {
        const fullName = `${reg.first_name} ${reg.last_name}`.trim();
        let driver = db.drivers.find((d) => d.source_registration === reg.id) || db.drivers.find((d) => d.phone === reg.phone);
        let isNew = false;
        if (!driver) {
          driver = {
            id: adminNextId(db, "driver"),
            name: fullName,
            phone: reg.phone,
            wilaya: reg.wilaya || "",
            commune: reg.commune || "",
            vehicle_type: reg.vehicle_type || "",
            changi_box_confirmed: !!reg.changi_box_confirmed,
            status: "suspended",
            referral_code: (reg.own_referral_code && !db.drivers.some((d) => d.referral_code === reg.own_referral_code))
              ? reg.own_referral_code
              : genReferralCode(db),
            referred_by_id: null,
            referred_by_name: null,
            year_end_offer: !!(reg.year_end_offer || isYearEndOfferDate(algiersDateStr(reg.created_at))),
            free_months_total: 0,
            free_months_until: "",
            notes: `مسجل من الموقع (camioni.app) — رقم التسجيل ${reg.id}`,
            created_at: reg.created_at || new Date().toISOString(),
            photo_source: null,
            source_registration: reg.id,
          };
          // Campaign code CAM2027 (owner order 2026-12-17): recorded for
          // attribution, never links or credits a referrer.
          if (normalizeCampaignCode(reg.referral_code) || normalizeCampaignCode(reg.campaign_code)) {
            driver.campaign_code = CAMPAIGN_CODE;
          }
          // Year-end cohort: registering with a referral code is not
          // counted — no link, no credit (owner order 2026-12-17).
          if (reg.referral_code && !driver.year_end_offer && !driver.campaign_code) {
            const ref = db.drivers.find((d) => d.referral_code === reg.referral_code);
            // A code that already earned its five referral months stops
            // linking new registrations (owner rule 2026-12-15).
            const refCredited = ref ? (db.referral_rewards || []).filter((r) => r.referrer_id === ref.id && r.months === 1).length : 0;
            if (ref && !ref.referral_exhausted && refCredited < 5) {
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
          // Adopt the registration's own referral code only when the
          // driver has none yet. An existing code is never overwritten:
          // it is the code already given to the driver (2026-12-16: an
          // import silently replaced a driver's sent code).
          if (!driver.campaign_code && (normalizeCampaignCode(reg.referral_code) || normalizeCampaignCode(reg.campaign_code))) {
            driver.campaign_code = CAMPAIGN_CODE;
          }
          if (!driver.referral_code && reg.own_referral_code && !db.drivers.some((d) => d.id !== driver.id && d.referral_code === reg.own_referral_code)) {
            driver.referral_code = reg.own_referral_code;
          }
          // Backfill the year-end flag for drivers imported before the
          // offer existed (registrations dated 2026-12-17..31), only
          // while no free period has been granted yet.
          if (!driver.year_end_offer && (driver.free_months_total || 0) === 0 && !driver.free_months_until && (reg.year_end_offer || isYearEndOfferDate(algiersDateStr(reg.created_at)))) {
            driver.year_end_offer = true;
            if (driver.referred_by_id) { driver.referred_by_id = null; driver.referred_by_name = null; }
          }
        }
        let attached = 0;
        for (const [field, info] of Object.entries(reg.files || {})) {
          const docType = FIELD_TO_DOC[field];
          if (!docType) continue;
          // A stored copy blocks re-import only while pending or approved
          // (a rejected/expired re-send arrives as a NEW pending document).
          const docKey = `${reg.id}|${field}|${info.fileName}`;
          if (importedDocKeys.has(docKey)) continue;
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
          // Record the expiry date automatically at import (owner
          // order 2026-12-16): read it from the document image so an
          // expired document is flagged before any review. The holder
          // name is read the same way (owner order 2026-12-19) so the
          // verification card shows it in its field on arrival.
          if (EXPIRY_DOC_TYPES.has(docType) && /^image\//.test(info.mime || "")) {
            try {
              const fp = path.join(UPLOADS_DIR, reg.id, info.fileName);
              if (fp.startsWith(path.join(UPLOADS_DIR, reg.id) + path.sep) && fs.existsSync(fp)) {
                const imgB64 = fs.readFileSync(fp).toString("base64");
                const aiExp = await readExpiryViaGemini(db, docType, info.mime, imgB64);
                if (aiExp) doc.expires_at = aiExp;
                const aiHolder = await readHolderViaGemini(db, docType, info.mime, imgB64);
                if (aiHolder) doc.holder_name = aiHolder;
                // Grey card: VIN + plate are recorded at import whether
                // the card is valid or expired (owner order 2026-12-16).
                if (docType === "grey_card") {
                  const ident = await readGreyCardViaGemini(db, info.mime, imgB64);
                  if (ident) recordVehicleIdentity(driver, ident.vin, ident.plate_number);
                }
              }
            } catch (e) { /* expiry read is best-effort; the approval guard re-reads */ }
          }
          importedDocKeys.add(docKey);
          db.imported_doc_keys.push(docKey);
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
        if (isNew && AUTO_WELCOME_SENDS) {
          const welcome =
            `مرحباً ${reg.first_name}، 👋\n` +
            `شكراً لتسجيلك في *كاميوني* — ملفك وصلنا بنجاح ✅\n` +
            `سنراجع وثائقك ونفعّل حسابك قريباً.\n` +
            `اصبر معانا شوية — التطبيق راهو يبني توا في قاعدة بيانات السائقين، باش كي يجي الزبون ويطلب يلقى سائقين موجودين فعلاً.\n` +
            `فريق *كاميوني*`;
          try {
            await sendWhatsAppText("213" + reg.phone.slice(1), welcome);
            welcomeSent += 1;
          } catch (e) {
            console.error("Import welcome send failed:", reg.id, e.message);
          }
        }
        details.push({ registration: reg.id, driver_id: driver.id, name: fullName, isNew, docs_attached: attached });
      }
      db.last_registration_import = { at: new Date().toISOString(), auto: false, new_count: imported, skipped_existing: skippedExisting, docs_attached: docsAttached, welcome_sent: welcomeSent, owner_notified: false, owner_notify_error: "", error: "", errors: [] };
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
    // Wilaya capitals (approx.) for distance matching + weather lookup.
    function haversineKm(a, b) {
      const R = 6371;
      const dLat = ((b[0] - a[0]) * Math.PI) / 180;
      const dLon = ((b[1] - a[1]) * Math.PI) / 180;
      const la1 = (a[0] * Math.PI) / 180;
      const la2 = (b[0] * Math.PI) / 180;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
      return 2 * R * Math.asin(Math.sqrt(h));
    }
    // Awaited (not fire-and-forget): every send is awaited and its result
    // is recorded on the recipient row BEFORE the caller saves. The old
    // version attached .then() callbacks that called adminDbMergeSave while
    // the create handler had not saved yet; the merge-save reloaded the
    // pre-alert snapshot from disk and reassigned the request-scoped
    // adminDb, so the handler's final adminDbSave() wrote a snapshot
    // WITHOUT the alert — the alert vanished although the API replied ok.
    // (Observed 2026-11-30 in local testing: create returned
    // recipients_total 1, but GET /road-alerts came back empty and
    // road_alerts was absent from db.json. Same hazard existed in the
    // weather scan, which also calls this helper.)
    async function roadAlertWarnDrivers(db, alert) {
      const center = WILAYA_COORDS[alert.wilaya];
      if (!center) return { matched: 0, sent: 0 };
      // Absolute-close gate (Muse parity): when «النشر التلقائي» is OFF,
      // drivers are still matched and recorded as pending recipients, but
      // NO WhatsApp warning is sent by any path.
      const autoOff = (db.app_settings || {}).road_auto_publish === false;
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
        if (!autoOff) {
          rec.send_attempts += 1;
          try {
            // eslint-disable-next-line no-await-in-loop
            const r = await adminSendOne(db, driver.phone, body, null);
            if (r.sentVia) { rec.sent_at = new Date().toISOString(); rec.sent_via = r.sentVia; rec.send_error = ""; sent += 1; }
            else rec.send_error = r.error || "send_failed";
          } catch (e) {
            rec.send_error = String(e.message || "send_failed");
          }
        }
      }
      alert.recipients_total = matched;
      alert.recipients_sent = sent;
      return { matched, sent };
    }
    async function roadAlertOwnerCopy(db, alert) {
      // Absolute-close gate (Muse parity): no owner WhatsApp copy while «النشر التلقائي» is OFF.
      if ((db.app_settings || {}).road_auto_publish === false) return false;
      if (alert.owner_copy_sent_at) return false;
      // Weather alerts never get an owner WhatsApp copy (parity #8): the
      // owner is not woken for fog/rain/snow/ice/flood/wind. Driver warnings
      // are untouched, and every other alert type still copies the owner
      // once, exactly as before.
      const WEATHER_ALERT_KINDS = new Set(["fog", "rain", "snow", "ice", "flood", "strong_wind", "thunderstorms"]);
      if (WEATHER_ALERT_KINDS.has(alert.kind)) return false;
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
        expires_at: new Date(Date.now() + (Number(body.duration_hours) > 0 ? Number(body.duration_hours) : 3) * 60 * 60 * 1000).toISOString(),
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
      await roadAlertWarnDrivers(db, alert);
      await roadAlertOwnerCopy(db, alert);
      adminNotify(db, {
        title: "تنبيه طريق جديد",
        body: `${ROAD_KIND_LABELS[kind]} في ولاية ${wilaya} — تم تحذير ${alert.recipients_total} سائق.`,
        kind: "road_alert",
      });
      adminDbSave();
      return sendJson(res, 200, { ok: true, alert }, origin || "*");
    }

    // Delete ALL active road alerts in one click (user rule 2026-12-02).
    // Resolved alerts stay; per-alert DELETE still exists below.
    if (req.method === "DELETE" && adminPath === "/road-alerts/clear") {
      const before = (db.road_alerts || []).length;
      db.road_alerts = (db.road_alerts || []).filter((a) => a.status !== "active");
      const deleted = before - db.road_alerts.length;
      adminDbSave();
      return sendJson(res, 200, { ok: true, deleted }, origin || "*");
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

    // Per-recipient resend / manual-sent marker (Muse sendRoadAlertRecipientNow).
    const roadRecMatch = adminPath.match(/^\/road-alerts\/(\d+)\/recipients\/(\d+)\/(send-now|mark-sent)$/);
    if (req.method === "POST" && roadRecMatch) {
      const alert = (db.road_alerts || []).find((a) => a.id === Number(roadRecMatch[1]));
      const rec = alert && (alert.recipients || []).find((r) => r.id === Number(roadRecMatch[2]));
      if (!rec) return sendJson(res, 404, { ok: false, error: "recipient_not_found" }, origin || "*");
      if (roadRecMatch[3] === "mark-sent") {
        rec.sent_at = new Date().toISOString();
        rec.sent_via = "manual";
        rec.send_error = "";
        alert.recipients_sent = (alert.recipients || []).filter((x) => x.sent_at).length;
        adminDbSave();
        return sendJson(res, 200, { ok: true, recipient: rec }, origin || "*");
      }
      // Absolute-close gate (Muse parity): per-recipient send-now is blocked while «النشر التلقائي» is OFF — the recipient stays pending.
      if ((db.app_settings || {}).road_auto_publish === false) {
        return sendJson(res, 200, { ok: true, sent: false, blocked: "road_auto_publish_off", recipient: rec }, origin || "*");
      }
      const kindLabel = ROAD_KIND_LABELS[alert.kind] || alert.kind;
      const firstName = String(rec.driver_name || "").split(/\s+/)[0] || rec.driver_name;
      const nearText = rec.distance_km === 0
        ? "أنت في ولاية نقطة التنبيه نفسها — كن في أقصى درجات الحذر."
        : `أنت على بعد ≈ 🟣 *${rec.distance_km}* كم من نقطة التنبيه.`;
      const text =
        `⚠️ تنبيه طريق من *كاميوني* — ${kindLabel}\n` +
        `مرحباً ${firstName}،\n` +
        `رُصد ${kindLabel} في ولاية ${alert.wilaya}.\n` +
        `${alert.description}\n` +
        `خفّف السرعة وكن حذراً أثناء مرورك بهذه المنطقة.\n` +
        `${nearText}\n` +
        `سلامتك أولاً — فريق *كاميوني*`;
      const r = await adminSendOne(db, rec.phone, text, null);
      rec.send_attempts = (rec.send_attempts || 0) + 1;
      if (r.sentVia) { rec.sent_at = new Date().toISOString(); rec.sent_via = r.sentVia; rec.send_error = ""; }
      else rec.send_error = r.error || "send_failed";
      alert.recipients_sent = (alert.recipients || []).filter((x) => x.sent_at).length;
      adminDbSave();
      return sendJson(res, 200, { ok: true, sent: !!r.sentVia, error: r.error, recipient: rec }, origin || "*");
    }
    // Hourly re-check (Muse scanRoadAlerts): warn drivers who have since
    // come within range of an active alert. Only drivers with no recipient
    // row for the alert are messaged (deduped — one row per driver).
    if (req.method === "POST" && adminPath === "/scan-road-alerts") {
      // Absolute-close gate (Muse parity): while «النشر التلقائي» is OFF,
      // newly in-range drivers are still matched and recorded as pending
      // recipients, but no warning is sent.
      const autoOff = (db.app_settings || {}).road_auto_publish === false;
      let warned = 0;
      const nowIso = new Date().toISOString();
      for (const alert of db.road_alerts || []) {
        if (alert.status !== "active") continue;
        if (alert.expires_at && Date.parse(alert.expires_at) < Date.now()) {
          alert.status = "resolved";
          alert.resolved_at = nowIso;
          alert.resolution_note = alert.resolution_note || "انتهت مدة التنبيه";
          continue;
        }
        const center = WILAYA_COORDS[alert.wilaya];
        if (!center) continue;
        const kindLabel = ROAD_KIND_LABELS[alert.kind] || alert.kind;
        const existingIds = new Set((alert.recipients || []).map((r) => r.driver_id));
        alert.recipients = alert.recipients || [];
        for (const driver of db.drivers) {
          if (existingIds.has(driver.id)) continue;
          const dc = WILAYA_COORDS[driver.wilaya];
          if (!dc) continue;
          const dist = Math.round(haversineKm(center, dc));
          if (dist > (alert.radius_km || 75)) continue;
          const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
          const nearText = dist === 0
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
            id: alert.recipients.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1,
            driver_id: driver.id, driver_name: driver.name, phone: driver.phone,
            distance_km: dist, match_reason: `ولايته ${driver.wilaya}`,
            send_attempts: 0, sent_at: null, sent_via: "", send_error: "",
            created_at: new Date().toISOString(),
          };
          alert.recipients.push(rec);
          if (!autoOff) {
            const r = await adminSendOne(db, driver.phone, body, null);
            rec.send_attempts = 1;
            if (r.sentVia) { rec.sent_at = new Date().toISOString(); rec.sent_via = r.sentVia; }
            else rec.send_error = r.error || "send_failed";
            warned += 1;
          }
        }
        alert.recipients_total = alert.recipients.length;
        alert.recipients_sent = alert.recipients.filter((x) => x.sent_at).length;
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, warned }, origin || "*");
    }

    // One weather scan (Open-Meteo) over wilayas the fleet touches.
    // Shared by the manual POST /scan-weather route and the hourly
    // auto-scan scheduler (setupAutoScans) — same logic, same results.
    async function runWeatherScan(db) {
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
            const r = await roadAlertWarnDrivers(db, alert);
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
      return { created, refreshed, resolved, warned };
    }
    // Algiers wall clock from a fixed UTC+1 offset (Algeria has no DST).
    function algiersWallClock() {
      const d = new Date(Date.now() + 60 * 60 * 1000);
      return { ymd: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
    }
    // Automatic scans scheduler (parity #6 hourly weather, #7 daily
    // document-expiry + oil-change reminders). Started once from the
    // /api/admin block above. Every scan reuses the exact function its
    // manual POST endpoint calls, so scheduled and manual runs behave
    // identically. Boolean guards stop overlapping runs; daily last-run
    // dates persist in db.app_settings, so a restart never re-fires a
    // scan that already ran today. Manual endpoints keep working as before.
    // CRITICAL: every tick reloads the db FRESH from disk (adminDbReload,
    // not adminDbLoad). adminDb is a per-request binding — this scheduler
    // closes over the first admin request's copy, which froze at that
    // request's state; loading the cached copy would make the tick save
    // a stale snapshot over newer on-disk data (observed in testing:
    // manual reminders, alerts, ratings and settings all reverted).
    // Each request re-reads from disk by design, and so must each tick.
    function setupAutoScans() {
      async function weatherTick() {
        if (autoScanWeatherRunning) return;
        const db = adminDbReload();
        if (!db) return;
        ensureAdminCollections(db);
        // Auto-publish gate (parity #9): when the Road Assistant
        // «النشر التلقائي» toggle is off (app_settings.road_auto_publish
        // === false), automatic weather scans create no alerts and warn
        // no drivers — pending conditions simply wait for re-enable.
        // An absent key defaults to true. Manual POST /scan-weather is
        // unaffected and always runs.
        if ((db.app_settings || {}).road_auto_publish === false) {
          console.log("auto weather scan skipped: road_auto_publish is false");
          return;
        }
        autoScanWeatherRunning = true;
        try {
          const r = await runWeatherScan(db);
          console.log("auto weather scan:", JSON.stringify(r));
        } catch (e) {
          console.error("auto weather scan failed:", e.message);
        } finally {
          autoScanWeatherRunning = false;
        }
      }
      async function dailyTick(kind) {
        const isDocs = kind === "docs";
        const isCommission = kind === "commission";
        if (isDocs ? autoScanDocsRunning : isCommission ? autoScanCommissionRunning : autoScanOilRunning) return;
        const db = adminDbReload(); // fresh from disk — see note above
        if (!db) return;
        ensureAdminCollections(db);
        const s = db.app_settings || {};
        const key = isDocs ? "auto_scan_docs_last_run" : isCommission ? "auto_scan_commission_last_run" : "auto_scan_oil_last_run";
        const target = isDocs ? AUTO_SCAN_DOCS_MINUTES : isCommission ? AUTO_SCAN_COMMISSION_MINUTES : AUTO_SCAN_OIL_MINUTES;
        const now = algiersWallClock();
        if (now.minutes < target) return;
        if (s[key] === now.ymd) return; // already ran today
        if (isDocs) autoScanDocsRunning = true; else if (isCommission) autoScanCommissionRunning = true; else autoScanOilRunning = true;
        try {
          // Mark the date first so a restart mid-scan cannot re-fire it.
          s[key] = now.ymd;
          db.app_settings = s;
          adminDbSave();
          const r = await (isDocs ? runDocumentReminderScan(db) : isCommission ? runCommissionScan(db) : runOilReminderScan(db));
          console.log(`auto ${kind} scan:`, JSON.stringify(r));
        } catch (e) {
          console.error(`auto ${kind} scan failed:`, e.message);
        } finally {
          if (isDocs) autoScanDocsRunning = false; else if (isCommission) autoScanCommissionRunning = false; else autoScanOilRunning = false;
        }
      }
      // Weather: first run 60s after startup, then hourly.
      setTimeout(() => { weatherTick(); }, 60 * 1000).unref();
      setInterval(() => { weatherTick(); }, AUTO_SCAN_WEATHER_MS).unref();
      // Daily scans: checked every minute against the Algiers wall clock.
      setInterval(() => { dailyTick("docs"); dailyTick("oil"); dailyTick("commission"); }, 60 * 1000).unref();
    }
    if (req.method === "POST" && adminPath === "/scan-weather") {
      const result = await runWeatherScan(db);
      return sendJson(res, 200, { ok: true, ...result }, origin || "*");
    }

    // ---- reports (Muse getReports) ----
    if (req.method === "GET" && adminPath === "/reports") {
      const orders = db.orders || [];
      let revenue = 0;
      for (const o of orders) if (o.status === "delivered" && o.price_dzd != null) revenue += Number(o.price_dzd) || 0;
      const wilayaCounts = {};
      for (const o of orders) { const w = o.from_wilaya || "غير محددة"; wilayaCounts[w] = (wilayaCounts[w] || 0) + 1; }
      const topWilayas = Object.entries(wilayaCounts).map(([wilaya, count]) => ({ wilaya, count })).sort((a, b) => b.count - a.count).slice(0, 10);
      const driverStats = {};
      for (const o of orders) {
        if (!o.driver_id) continue;
        const s = driverStats[o.driver_id] || { driver_id: o.driver_id, driver_name: "", orders: 0, delivered: 0 };
        s.orders += 1;
        if (o.status === "delivered") s.delivered += 1;
        driverStats[o.driver_id] = s;
      }
      for (const s of Object.values(driverStats)) {
        const d = db.drivers.find((x) => x.id === s.driver_id);
        s.driver_name = d ? d.name : "";
      }
      const topDrivers = Object.values(driverStats).sort((a, b) => b.orders - a.orders).slice(0, 10);
      const now = Date.now();
      const rev30 = [], ord30 = [];
      for (let i = 29; i >= 0; i--) {
        const day = new Date(now - i * 86400000).toISOString().slice(0, 10);
        let rev = 0, cnt = 0;
        for (const o of orders) {
          if (String(o.created_at || "").slice(0, 10) !== day) continue;
          cnt += 1;
          if (o.status === "delivered" && o.price_dzd != null) rev += Number(o.price_dzd) || 0;
        }
        rev30.push({ day, revenue: rev });
        ord30.push({ day, count: cnt });
      }
      return sendJson(res, 200, { ok: true, revenue_dzd: revenue, shipments_total: orders.length, shipments_delivered: orders.filter((o) => o.status === "delivered").length, shipments_active: orders.filter((o) => ["new", "assigned", "in_progress"].includes(o.status)).length, shipments_cancelled: orders.filter((o) => o.status === "cancelled").length, top_wilayas: topWilayas, top_drivers: topDrivers, revenue_30_days: rev30, orders_30_days: ord30 }, origin || "*");
    }

    if (req.method === "GET" && adminPath === "/referral-rewards") {
      return sendJson(res, 200, { ok: true, rewards: db.referral_rewards || [] }, origin || "*");
    }

    // ---- orders: full CRUD (Muse listOrders/createOrder/updateOrder/...) ----
    if (req.method === "GET" && adminPath === "/orders") {
      let list = (db.orders || []).map((o) => orderPublic(db, o));
      const st = url.searchParams.get("status");
      const q = (url.searchParams.get("search") || "").trim();
      if (st) list = list.filter((o) => o.status === st);
      if (q) list = list.filter((o) => String(o.customer_name || "").includes(q) || String(o.customer_phone || "").includes(q) || String(o.from_wilaya || "").includes(q) || String(o.to_wilaya || "").includes(q) || String(o.driver_name || "").includes(q));
      list.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, orders: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/orders") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const customerName = String(body.customer_name || "").trim();
      const phone = normalizeLocalPhone(body.customer_phone);
      const fromWilaya = String(body.from_wilaya || "").trim();
      const toWilaya = String(body.to_wilaya || "").trim();
      const shipmentType = String(body.shipment_type || "").trim();
      if (!customerName || !phone || !fromWilaya || !toWilaya || !shipmentType) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      const now = new Date().toISOString();
      const order = {
        id: adminNextId(db, "order"), customer_name: customerName, customer_phone: phone,
        shipment_type: shipmentType, vehicle_type: String(body.vehicle_type || "").trim(),
        from_wilaya: fromWilaya, from_commune: String(body.from_commune || "").trim(),
        to_wilaya: toWilaya, to_commune: String(body.to_commune || "").trim(),
        goods_description: String(body.goods_description || "").trim(),
        weight_kg: body.weight_kg == null || body.weight_kg === "" ? null : Number(body.weight_kg),
        schedule_type: body.schedule_type === "later" ? "later" : "now",
        scheduled_date: String(body.scheduled_date || "").trim(),
        time_slot: String(body.time_slot || "").trim(),
        helpers_needed: Number(body.helpers_needed) || 0,
        status: "new", driver_id: null, price_dzd: body.price_dzd == null || body.price_dzd === "" ? null : Number(body.price_dzd),
        delivery_code: String(1000 + Math.floor(Math.random() * 9000)),
        notes: String(body.notes || "").trim(), created_at: now, updated_at: now,
      };
      db.orders.push(order);
      adminDbSave();
      return sendJson(res, 200, { ok: true, order: orderPublic(db, order) }, origin || "*");
    }
    const orderIdMatch = adminPath.match(/^\/orders\/(\d+)(\/(status|assign))?$/);
    if (orderIdMatch) {
      const order = (db.orders || []).find((o) => o.id === Number(orderIdMatch[1]));
      if (!order) return sendJson(res, 404, { ok: false, error: "order_not_found" }, origin || "*");
      if (req.method === "PATCH" && !orderIdMatch[2]) {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        for (const k of ["customer_name", "shipment_type", "vehicle_type", "from_wilaya", "from_commune", "to_wilaya", "to_commune", "goods_description", "scheduled_date", "time_slot", "notes", "delivery_code"]) {
          if (body[k] !== undefined) order[k] = String(body[k]);
        }
        if (body.customer_phone !== undefined) { const p = normalizeLocalPhone(body.customer_phone); if (!p) return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*"); order.customer_phone = p; }
        if (body.weight_kg !== undefined) order.weight_kg = body.weight_kg == null || body.weight_kg === "" ? null : Number(body.weight_kg);
        if (body.price_dzd !== undefined) order.price_dzd = body.price_dzd == null || body.price_dzd === "" ? null : Number(body.price_dzd);
        if (body.helpers_needed !== undefined) order.helpers_needed = Number(body.helpers_needed) || 0;
        if (body.schedule_type !== undefined) order.schedule_type = body.schedule_type === "later" ? "later" : "now";
        if (body.driver_id !== undefined) order.driver_id = body.driver_id ? Number(body.driver_id) : null;
        order.updated_at = new Date().toISOString();
        adminDbSave();
        return sendJson(res, 200, { ok: true, order: orderPublic(db, order) }, origin || "*");
      }
      if (req.method === "DELETE" && !orderIdMatch[2]) {
        db.orders = db.orders.filter((o) => o.id !== order.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      if (req.method === "POST" && orderIdMatch[3] === "assign") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        const driver = (db.drivers || []).find((d) => d.id === Number(body.driver_id));
        if (!driver) return sendJson(res, 404, { ok: false, error: "driver_not_found" }, origin || "*");
        // A suspended driver gets no orders (commission collection rule):
        // assignment is refused until his account is reopened.
        if (driver.status !== "available") return sendJson(res, 400, { ok: false, error: "driver_not_available", driver_status: driver.status || "" }, origin || "*");
        order.driver_id = driver.id;
        order.status = "assigned";
        order.updated_at = new Date().toISOString();
        adminDbSave();
        return sendJson(res, 200, { ok: true, order: orderPublic(db, order) }, origin || "*");
      }
      if (req.method === "POST" && orderIdMatch[3] === "status") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        const status = String(body.status || "");
        if (!["new", "assigned", "in_progress", "delivered", "cancelled"].includes(status)) {
          return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        }
        const wasDelivered = order.status === "delivered";
        order.status = status;
        order.updated_at = new Date().toISOString();
        if (status === "delivered" && !wasDelivered) {
          // Post-delivery rating requests: one per side (unique per order+side).
          const drv = order.driver_id ? db.drivers.find((d) => d.id === order.driver_id) : null;
          const rateBase = "https://wa.me/213795318016?text=";
          const mkReq = (side, name, phone, txt) => {
            if (!(db.rating_requests || []).some((r) => r.order_id === order.id && r.side === side)) {
              db.rating_requests.push({ id: adminNextId(db, "rating_request"), order_id: order.id, side, name, phone, driver_id: drv ? drv.id : null, body: txt, sent_via: "", send_error: "", send_attempts: 0, created_at: new Date().toISOString(), sent_at: null });
            }
          };
          if (drv) {
            mkReq("customer", order.customer_name, order.customer_phone,
              `مرحباً ${order.customer_name}،\nشكراً لثقتك بـ *كاميوني* — تم تسليم شحنتك بنجاح ✅\nكيف كانت تجربتك مع السائق ${drv.name}؟ قيّم تجربتك من هنا:\n${rateBase}${encodeURIComponent(`أقيّم السائق ${drv.name} (طلب #${order.id}): ⭐⭐⭐⭐⭐`)}`);
            mkReq("driver", drv.name, drv.phone,
              `مرحباً ${drv.name}،\nتم تسليم الطلب #${order.id} بنجاح ✅ — شكراً لك.\nكيف كانت تجربتك مع الزبون ${order.customer_name}؟ قيّم تجربتك من هنا:\n${rateBase}${encodeURIComponent(`أقيّم الزبون ${order.customer_name} (طلب #${order.id}): ⭐⭐⭐⭐⭐`)}`);
          }
          // Free month starts at the FIRST shipment (user rule 2026-12-03):
          // a driver who never had a free period gets his 1 free month
          // (0% commission) when his first order is delivered — not at
          // registration or approval. Idempotent: once granted
          // (free_months_total > 0) it can never be granted again, even if
          // this handler runs again for the same order.
          // Year-end cohort (registered 2026-12-17..31, owner order
          // 2026-12-17): TWO free months (60 days) instead of one — the
          // year-end months replace the standard first month.
          if (drv && (drv.free_months_total || 0) === 0 && !drv.free_months_until) {
            const deliveredCount = (db.orders || []).filter((o) => o.driver_id === drv.id && o.status === "delivered").length;
            if (deliveredCount === 1) {
              const grantMonths = drv.year_end_offer ? 2 : 1;
              drv.free_months_total = grantMonths;
              drv.free_months_until = addDaysYmd(algiersTodayStr(), grantMonths * 30);
            }
          }
          // Referral reward — rule clarified by the owner 2026-12-15:
          // EACH driver who registered with the referrer's code and
          // completes FIVE delivered orders earns the referrer ONE extra
          // free month (30 days), granted immediately at the 5th trip.
          // The code is valid for at most FIVE credited invitees; after
          // the fifth credit the code stops earning (referral_exhausted)
          // and new registrations with it are no longer linked. Months
          // stack onto the current free period when one is running.
          if (drv && drv.referred_by_id) {
            const deliveredOf = (driverId) => (db.orders || []).filter((o) => o.driver_id === driverId && o.status === "delivered").length;
            const deliveredCount = deliveredOf(drv.id);
            if (deliveredCount >= 5 && !drv.referral_qualified) {
              drv.referral_qualified = true;
              drv.referral_qualified_at = new Date().toISOString();
            }
            const ref = db.drivers.find((d) => d.id === drv.referred_by_id);
            if (ref && drv.referral_qualified) {
              const credited = (db.referral_rewards || []).filter((r) => r.referrer_id === ref.id && r.months === 1);
              const alreadyForThis = credited.some((r) => r.referred_driver_id === drv.id);
              if (!alreadyForThis && credited.length < 5) {
                const today = algiersTodayStr();
                const base = ref.free_months_until && ref.free_months_until > today ? ref.free_months_until : today;
                const freeUntil = addDaysYmd(base, 30);
                ref.free_months_total = (ref.free_months_total || 0) + 1;
                ref.free_months_until = freeUntil;
                db.referral_rewards.push({ id: adminNextId(db, "referral_reward"), referrer_id: ref.id, referred_driver_id: drv.id, months: 1, free_until: freeUntil, notified: 0, created_at: new Date().toISOString() });
                if (credited.length + 1 >= 5) ref.referral_exhausted = true;
                adminNotify(db, { title: "مكافأة إحالة", body: `${ref.name} ربح شهراً مجانياً إضافياً — السائق ${drv.name} الذي سجل برمز إحالته أكمل 5 رحلات ناجحة.`, kind: "referral_reward" });
                const rw = db.referral_rewards[db.referral_rewards.length - 1];
                if (AUTO_WELCOME_SENDS) try {
                  await sendWhatsAppText(toIntlPhone(ref.phone), `🎁 مبروك ${ref.name}!\nالسائق الذي دعوته برمز الإحالة تاعك أكمل 5 رحلات ناجحة مع *كاميوني* ✅\nربحت شهراً مجانياً إضافياً بدون عمولة حتى ${freeUntil}.\nشكراً لثقتك — فريق *كاميوني*`);
                  rw.notified = 1;
                } catch (e) { console.error("Referral congratulation failed:", e.message); }
              }
            }
          }
          // Platform commission (mirror of the Muse dashboard, migration
          // 0026): 0% inside the driver's free period, commission_percent
          // (default 4%) after it. On first delivery of a priced order,
          // book ONE pending platform_commission payment linked to the
          // order + driver — never twice for the same order.
          if (drv && order.price_dzd != null && Number(order.price_dzd) > 0) {
            const rate = Number((db.calc_settings || {}).commission_percent);
            const pct = Number.isFinite(rate) ? Math.min(100, Math.max(0, rate)) : 4;
            const today = algiersTodayStr();
            const inFreePeriod = !!(drv.free_months_until && drv.free_months_until >= today);
            const alreadyBooked = (db.payments || []).some((p) => p.kind === "platform_commission" && p.order_id === order.id);
            if (!inFreePeriod && pct > 0 && !alreadyBooked) {
              const amount = Math.round(Number(order.price_dzd) * pct / 100);
              if (amount > 0) {
                db.payments.push({ id: adminNextId(db, "payment"), order_id: order.id, driver_id: drv.id, kind: "platform_commission", amount_dzd: amount, status: "pending", note: "عمولة المنصة " + pct + "% — طلب #" + order.id, created_at: new Date().toISOString() });
              }
            }
          }
          // Collection: once the driver's pending commission reaches
          // the threshold, ask him by WhatsApp to transfer it.
          if (drv) { try { await sendCommissionRequest(db, drv); } catch (e) { console.error("Commission request failed:", e.message); } }
        }
        adminDbSave();
        return sendJson(res, 200, { ok: true, order: orderPublic(db, order) }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    // ---- customers: full CRUD + block (Muse) ----
    if (req.method === "GET" && adminPath === "/customers") {
      const list = (db.customers || []).map((c) => ({ ...c, orders_count: (db.orders || []).filter((o) => o.customer_phone === c.phone).length }));
      list.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, customers: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/customers") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const name = String(body.name || "").trim();
      const phone = normalizeLocalPhone(body.phone);
      if (!name || !phone) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      if ((db.customers || []).some((c) => c.phone === phone)) return sendJson(res, 400, { ok: false, error: "duplicate_phone" }, origin || "*");
      const customer = { id: adminNextId(db, "customer"), name, phone, wilaya: String(body.wilaya || "").trim(), is_blocked: false, notes: String(body.notes || "").trim(), created_at: new Date().toISOString() };
      db.customers.push(customer);
      adminNotify(db, { title: "زبون جديد سجّل", body: `${name} — ${customer.wilaya} (${phone})`, kind: "new_customer", customer_id: customer.id });
      let welcomeSent = false, welcomeError = "";
      if (AUTO_WELCOME_SENDS) try {
        await sendWhatsAppText(toIntlPhone(phone), `مرحباً ${name}، 👋\nأهلاً بك في *كاميوني* — منصتك لنقل البضائع عبر كل الولايات.\nاطلب نقل بضاعتك في دقائق وتصلك عروض السائقين مباشرة.\nفريق *كاميوني*`);
        welcomeSent = true;
      } catch (e) { welcomeError = String(e.message || "send_failed"); }
      adminDbSave();
      return sendJson(res, 200, { ok: true, customer, welcome_sent: welcomeSent, welcome_error: welcomeError }, origin || "*");
    }
    const customerIdMatch = adminPath.match(/^\/customers\/(\d+)(\/block)?$/);
    if (customerIdMatch) {
      const customer = (db.customers || []).find((c) => c.id === Number(customerIdMatch[1]));
      if (!customer) return sendJson(res, 404, { ok: false, error: "customer_not_found" }, origin || "*");
      if (req.method === "PATCH" && !customerIdMatch[2]) {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (body.name !== undefined) customer.name = String(body.name);
        if (body.wilaya !== undefined) customer.wilaya = String(body.wilaya);
        if (body.notes !== undefined) customer.notes = String(body.notes);
        if (body.phone !== undefined) { const p = normalizeLocalPhone(body.phone); if (!p) return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*"); if ((db.customers || []).some((c) => c.id !== customer.id && c.phone === p)) return sendJson(res, 400, { ok: false, error: "duplicate_phone" }, origin || "*"); customer.phone = p; }
        adminDbSave();
        return sendJson(res, 200, { ok: true, customer }, origin || "*");
      }
      if (req.method === "DELETE" && !customerIdMatch[2]) {
        db.customers = db.customers.filter((c) => c.id !== customer.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      if (req.method === "POST" && customerIdMatch[2] === "/block") {
        let body = {};
        try { body = await readJsonBody(req); } catch (e) { body = {}; }
        customer.is_blocked = body.blocked === undefined ? !customer.is_blocked : !!body.blocked;
        adminDbSave();
        return sendJson(res, 200, { ok: true, customer }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    // ---- fleet / vehicles (Muse إدارة الأسطول) ----
    if (req.method === "GET" && adminPath === "/vehicles") {
      return sendJson(res, 200, { ok: true, vehicles: (db.vehicles || []).map((v) => vehiclePublic(db, v)).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/vehicles") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const name = String(body.name || "").trim();
      const vehicleType = String(body.vehicle_type || "").trim();
      if (!name || !vehicleType) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const v = {
        id: adminNextId(db, "vehicle"), name, plate: String(body.plate || "").trim(), vehicle_type: vehicleType,
        driver_id: body.driver_id ? Number(body.driver_id) : null,
        status: ["on_the_way", "loading", "unloading", "waiting", "maintenance"].includes(body.status) ? body.status : "waiting",
        payload_kg: body.payload_kg == null || body.payload_kg === "" ? null : Number(body.payload_kg),
        fuel_type: ["petrol", "diesel", "lpg", "electric"].includes(body.fuel_type) ? body.fuel_type : "diesel",
        fuel_consumption: body.fuel_consumption == null || body.fuel_consumption === "" ? null : Number(body.fuel_consumption),
        last_oil_change_date: String(body.last_oil_change_date || ""), next_oil_change_date: String(body.next_oil_change_date || ""),
        oil_interval_km: body.oil_interval_km == null || body.oil_interval_km === "" ? null : Number(body.oil_interval_km),
        last_oil_odometer_km: body.last_oil_odometer_km == null || body.last_oil_odometer_km === "" ? null : Number(body.last_oil_odometer_km),
        current_odometer_km: body.current_odometer_km == null || body.current_odometer_km === "" ? null : Number(body.current_odometer_km),
        oil_asked_at: null, oil_reply_text: "", oil_reply_at: null,
        load_volume_m3: body.load_volume_m3 == null ? null : Number(body.load_volume_m3),
        load_length_m: body.load_length_m == null ? null : Number(body.load_length_m),
        load_width_m: body.load_width_m == null ? null : Number(body.load_width_m),
        current_wilaya: String(body.current_wilaya || ""), notes: String(body.notes || "").trim(),
        created_at: new Date().toISOString(),
      };
      db.vehicles.push(v);
      adminDbSave();
      return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
    }
    const vehicleIdMatch = adminPath.match(/^\/vehicles\/(\d+)(\/(status|location|oil-info|oil-question|oil-question-sent))?$/);
    if (vehicleIdMatch) {
      const v = (db.vehicles || []).find((x) => x.id === Number(vehicleIdMatch[1]));
      if (!v) return sendJson(res, 404, { ok: false, error: "vehicle_not_found" }, origin || "*");
      if (req.method === "PATCH" && !vehicleIdMatch[2]) {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        for (const k of ["name", "plate", "vehicle_type", "current_wilaya", "notes", "last_oil_change_date", "next_oil_change_date"]) if (body[k] !== undefined) v[k] = String(body[k]);
        for (const k of ["payload_kg", "fuel_consumption", "oil_interval_km", "last_oil_odometer_km", "current_odometer_km", "load_volume_m3", "load_length_m", "load_width_m"]) if (body[k] !== undefined) v[k] = body[k] == null || body[k] === "" ? null : Number(body[k]);
        if (body.fuel_type !== undefined && ["petrol", "diesel", "lpg", "electric"].includes(body.fuel_type)) v.fuel_type = body.fuel_type;
        if (body.driver_id !== undefined) v.driver_id = body.driver_id ? Number(body.driver_id) : null;
        if (body.status !== undefined && ["on_the_way", "loading", "unloading", "waiting", "maintenance"].includes(body.status)) v.status = body.status;
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      if (req.method === "DELETE" && !vehicleIdMatch[2]) {
        db.vehicles = db.vehicles.filter((x) => x.id !== v.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      if (req.method === "POST" && vehicleIdMatch[3] === "status") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (!["on_the_way", "loading", "unloading", "waiting", "maintenance"].includes(body.status)) return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        v.status = body.status;
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      if (req.method === "POST" && vehicleIdMatch[3] === "location") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        v.current_wilaya = String(body.wilaya || body.current_wilaya || "");
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      if (req.method === "POST" && vehicleIdMatch[3] === "oil-info") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        for (const k of ["last_oil_change_date", "next_oil_change_date"]) if (body[k] !== undefined) v[k] = String(body[k]);
        for (const k of ["oil_interval_km", "last_oil_odometer_km", "current_odometer_km"]) if (body[k] !== undefined) v[k] = body[k] == null || body[k] === "" ? null : Number(body[k]);
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      if (req.method === "POST" && vehicleIdMatch[3] === "oil-question") {
        const driver = v.driver_id ? db.drivers.find((d) => d.id === v.driver_id) : null;
        if (!driver) return sendJson(res, 400, { ok: false, error: "no_driver" }, origin || "*");
        const text = `مرحباً ${driver.name}،\nسؤال من *كاميوني* عن صيانة مركبتك (${v.name}): متى غيّرت الزيت آخر مرة؟ ومتى تنوي تغييره المرة القادمة؟\nرد علينا بالتاريخين (مثال: آخر تغيير 01/11/2026 — التغيير القادم 01/02/2027) أو بالكيلومترات، حتى نذكّرك في الوقت المناسب.\nشكراً لتعاونك — فريق *كاميوني*`;
        const r = await adminSendOne(db, driver.phone, text, null);
        v.oil_asked_at = new Date().toISOString();
        adminDbSave();
        return sendJson(res, 200, { ok: true, sent: !!r.sentVia, error: r.error, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      if (req.method === "POST" && vehicleIdMatch[3] === "oil-question-sent") {
        v.oil_asked_at = new Date().toISOString();
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }
    // ---- vehicle types (Muse المركبات) ----
    const vehicleTypePublic = (db, t) => {
      const count = (db.drivers || []).filter((d) => String(d.vehicle_type || "") === String(t.name_ar || "")).length;
      const max = t.max_drivers == null ? null : Number(t.max_drivers);
      const effective = t.status === "closed" ? "closed" : (max != null && count >= max ? "full" : "active");
      const near = max != null && max > 0 && count < max && count / max >= 0.8;
      return { ...t, driver_count: count, effective_status: effective, near_limit: near };
    };
    if (req.method === "GET" && adminPath === "/vehicle-types") {
      const types = [...(db.vehicle_types || [])].sort((a, b) => ((a.sort_order || 0) - (b.sort_order || 0)) || ((a.id || 0) - (b.id || 0)));
      return sendJson(res, 200, { ok: true, vehicle_types: types.map((t) => vehicleTypePublic(db, t)) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/vehicle-types") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const nameAr = String(body.name_ar || "").trim();
      if (!nameAr) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      if ((db.vehicle_types || []).some((t) => String(t.name_ar || "").trim() === nameAr)) return sendJson(res, 400, { ok: false, error: "duplicate_type_name" }, origin || "*");
      const maxDrivers = body.max_drivers == null || body.max_drivers === "" ? null : Number(body.max_drivers);
      const sortOrder = body.sort_order == null || body.sort_order === "" ? ((db.vehicle_types || []).reduce((m, t) => Math.max(m, t.sort_order || 0), 0) + 1) : Number(body.sort_order);
      const t = {
        id: adminNextId(db, "vehicle_type"), name_ar: nameAr,
        name_en: String(body.name_en || "").trim(), name_fr: String(body.name_fr || "").trim(),
        category: String(body.category || "").trim(), payload: String(body.payload || "").trim(),
        photo_url: String(body.photo_url || "").trim(),
        status: body.status === "closed" ? "closed" : "active",
        show_on_website: body.show_on_website === undefined ? true : !!body.show_on_website,
        max_drivers: maxDrivers != null && Number.isFinite(maxDrivers) && maxDrivers >= 0 ? Math.floor(maxDrivers) : null,
        sort_order: Number.isFinite(sortOrder) ? sortOrder : 1,
        created_at: new Date().toISOString(),
      };
      db.vehicle_types.push(t);
      adminDbSave();
      return sendJson(res, 200, { ok: true, vehicle_type: vehicleTypePublic(db, t) }, origin || "*");
    }
    const vehicleTypeIdMatch = adminPath.match(/^\/vehicle-types\/(\d+)(\/(status|limit))?$/);
    if (vehicleTypeIdMatch) {
      const t = (db.vehicle_types || []).find((x) => x.id === Number(vehicleTypeIdMatch[1]));
      if (!t) return sendJson(res, 404, { ok: false, error: "type_not_found" }, origin || "*");
      if (req.method === "PATCH" && !vehicleTypeIdMatch[2]) {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (body.name_ar !== undefined) {
          const nameAr = String(body.name_ar || "").trim();
          if (!nameAr) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
          if ((db.vehicle_types || []).some((x) => x.id !== t.id && String(x.name_ar || "").trim() === nameAr)) return sendJson(res, 400, { ok: false, error: "duplicate_type_name" }, origin || "*");
          t.name_ar = nameAr;
        }
        for (const k of ["name_en", "name_fr", "category", "payload", "photo_url"]) if (body[k] !== undefined) t[k] = String(body[k]).trim();
        if (body.status !== undefined && ["active", "closed"].includes(body.status)) t.status = body.status;
        if (body.show_on_website !== undefined) t.show_on_website = !!body.show_on_website;
        if (body.max_drivers !== undefined) t.max_drivers = body.max_drivers == null || body.max_drivers === "" ? null : (Number(body.max_drivers) >= 0 ? Math.floor(Number(body.max_drivers)) : null);
        if (body.sort_order !== undefined && body.sort_order !== "" && Number.isFinite(Number(body.sort_order))) t.sort_order = Number(body.sort_order);
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle_type: vehicleTypePublic(db, t) }, origin || "*");
      }
      if (req.method === "DELETE" && !vehicleTypeIdMatch[2]) {
        if ((db.drivers || []).some((d) => String(d.vehicle_type || "") === String(t.name_ar || ""))) {
          return sendJson(res, 400, { ok: false, error: "type_in_use" }, origin || "*");
        }
        db.vehicle_types = (db.vehicle_types || []).filter((x) => x.id !== t.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      if (req.method === "POST" && vehicleTypeIdMatch[3] === "status") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (!["active", "closed"].includes(body.status)) return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        t.status = body.status;
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle_type: vehicleTypePublic(db, t) }, origin || "*");
      }
      if (req.method === "POST" && vehicleTypeIdMatch[3] === "limit") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (body.max_drivers == null || body.max_drivers === "") t.max_drivers = null;
        else if (Number(body.max_drivers) >= 0) t.max_drivers = Math.floor(Number(body.max_drivers));
        else return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
        adminDbSave();
        return sendJson(res, 200, { ok: true, vehicle_type: vehicleTypePublic(db, t) }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }
    // ---- change a driver's vehicle (Muse تغيير مركبة سائق) ----
    const driverVehicleMatch = adminPath.match(/^\/drivers\/(\d+)\/vehicle$/);
    if (driverVehicleMatch && req.method === "POST") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const driver = (db.drivers || []).find((d) => d.id === Number(driverVehicleMatch[1]));
      if (!driver) return sendJson(res, 404, { ok: false, error: "driver_not_found" }, origin || "*");
      const vehicleType = String(body.vehicle_type || "").trim();
      if (vehicleType !== "" && !(db.vehicle_types || []).some((t) => String(t.name_ar || "").trim() === vehicleType)) {
        return sendJson(res, 400, { ok: false, error: "type_not_found" }, origin || "*");
      }
      driver.vehicle_type = vehicleType;
      adminDbSave();
      return sendJson(res, 200, { ok: true, driver }, origin || "*");
    }
    // Oil reply + "changed today" (driver answers / presses the button).
    if (req.method === "POST" && adminPath === "/oil-reply") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const v = (db.vehicles || []).find((x) => x.id === Number(body.vehicle_id));
      if (!v) return sendJson(res, 404, { ok: false, error: "vehicle_not_found" }, origin || "*");
      v.oil_reply_text = String(body.reply_text || "");
      v.oil_reply_at = new Date().toISOString();
      const m = v.oil_reply_text.match(/(\d{4})-(\d{2})-(\d{2})|(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (m) {
        const last = m[1] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[6]}-${String(m[5]).padStart(2, "0")}-${String(m[4]).padStart(2, "0")}`;
        if (isValidYmd(last)) {
          v.last_oil_change_date = last;
          const span = v.last_oil_change_date && v.next_oil_change_date ? daysBetweenYmd(v.last_oil_change_date, v.next_oil_change_date) : 90;
          v.next_oil_change_date = addDaysYmd(last, span > 0 ? span : 90);
        }
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/oil-changed-today") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      let v = null;
      if (body.vehicle_id) v = (db.vehicles || []).find((x) => x.id === Number(body.vehicle_id));
      else if (body.phone) {
        const phone = normalizeLocalPhone(body.phone);
        const d = (db.drivers || []).find((x) => x.phone === phone);
        if (d) v = (db.vehicles || []).find((x) => x.driver_id === d.id);
      }
      if (!v) return sendJson(res, 404, { ok: false, error: "vehicle_not_found" }, origin || "*");
      const today = algiersTodayStr();
      let span = 90;
      if (v.last_oil_change_date && v.next_oil_change_date) { const s = daysBetweenYmd(v.last_oil_change_date, v.next_oil_change_date); if (s > 0) span = s; }
      v.last_oil_change_date = today;
      v.next_oil_change_date = addDaysYmd(today, span);
      if (v.current_odometer_km != null) v.last_oil_odometer_km = v.current_odometer_km;
      db.oil_reminders = (db.oil_reminders || []).filter((r) => !(r.vehicle_id === v.id && !r.sent_at));
      adminDbSave();
      return sendJson(res, 200, { ok: true, vehicle: vehiclePublic(db, v), last_oil_change_date: today, next_oil_change_date: v.next_oil_change_date }, origin || "*");
    }

    // ---- work logs (سجل ساعات العمل — in the drivers section, like Muse) ----
    if (req.method === "GET" && adminPath === "/worklogs") {
      const list = (db.worklogs || []).map((l) => { const d = db.drivers.find((x) => x.id === l.driver_id); return { ...l, driver_name: d ? d.name : "" }; });
      list.sort((a, b) => (a.day < b.day ? 1 : -1));
      return sendJson(res, 200, { ok: true, worklogs: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/worklogs") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const driver = (db.drivers || []).find((d) => d.id === Number(body.driver_id));
      const hours = Number(body.hours);
      const day = String(body.day || algiersTodayStr());
      if (!driver || !(hours >= 0 && hours <= 24) || !isValidYmd(day)) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const log = { id: adminNextId(db, "worklog"), driver_id: driver.id, day, hours, created_at: new Date().toISOString() };
      db.worklogs.push(log);
      adminDbSave();
      return sendJson(res, 200, { ok: true, worklog: { ...log, driver_name: driver.name } }, origin || "*");
    }
    const worklogMatch = adminPath.match(/^\/worklogs\/(\d+)$/);
    if (req.method === "DELETE" && worklogMatch) {
      db.worklogs = (db.worklogs || []).filter((l) => l.id !== Number(worklogMatch[1]));
      adminDbSave();
      return sendJson(res, 200, { ok: true }, origin || "*");
    }

    // ---- offers (العروض) + poster image ----
    if (req.method === "GET" && adminPath === "/offers") {
      return sendJson(res, 200, { ok: true, offers: (db.offers || []).map(offerPublic).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)) }, origin || "*");
    }
    async function saveOfferPoster(offer, file) {
      if (!file) return;
      if (!/^image\//.test(file.mime)) throw new Error("invalid_file_type");
      if (file.data.length > MAX_MEDIA_BYTES) throw new Error("file_too_large");
      const dir = path.join(ADMIN_DIR, "offers");
      fs.mkdirSync(dir, { recursive: true });
      const name = `${offer.id}-${Date.now()}${safeExt(file.filename, file.mime)}`;
      fs.writeFileSync(path.join(dir, name), file.data);
      offer.image_file = name;
      offer.image_mime = file.mime;
    }
    if (req.method === "POST" && adminPath === "/offers") {
      let fields = {}, file = null;
      const ctype = String(req.headers["content-type"] || "");
      try {
        if (ctype.includes("multipart/form-data")) { const p = await parseMultipart(req, MAX_MEDIA_BYTES + 1024 * 1024); fields = p.fields; file = p.files.image || p.files.file || null; }
        else fields = await readJsonBody(req);
      } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const title = String(fields.title || "").trim();
      const bodyText = String(fields.body || "").trim();
      if (!title && !bodyText) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const offer = { id: adminNextId(db, "offer"), title, body: bodyText, is_active: fields.is_active === undefined ? true : (fields.is_active === true || fields.is_active === "true" || fields.is_active === "1" || fields.is_active === 1), image_file: "", image_mime: "", created_at: new Date().toISOString() };
      try { await saveOfferPoster(offer, file); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message === "invalid_file_type" ? "invalid_file_type" : "file_too_large" }, origin || "*"); }
      db.offers.push(offer);
      adminDbSave();
      return sendJson(res, 200, { ok: true, offer: offerPublic(offer) }, origin || "*");
    }
    const offerIdMatch = adminPath.match(/^\/offers\/(\d+)$/);
    if (offerIdMatch) {
      const offer = (db.offers || []).find((o) => o.id === Number(offerIdMatch[1]));
      if (!offer) return sendJson(res, 404, { ok: false, error: "offer_not_found" }, origin || "*");
      if (req.method === "PATCH") {
        let fields = {}, file = null;
        const ctype = String(req.headers["content-type"] || "");
        try {
          if (ctype.includes("multipart/form-data")) { const p = await parseMultipart(req, MAX_MEDIA_BYTES + 1024 * 1024); fields = p.fields; file = p.files.image || p.files.file || null; }
          else fields = await readJsonBody(req);
        } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (fields.title !== undefined) offer.title = String(fields.title);
        if (fields.body !== undefined) offer.body = String(fields.body);
        if (fields.is_active !== undefined) offer.is_active = fields.is_active === true || fields.is_active === "true" || fields.is_active === "1" || fields.is_active === 1;
        if (fields.remove_image) { offer.image_file = ""; offer.image_mime = ""; }
        try { await saveOfferPoster(offer, file); } catch (e) { return sendJson(res, 400, { ok: false, error: "invalid_file_type" }, origin || "*"); }
        adminDbSave();
        return sendJson(res, 200, { ok: true, offer: offerPublic(offer) }, origin || "*");
      }
      if (req.method === "DELETE") {
        db.offers = db.offers.filter((o) => o.id !== offer.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }
    const offerImgMatch = adminPath.match(/^\/offer-image\/(\d+)$/);
    if (req.method === "GET" && offerImgMatch) {
      const offer = (db.offers || []).find((o) => o.id === Number(offerImgMatch[1]));
      const p = offer && offer.image_file ? path.join(ADMIN_DIR, "offers", path.basename(offer.image_file)) : null;
      if (!p || !fs.existsSync(p)) return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
      const data = fs.readFileSync(p);
      const headers = { "Content-Type": offer.image_mime || "image/jpeg", "Content-Length": data.length };
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      res.writeHead(200, headers);
      return res.end(data);
    }

    // ---- popup offer image (صورة العرض المنبثقة) ----
    function popupImageKind(data) {
      if (!data || data.length < 12) return null;
      if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
      if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
      if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
      return null;
    }
    function parsePopupFields(fields, existing) {
      const startsAt = fields.starts_at !== undefined ? String(fields.starts_at || "").trim() : (existing ? existing.starts_at : "");
      const endsAt = fields.ends_at !== undefined ? String(fields.ends_at || "").trim() : (existing ? existing.ends_at : "");
      const startMs = Date.parse(startsAt), endMs = Date.parse(endsAt);
      if (!startsAt || !endsAt || Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) return null;
      const isActive = fields.is_active === undefined
        ? (existing ? !!existing.is_active : true)
        : (fields.is_active === true || fields.is_active === "true" || fields.is_active === "1" || fields.is_active === 1);
      return { starts_at: new Date(startMs).toISOString(), ends_at: new Date(endMs).toISOString(), is_active: isActive };
    }
    function savePopupImage(popup, file) {
      const kind = popupImageKind(file.data);
      if (!kind || !ALLOWED_MEDIA_MIME.includes(kind)) throw new Error("invalid_file_type");
      if (file.data.length > MAX_MEDIA_BYTES) throw new Error("file_too_large");
      const dir = path.join(ADMIN_DIR, "popup-offers");
      fs.mkdirSync(dir, { recursive: true });
      const ext = kind === "image/png" ? ".png" : kind === "image/webp" ? ".webp" : ".jpg";
      const name = `${popup.id}-${Date.now()}${ext}`;
      fs.writeFileSync(path.join(dir, name), file.data);
      const old = popup.image_file;
      popup.image_file = name;
      popup.image_mime = kind;
      if (old && old !== name) { try { fs.unlinkSync(path.join(dir, path.basename(old))); } catch {} }
    }
    async function readPopupRequest(req) {
      const ctype = String(req.headers["content-type"] || "");
      if (ctype.includes("multipart/form-data")) {
        const p = await parseMultipart(req, MAX_MEDIA_BYTES + 1024 * 1024);
        return { fields: p.fields, file: p.files.image || p.files.file || null };
      }
      return { fields: await readJsonBody(req), file: null };
    }
    if (req.method === "GET" && adminPath === "/popup-offers") {
      return sendJson(res, 200, { ok: true, popup_offers: (db.popup_offers || []).map(popupOfferPublic).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/popup-offers") {
      let fields = {}, file = null;
      try { const r = await readPopupRequest(req); fields = r.fields; file = r.file; }
      catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const parsed = parsePopupFields(fields, null);
      if (!parsed) return sendJson(res, 400, { ok: false, error: "invalid_period", message: "حدد بداية ونهاية صحيحتين لفترة الظهور." }, origin || "*");
      if (!file) return sendJson(res, 400, { ok: false, error: "image_required", message: "ارفع صورة العرض أولاً." }, origin || "*");
      const popup = { id: adminNextId(db, "popup_offer"), ...parsed, image_file: "", image_mime: "", created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      try { savePopupImage(popup, file); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message === "file_too_large" ? "file_too_large" : "invalid_file_type", message: e.message === "file_too_large" ? "الصورة أكبر من 5 ميغابايت." : "الصيغ المقبولة JPG أو PNG أو WebP فقط." }, origin || "*"); }
      db.popup_offers.push(popup);
      adminDbSave();
      return sendJson(res, 200, { ok: true, popup_offer: popupOfferPublic(popup) }, origin || "*");
    }
    const popupIdMatch = adminPath.match(/^\/popup-offers\/(\d+)$/);
    if (popupIdMatch) {
      const popup = (db.popup_offers || []).find((p) => p.id === Number(popupIdMatch[1]));
      if (!popup) return sendJson(res, 404, { ok: false, error: "popup_offer_not_found" }, origin || "*");
      if (req.method === "PATCH") {
        let fields = {}, file = null;
        try { const r = await readPopupRequest(req); fields = r.fields; file = r.file; }
        catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        const parsed = parsePopupFields(fields, popup);
        if (!parsed) return sendJson(res, 400, { ok: false, error: "invalid_period", message: "حدد بداية ونهاية صحيحتين لفترة الظهور." }, origin || "*");
        try { if (file) savePopupImage(popup, file); }
        catch (e) { return sendJson(res, 400, { ok: false, error: e.message === "file_too_large" ? "file_too_large" : "invalid_file_type", message: e.message === "file_too_large" ? "الصورة أكبر من 5 ميغابايت." : "الصيغ المقبولة JPG أو PNG أو WebP فقط." }, origin || "*"); }
        Object.assign(popup, parsed, { updated_at: new Date().toISOString() });
        adminDbSave();
        return sendJson(res, 200, { ok: true, popup_offer: popupOfferPublic(popup) }, origin || "*");
      }
      if (req.method === "DELETE") {
        if (popup.image_file) { try { fs.unlinkSync(path.join(ADMIN_DIR, "popup-offers", path.basename(popup.image_file))); } catch {} }
        db.popup_offers = db.popup_offers.filter((p) => p.id !== popup.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }
    const popupImgMatch = adminPath.match(/^\/popup-offer-image\/(\d+)$/);
    if (req.method === "GET" && popupImgMatch) {
      const popup = (db.popup_offers || []).find((p) => p.id === Number(popupImgMatch[1]));
      const p = popup && popup.image_file ? path.join(ADMIN_DIR, "popup-offers", path.basename(popup.image_file)) : null;
      if (!p || !fs.existsSync(p)) return sendJson(res, 404, { ok: false, error: "file_not_found" }, origin || "*");
      const data = fs.readFileSync(p);
      const headers = { "Content-Type": popup.image_mime || "image/jpeg", "Content-Length": data.length, "Cache-Control": "no-store" };
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      res.writeHead(200, headers);
      return res.end(data);
    }

    // ---- trip earnings preview (used by the order detail + broadcasts) ----
    if (req.method === "POST" && adminPath === "/calc-earnings") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const r = computeTripEarnings(db, { price_dzd: Number(body.price_dzd) || 0, distance_km: Number(body.distance_km) || 0, from_wilaya: String(body.from_wilaya || ""), to_wilaya: String(body.to_wilaya || ""), driver_id: body.driver_id ? Number(body.driver_id) : null });
      return sendJson(res, 200, { ok: true, earnings: r }, origin || "*");
    }

    // ---- broadcasts (سجل الإرسال) ----
    function startBroadcastSend(broadcastId) {
      // Background sender: sends each pending recipient in turn, and after
      // each one reloads the DB from disk to record only that recipient's
      // result — a stale snapshot can never clobber newer data.
      setImmediate(async () => {
        let list = [];
        try {
          const fresh = JSON.parse(fs.readFileSync(ADMIN_DB_PATH, "utf8"));
          const b = (fresh.broadcasts || []).find((x) => x.id === broadcastId);
          if (!b) return;
          list = (b.recipients || []).filter((r) => !r.sent_at);
        } catch { return; }
        for (const rec of list) {
          let image = null;
          try {
            const fresh = JSON.parse(fs.readFileSync(ADMIN_DB_PATH, "utf8"));
            const b = (fresh.broadcasts || []).find((x) => x.id === broadcastId);
            if (!b) return;
            const cur = (b.recipients || []).find((r) => r.id === rec.id);
            if (!cur || cur.sent_at) continue;
            let text = b.body || "";
            if (cur.earnings && cur.earnings.text) text = text + "\n\n" + cur.earnings.text;
            if (b.image_file) {
              const p = path.join(ADMIN_DIR, "offers", path.basename(b.image_file));
              if (fs.existsSync(p)) image = { data: fs.readFileSync(p), mime: b.image_mime || "image/jpeg", filename: b.image_file };
            }
            const r = await adminSendOne(fresh, cur.phone, text, image);
            adminDbMergeSave((db2) => {
              const b2 = (db2.broadcasts || []).find((x) => x.id === broadcastId);
              if (!b2) return;
              const r2 = (b2.recipients || []).find((x) => x.id === rec.id);
              if (!r2) return;
              r2.send_attempts = (r2.send_attempts || 0) + 1;
              if (r.sentVia) { r2.sent_at = new Date().toISOString(); r2.sent_via = r.sentVia; r2.send_error = ""; }
              else r2.send_error = r.error || "send_failed";
            });
          } catch (e) {
            adminDbMergeSave((db2) => {
              const b2 = (db2.broadcasts || []).find((x) => x.id === broadcastId);
              const r2 = b2 && (b2.recipients || []).find((x) => x.id === rec.id);
              if (r2) { r2.send_attempts = (r2.send_attempts || 0) + 1; r2.send_error = String(e.message || "send_failed"); }
            });
          }
        }
      });
    }
    if (req.method === "GET" && adminPath === "/broadcasts") {
      const list = [...(db.broadcasts || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, broadcasts: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/broadcasts") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      let title = String(body.title || "").trim();
      let bodyText = String(body.body || "").trim();
      let imageFile = "", imageMime = "";
      let offerId = body.offer_id ? Number(body.offer_id) : null;
      if (offerId) {
        const offer = (db.offers || []).find((o) => o.id === offerId);
        if (!offer) return sendJson(res, 404, { ok: false, error: "offer_not_found" }, origin || "*");
        if (!title) title = offer.title;
        if (!bodyText) bodyText = offer.body;
        imageFile = offer.image_file || "";
        imageMime = offer.image_mime || "";
      }
      if (!bodyText) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const fromWilaya = String(body.from_wilaya || ""), toWilaya = String(body.to_wilaya || "");
      const distanceKm = body.distance_km == null || body.distance_km === "" ? null : Number(body.distance_km);
      const priceDzd = body.price_dzd == null || body.price_dzd === "" ? null : Number(body.price_dzd);
      const wanted = Array.isArray(body.driver_ids) && body.driver_ids.length ? body.driver_ids.map(Number) : null;
      const targets = (db.drivers || []).filter((d) => (!wanted || wanted.includes(d.id)) && d.phone);
      if (!targets.length) return sendJson(res, 400, { ok: false, error: "no_recipients" }, origin || "*");
      const broadcast = {
        id: adminNextId(db, "broadcast"), kind: offerId ? "offer" : "message", offer_id: offerId,
        title, body: bodyText, image_file: imageFile, image_mime: imageMime,
        from_wilaya: fromWilaya, to_wilaya: toWilaya, distance_km: distanceKm, price_dzd: priceDzd,
        created_at: new Date().toISOString(), recipients: [],
      };
      for (const d of targets) {
        let earnings = null;
        if (fromWilaya && toWilaya && distanceKm != null && priceDzd != null) {
          earnings = computeTripEarnings(db, { price_dzd: priceDzd, distance_km: distanceKm, from_wilaya: fromWilaya, to_wilaya: toWilaya, driver_id: d.id });
        }
        broadcast.recipients.push({ id: adminNextId(db, "broadcast_recipient"), driver_id: d.id, driver_name: d.name, phone: d.phone, earnings, sent_at: null, sent_via: "", send_error: "", send_attempts: 0, created_at: new Date().toISOString() });
      }
      db.broadcasts.push(broadcast);
      adminDbSave();
      startBroadcastSend(broadcast.id);
      return sendJson(res, 200, { ok: true, broadcast }, origin || "*");
    }
    const bcRecMatch = adminPath.match(/^\/broadcasts\/(\d+)\/recipients\/(\d+)\/(send-now|mark-sent)$/);
    if (req.method === "POST" && bcRecMatch) {
      const b = (db.broadcasts || []).find((x) => x.id === Number(bcRecMatch[1]));
      const rec = b && (b.recipients || []).find((r) => r.id === Number(bcRecMatch[2]));
      if (!rec) return sendJson(res, 404, { ok: false, error: "recipient_not_found" }, origin || "*");
      if (bcRecMatch[3] === "mark-sent") {
        rec.sent_at = new Date().toISOString();
        rec.sent_via = "manual";
        rec.send_error = "";
        adminDbSave();
        return sendJson(res, 200, { ok: true, recipient: rec }, origin || "*");
      }
      let text = b.body || "";
      if (rec.earnings && rec.earnings.text) text = text + "\n\n" + rec.earnings.text;
      let image = null;
      if (b.image_file) {
        const p = path.join(ADMIN_DIR, "offers", path.basename(b.image_file));
        if (fs.existsSync(p)) image = { data: fs.readFileSync(p), mime: b.image_mime || "image/jpeg", filename: b.image_file };
      }
      const r = await adminSendOne(db, rec.phone, text, image);
      rec.send_attempts = (rec.send_attempts || 0) + 1;
      if (r.sentVia) { rec.sent_at = new Date().toISOString(); rec.sent_via = r.sentVia; rec.send_error = ""; }
      else rec.send_error = r.error || "send_failed";
      adminDbSave();
      return sendJson(res, 200, { ok: true, sent: !!r.sentVia, error: r.error, recipient: rec }, origin || "*");
    }

    // ---- Commission collection (user rule 2026-12-02): the driver
    // collects the full trip price in cash; once his pending platform
    // commission reaches the threshold (default 2000 DZD) he is asked
    // by WhatsApp to transfer the platform's balance (bank / BaridiMob /
    // CCP) with a grace period (default 3 days); past the deadline his
    // account is suspended automatically until he pays; he sends the
    // payment receipt, the manager verifies it by hand and confirms the
    // payment in the dashboard, which marks the commissions paid and
    // reopens the account. While suspended the driver gets no orders.
    function commissionSettings(db) {
      const s = (db.app_settings || {});
      const threshold = Number(s.commission_threshold_dzd);
      const grace = Number(s.commission_grace_days);
      return {
        threshold_dzd: Number.isFinite(threshold) && threshold > 0 ? threshold : 2000,
        grace_days: Number.isFinite(grace) && grace >= 0 ? Math.floor(grace) : 3,
        baridimob: String(s.commission_baridimob || "").trim(),
        ccp: String(s.commission_ccp || "").trim(),
      };
    }
    function pendingCommissionTotal(db, driverId) {
      return (db.payments || []).filter((p) => p.kind === "platform_commission" && p.driver_id === driverId && p.status !== "paid").reduce((t, p) => t + (Number(p.amount_dzd) || 0), 0);
    }
    function openCommissionRequest(db, driverId) {
      return (db.commission_requests || []).find((r) => r.driver_id === driverId && (r.status === "requested" || r.status === "suspended")) || null;
    }
    function commissionRequestText(db, driver, due, cfg, deadline) {
      const rate = Number((db.calc_settings || {}).commission_percent);
      const pct = Number.isFinite(rate) ? rate : 4;
      // The CCP number is NEVER in the automatic message (user rule
      // 2026-12-02): a driver who cannot transfer via BaridiMob contacts
      // Camioni on WhatsApp and the manager gives him the CCP number by
      // hand. The stored ccp setting is the manager's reference only.
      const payLine = cfg.baridimob
        ? "يرجى تحويل المبلغ إلى حساب المنصة عبر بريدي موب (RIP): " + cfg.baridimob + "."
        : "يرجى تحويل المبلغ إلى حساب المنصة عبر بريدي موب — تواصل معنا هنا على واتساب لنعطيك رقم الحساب.";
      const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
      return "مرحباً " + firstName + "،\nبلغ رصيد عمولة المنصة المستحق عليك " + due + " دج (" + pct + "% عن رحلاتك بعد الشهر المجاني).\n" + payLine + "\nإذا ما قدرتش تحوّل عبر بريدي موب، تواصل معنا هنا على واتساب نعطيك رقم الحساب البريدي الجاري (CCP).\nمهلة الدفع: " + cfg.grace_days + " أيام (حتى " + deadline + ")، وبعدها يتوقف حسابك مؤقتاً حتى الدفع.\nبعد التحويل أرسل لنا وصل الدفع هنا على واتساب. — فريق *كاميوني*";
    }
    async function sendCommissionRequest(db, driver) {
      const cfg = commissionSettings(db);
      const due = pendingCommissionTotal(db, driver.id);
      if (!(due >= cfg.threshold_dzd)) return null;
      if (openCommissionRequest(db, driver.id)) return null;
      if (!driver.phone) return null;
      const today = algiersTodayStr();
      const deadline = addDaysYmd(today, cfg.grace_days);
      let sent = false; let err = "";
      try { await sendWhatsAppText(toIntlPhone(driver.phone), commissionRequestText(db, driver, due, cfg, deadline)); sent = true; } catch (e) { err = String((e && e.meta && e.meta.error && e.meta.error.message) || (e && e.message) || "send_failed"); }
      const req = { id: adminNextId(db, "commission_request"), driver_id: driver.id, driver_name: driver.name || "", amount_dzd: due, requested_at: new Date().toISOString(), deadline, status: "requested", suspended_at: null, paid_at: null, paid_via: "", whatsapp_sent: sent, whatsapp_error: err };
      db.commission_requests.push(req);
      adminNotify(db, { title: "مطالبة بعمولة", body: driver.name + " — " + due + " دج (مهلة حتى " + deadline + ")", kind: "commission_request", driver_id: driver.id });
      return req;
    }
    async function runCommissionScan(db) {
      const cfg = commissionSettings(db);
      const today = algiersTodayStr();
      let requested = 0; let suspended = 0; let skipped = 0;
      for (const driver of (db.drivers || [])) {
        if (!driver || !driver.phone) { skipped++; continue; }
        const due = pendingCommissionTotal(db, driver.id);
        const open = openCommissionRequest(db, driver.id);
        if (open) {
          if (!open.whatsapp_sent && due > 0) {
            // The request never reached the driver — retry the send and
            // restart his grace period from the day he actually gets it.
            try {
              const newDeadline = addDaysYmd(today, cfg.grace_days);
              await sendWhatsAppText(toIntlPhone(driver.phone), commissionRequestText(db, driver, due, cfg, newDeadline));
              open.whatsapp_sent = true; open.whatsapp_error = "";
              open.requested_at = new Date().toISOString();
              open.deadline = newDeadline;
              open.amount_dzd = due;
            } catch (e) { open.whatsapp_error = String((e && e.meta && e.meta.error && e.meta.error.message) || (e && e.message) || "send_failed"); }
          }
          // Past the grace deadline with the balance still unpaid and
          // the request actually delivered: suspend automatically.
          if (open.status === "requested" && open.whatsapp_sent && today > open.deadline && due > 0) {
            if (driver.status !== "blocked") {
              if (driver.status !== "suspended") {
                driver.status = "suspended";
                const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
                try { await sendWhatsAppText(toIntlPhone(driver.phone), "مرحباً " + firstName + "،\nانتهت مهلة دفع عمولة المنصة (" + open.amount_dzd + " دج) دون تحويل، فتم توقيف حسابك مؤقتاً.\nحوّل المبلغ وأرسل وصل الدفع هنا ليُعاد فتح حسابك فور التأكد. — فريق *كاميوني*"); } catch (e) { console.error("Commission suspension WhatsApp failed:", e.message); }
              }
              open.status = "suspended";
              open.suspended_at = new Date().toISOString();
              adminNotify(db, { title: "توقيف مؤقت — عمولة", body: driver.name + " — انتهت مهلة " + open.amount_dzd + " دج دون دفع", kind: "commission_suspended", driver_id: driver.id });
              suspended++;
            }
          }
          continue;
        }
        if (due >= cfg.threshold_dzd) {
          const req = await sendCommissionRequest(db, driver);
          if (req) requested++;
        }
      }
      return { requested, suspended, skipped };
    }

    // ---- payments & invoices (Muse) ----
    if (req.method === "GET" && adminPath === "/payments") {
      const payments = [...(db.payments || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      const sum = (kind, status) => payments.filter((p) => p.kind === kind && (!status || p.status === status)).reduce((t, p) => t + (Number(p.amount_dzd) || 0), 0);
      const duesMap = {};
      for (const p of payments) {
        if (p.kind !== "driver_payout" || !p.driver_id) continue;
        const d = db.drivers.find((x) => x.id === p.driver_id);
        const e = duesMap[p.driver_id] || { driver_id: p.driver_id, driver_name: d ? d.name : "", due: 0, paid: 0 };
        if (p.status === "paid") e.paid += Number(p.amount_dzd) || 0;
        else e.due += Number(p.amount_dzd) || 0;
        duesMap[p.driver_id] = e;
      }
      return sendJson(res, 200, { ok: true, payments, totals: { customer_payments: sum("customer_payment"), platform_commissions: sum("platform_commission"), driver_payouts: sum("driver_payout"), driver_payouts_paid: sum("driver_payout", "paid"), driver_payouts_pending: sum("driver_payout", "pending") }, driver_dues: Object.values(duesMap) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/payments") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const kind = String(body.kind || "");
      const amount = Number(body.amount_dzd);
      if (!["customer_payment", "platform_commission", "driver_payout"].includes(kind) || !(amount > 0)) {
        return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      }
      const p = { id: adminNextId(db, "payment"), order_id: body.order_id ? Number(body.order_id) : null, driver_id: body.driver_id ? Number(body.driver_id) : null, kind, amount_dzd: amount, status: body.status === "paid" ? "paid" : "pending", note: String(body.note || "").trim(), created_at: new Date().toISOString() };
      db.payments.push(p);
      adminDbSave();
      return sendJson(res, 200, { ok: true, payment: p }, origin || "*");
    }
    // ---- Commission collection settings & requests ----
    if (req.method === "GET" && adminPath === "/commission-settings") {
      return sendJson(res, 200, { ok: true, settings: commissionSettings(db) }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/commission-settings") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const s = db.app_settings || {};
      if (body.threshold_dzd !== undefined) { const v = Number(body.threshold_dzd); if (Number.isFinite(v) && v > 0) s.commission_threshold_dzd = v; }
      if (body.grace_days !== undefined) { const v = Number(body.grace_days); if (Number.isFinite(v) && v >= 0) s.commission_grace_days = Math.floor(v); }
      if (body.baridimob !== undefined) s.commission_baridimob = String(body.baridimob || "").trim();
      if (body.ccp !== undefined) s.commission_ccp = String(body.ccp || "").trim();
      db.app_settings = s;
      adminDbSave();
      return sendJson(res, 200, { ok: true, settings: commissionSettings(db) }, origin || "*");
    }
    if (req.method === "GET" && adminPath === "/commission-requests") {
      const list = [...(db.commission_requests || [])].sort((a, b) => (a.requested_at < b.requested_at ? 1 : -1)).map((r) => ({ ...r, pending_dzd: pendingCommissionTotal(db, r.driver_id) }));
      return sendJson(res, 200, { ok: true, requests: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/scan-commission") {
      const result = await runCommissionScan(db);
      adminDbSave();
      return sendJson(res, 200, { ok: true, ...result }, origin || "*");
    }
    const confirmMatch = adminPath.match(/^\/commission-requests\/(\d+)\/confirm$/);
    if (req.method === "POST" && confirmMatch) {
      const reqRow = (db.commission_requests || []).find((r) => r.id === Number(confirmMatch[1]));
      if (!reqRow) return sendJson(res, 404, { ok: false, error: "request_not_found" }, origin || "*");
      if (reqRow.status === "paid") return sendJson(res, 200, { ok: true, request: reqRow, paid_dzd: 0, already_paid: true }, origin || "*");
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const method = String(body.method || "").trim();
      if (!["bank", "ccp", "baridimob", "edahabia"].includes(method)) return sendJson(res, 400, { ok: false, error: "invalid_method" }, origin || "*");
      // Pay the oldest pending platform commissions until the requested
      // amount is covered (newer commissions stay pending for the next
      // request). Reopen the account only if THIS request suspended it.
      const wasSuspended = reqRow.status === "suspended";
      let remaining = Number(reqRow.amount_dzd) || 0;
      let paid = 0;
      for (const p of [...(db.payments || [])].sort((a, b) => a.id - b.id)) {
        if (remaining <= 0) break;
        if (p.kind !== "platform_commission" || p.driver_id !== reqRow.driver_id || p.status === "paid") continue;
        p.status = "paid";
        paid += Number(p.amount_dzd) || 0;
        remaining -= Number(p.amount_dzd) || 0;
      }
      reqRow.status = "paid";
      reqRow.paid_at = new Date().toISOString();
      reqRow.paid_via = method;
      const driver = db.drivers.find((d) => d.id === reqRow.driver_id);
      if (driver && wasSuspended && driver.status === "suspended") driver.status = "available";
      if (driver && driver.phone) {
        const firstName = String(driver.name || "").split(/\s+/)[0] || driver.name;
        try { await sendWhatsAppText(toIntlPhone(driver.phone), "مرحباً " + firstName + "،\nتم التأكد من دفع عمولة المنصة (" + paid + " دج) وأُعيد فتح حسابك — تصلك الطلبات من جديد. شكراً لك. — فريق *كاميوني*"); } catch (e) { console.error("Commission reopen WhatsApp failed:", e.message); }
      }
      adminNotify(db, { title: "دفع عمولة مؤكد", body: (driver ? driver.name : "سائق") + " — " + paid + " دج (" + method + ")", kind: "commission_paid", driver_id: reqRow.driver_id });
      adminDbSave();
      return sendJson(res, 200, { ok: true, request: reqRow, paid_dzd: paid }, origin || "*");
    }
    const paymentIdMatch = adminPath.match(/^\/payments\/(\d+)(\/status)?$/);
    if (paymentIdMatch) {
      const p = (db.payments || []).find((x) => x.id === Number(paymentIdMatch[1]));
      if (!p) return sendJson(res, 404, { ok: false, error: "payment_not_found" }, origin || "*");
      if (req.method === "POST" && paymentIdMatch[2] === "/status") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (!["pending", "paid"].includes(body.status)) return sendJson(res, 400, { ok: false, error: "invalid_status" }, origin || "*");
        p.status = body.status;
        adminDbSave();
        return sendJson(res, 200, { ok: true, payment: p }, origin || "*");
      }
      if (req.method === "DELETE" && !paymentIdMatch[2]) {
        db.payments = db.payments.filter((x) => x.id !== p.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    // ---- ratings + rating requests (Muse) ----
    if (req.method === "GET" && adminPath === "/ratings") {
      const ratings = [...(db.ratings || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).map((r) => {
        const d = r.driver_id ? db.drivers.find((x) => x.id === r.driver_id) : null;
        const c = r.customer_id ? db.customers.find((x) => x.id === r.customer_id) : null;
        return { ...r, driver_name: d ? d.name : "", customer_name: c ? c.name : "" };
      });
      const avg = (target, key) => {
        const map = {};
        for (const r of db.ratings || []) {
          if (r.target !== target || !r[key]) continue;
          const e = map[r[key]] || { sum: 0, count: 0 };
          e.sum += Number(r.stars) || 0; e.count += 1;
          map[r[key]] = e;
        }
        return Object.entries(map).map(([id, e]) => {
          const d = key === "driver_id" ? db.drivers.find((x) => x.id === Number(id)) : db.customers.find((x) => x.id === Number(id));
          return { [key]: Number(id), name: d ? d.name : "", avg: Math.round((e.sum / e.count) * 10) / 10, count: e.count };
        }).sort((a, b) => b.count - a.count);
      };
      return sendJson(res, 200, { ok: true, ratings, driver_averages: avg("driver", "driver_id"), customer_averages: avg("customer", "customer_id") }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/ratings") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const target = String(body.target || "");
      const stars = Number(body.stars);
      if (!["driver", "customer"].includes(target) || !(stars >= 1 && stars <= 5)) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const r = { id: adminNextId(db, "rating"), target, driver_id: body.driver_id ? Number(body.driver_id) : null, customer_id: body.customer_id ? Number(body.customer_id) : null, order_id: body.order_id ? Number(body.order_id) : null, stars, comment: String(body.comment || "").trim(), created_at: new Date().toISOString() };
      if (target === "driver" && !r.driver_id) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      if (target === "customer" && !r.customer_id) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      db.ratings.push(r);
      adminDbSave();
      return sendJson(res, 200, { ok: true, rating: r }, origin || "*");
    }
    const ratingIdMatch = adminPath.match(/^\/ratings\/(\d+)$/);
    if (req.method === "DELETE" && ratingIdMatch) {
      db.ratings = (db.ratings || []).filter((r) => r.id !== Number(ratingIdMatch[1]));
      adminDbSave();
      return sendJson(res, 200, { ok: true }, origin || "*");
    }
    if (req.method === "GET" && adminPath === "/rating-requests") {
      const list = [...(db.rating_requests || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, requests: list }, origin || "*");
    }
    const ratingReqMatch = adminPath.match(/^\/rating-requests\/(\d+)\/(send-now|mark-sent)$/);
    if (req.method === "POST" && ratingReqMatch) {
      const r = (db.rating_requests || []).find((x) => x.id === Number(ratingReqMatch[1]));
      if (!r) return sendJson(res, 404, { ok: false, error: "request_not_found" }, origin || "*");
      if (ratingReqMatch[2] === "mark-sent") {
        r.sent_at = new Date().toISOString();
        r.sent_via = "manual";
        r.send_error = "";
        adminDbSave();
        return sendJson(res, 200, { ok: true, request: r }, origin || "*");
      }
      const s = await adminSendOne(db, r.phone, r.body, null);
      r.send_attempts = (r.send_attempts || 0) + 1;
      if (s.sentVia) { r.sent_at = new Date().toISOString(); r.sent_via = s.sentVia; r.send_error = ""; }
      else r.send_error = s.error || "send_failed";
      adminDbSave();
      return sendJson(res, 200, { ok: true, sent: !!s.sentVia, error: s.error, request: r }, origin || "*");
    }

    // ---- support & disputes / tickets (Muse) ----
    if (req.method === "GET" && adminPath === "/tickets") {
      let list = [...(db.tickets || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      const st = url.searchParams.get("status"), src2 = url.searchParams.get("source"), q = (url.searchParams.get("search") || "").trim();
      if (st) list = list.filter((t) => t.status === st);
      if (src2) list = list.filter((t) => t.source === src2);
      if (q) list = list.filter((t) => String(t.name || "").includes(q) || String(t.phone || "").includes(q) || String(t.subject || "").includes(q));
      return sendJson(res, 200, { ok: true, tickets: list }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/tickets") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const source = String(body.source || "");
      const name = String(body.name || "").trim();
      const subject = String(body.subject || "").trim();
      if (!["customer", "driver"].includes(source) || !name || !subject) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      const phone = body.phone ? normalizeLocalPhone(body.phone) : "";
      if (body.phone && !phone) return sendJson(res, 400, { ok: false, error: "invalid_phone" }, origin || "*");
      const t = { id: adminNextId(db, "ticket"), source, name, phone: phone || "", order_id: body.order_id ? Number(body.order_id) : null, subject, message: String(body.message || "").trim(), status: "open", priority: ["normal", "high", "urgent"].includes(body.priority) ? body.priority : "normal", category: ["delay", "goods_damage", "price_dispute", "driver_conduct", "payment", "app_issue", "other"].includes(body.category) ? body.category : "other", resolution_note: "", created_at: new Date().toISOString() };
      db.tickets.push(t);
      adminDbSave();
      return sendJson(res, 200, { ok: true, ticket: t }, origin || "*");
    }
    const ticketIdMatch = adminPath.match(/^\/tickets\/(\d+)$/);
    if (ticketIdMatch) {
      const t = (db.tickets || []).find((x) => x.id === Number(ticketIdMatch[1]));
      if (!t) return sendJson(res, 404, { ok: false, error: "ticket_not_found" }, origin || "*");
      if (req.method === "PATCH") {
        let body;
        try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
        if (body.status !== undefined && ["open", "in_progress", "resolved", "closed"].includes(body.status)) t.status = body.status;
        if (body.priority !== undefined && ["normal", "high", "urgent"].includes(body.priority)) t.priority = body.priority;
        if (body.category !== undefined) t.category = String(body.category);
        if (body.resolution_note !== undefined) t.resolution_note = String(body.resolution_note);
        if (body.subject !== undefined) t.subject = String(body.subject);
        if (body.message !== undefined) t.message = String(body.message);
        adminDbSave();
        return sendJson(res, 200, { ok: true, ticket: t }, origin || "*");
      }
      if (req.method === "DELETE") {
        db.tickets = db.tickets.filter((x) => x.id !== t.id);
        adminDbSave();
        return sendJson(res, 200, { ok: true }, origin || "*");
      }
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, origin || "*");
    }

    // ---- wilayas: add a wilaya (Muse addWilayaSetting) ----
    if (req.method === "POST" && adminPath === "/wilayas/add") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const wilaya = String(body.wilaya || "").trim();
      if (!wilaya) return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
      let setting = (db.wilaya_settings || []).find((s) => s.wilaya === wilaya);
      if (!setting) {
        setting = { wilaya, registration_open: true, requests_open: true };
        db.wilaya_settings.push(setting);
        adminDbSave();
      }
      return sendJson(res, 200, { ok: true, setting }, origin || "*");
    }

    // ---- documents: delete + AI expiry read ----
    const docDeleteMatch = adminPath.match(/^\/documents\/(\d+)$/);
    if (req.method === "DELETE" && docDeleteMatch) {
      const doc = (db.documents || []).find((d) => d.id === Number(docDeleteMatch[1]));
      if (!doc) return sendJson(res, 404, { ok: false, error: "document_not_found" }, origin || "*");
      db.documents = db.documents.filter((d) => d.id !== doc.id);
      adminDeleteDocFile(db, doc);
      adminDbSave();
      return sendJson(res, 200, { ok: true }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/read-expiry") {
      let body;
      try { body = await readJsonBodyLarge(req, 12 * 1024 * 1024); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const found = await readExpiryViaGemini(db, String(body.doc_type || ""), String(body.mime_type || ""), String(body.data_base64 || ""));
      return sendJson(res, 200, { ok: true, expires_at: found, found: found !== "" }, origin || "*");
    }

    // ---- document-expiry reminders (two-stage, Muse) ----
    function reminderStageFor(daysLeft) {
      if (daysLeft <= 2) return 2;
      if (daysLeft <= 7) return 1;
      return null;
    }
    if (req.method === "GET" && adminPath === "/document-reminders") {
      const list = [...(db.document_reminders || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, reminders: list }, origin || "*");
    }
    // Shared by the manual POST /scan-document-reminders route and the
    // daily auto-scan scheduler (setupAutoScans) — same logic, same results.
    async function runDocumentReminderScan(db) {
      const today = algiersTodayStr();
      const latest = new Map();
      for (const row of [...(db.documents || [])].sort((a, b) => b.id - a.id)) {
        const key = `${row.driver_id}:${row.doc_type}`;
        if (!latest.has(key)) latest.set(key, row);
      }
      const groups = new Map();
      const expiringDrivers = new Set();
      for (const row of latest.values()) {
        if (row.status === "rejected") continue;
        if (!EXPIRING_DOC_TYPES.includes(row.doc_type)) continue;
        if (!row.expires_at) continue;
        const daysLeft = daysBetweenYmd(today, row.expires_at);
        const stage = reminderStageFor(daysLeft);
        if (stage == null) continue;
        expiringDrivers.add(row.driver_id);
        const key = `${row.driver_id}|${stage}`;
        const g = groups.get(key) || { driver_id: row.driver_id, stage, docs: [] };
        g.docs.push({ document_id: row.id, doc_type: row.doc_type, expires_at: row.expires_at, days_left: daysLeft });
        groups.set(key, g);
      }
      const covered = new Set(), unsentByKey = new Map();
      for (const r of db.document_reminders || []) {
        const pairs = (r.docs || []).map((d) => `${d.document_id}:${d.expires_at}`).sort();
        const k = `${r.driver_id}|${r.stage}|${pairs.join(",")}`;
        covered.add(k);
        if (!r.sent_at && !unsentByKey.has(k)) unsentByKey.set(k, r);
      }
      let created = 0;
      for (const g of groups.values()) {
        const driver = db.drivers.find((d) => d.id === g.driver_id);
        if (!driver) continue;
        const sorted = [...g.docs].sort((a, b) => a.days_left - b.days_left);
        const key = `${g.driver_id}|${g.stage}|${sorted.map((d) => `${d.document_id}:${d.expires_at}`).sort().join(",")}`;
        if (covered.has(key)) {
          const ex = unsentByKey.get(key);
          if (ex) ex.body = expiryReminderBody(driver.name, sorted, g.stage);
          continue;
        }
        const rem = { id: adminNextId(db, "document_reminder"), driver_id: driver.id, driver_name: driver.name, phone: driver.phone, stage: g.stage, docs: sorted, body: expiryReminderBody(driver.name, sorted, g.stage), sent_via: "", send_error: "", send_attempts: 0, created_at: new Date().toISOString(), sent_at: null };
        db.document_reminders.push(rem);
        created += 1;
        adminNotify(db, { title: "وثائق تقترب من الانتهاء", body: `${driver.name} — ${sorted.map((d) => (ADMIN_DOC_TYPE_LABELS[d.doc_type] || d.doc_type) + " تنتهي في " + d.expires_at).join("، ")}`, kind: "document_expiry", driver_id: driver.id });
      }
      // No automatic sending (owner rule, 2026-12-16: no message reaches
      // anyone except Muse's approved sends). Reminders are created and
      // surfaced in the dashboard only; sending happens solely through
      // the operator's explicit send-now action.
      const sentAuto = 0, sendFailed = 0;
      adminDbSave();
      return { expiring_drivers: expiringDrivers.size, reminders_created: created, pending_reminders: (db.document_reminders || []).filter((r) => !r.sent_at).length, sent_auto: sentAuto, send_failed: sendFailed, whatsapp_configured: true };
    }
    if (req.method === "POST" && adminPath === "/scan-document-reminders") {
      const result = await runDocumentReminderScan(db);
      return sendJson(res, 200, { ok: true, ...result }, origin || "*");
    }
    const docRemMatch = adminPath.match(/^\/document-reminders\/(\d+)\/(send-now|mark-sent)$/);
    if (req.method === "POST" && docRemMatch) {
      const r = (db.document_reminders || []).find((x) => x.id === Number(docRemMatch[1]));
      if (!r) return sendJson(res, 404, { ok: false, error: "reminder_not_found" }, origin || "*");
      if (docRemMatch[2] === "mark-sent") {
        r.sent_at = new Date().toISOString(); r.sent_via = "manual"; r.send_error = "";
        adminDbSave();
        return sendJson(res, 200, { ok: true, reminder: r }, origin || "*");
      }
      const s = await adminSendOne(db, r.phone, r.body, null);
      r.send_attempts = (r.send_attempts || 0) + 1;
      if (s.sentVia) { r.sent_at = new Date().toISOString(); r.sent_via = s.sentVia; r.send_error = ""; }
      else r.send_error = s.error || "send_failed";
      adminDbSave();
      return sendJson(res, 200, { ok: true, sent: !!s.sentVia, error: s.error, reminder: r }, origin || "*");
    }

    // ---- oil-change reminders (two-stage, Muse) ----
    if (req.method === "GET" && adminPath === "/oil-reminders") {
      const list = [...(db.oil_reminders || [])].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return sendJson(res, 200, { ok: true, reminders: list }, origin || "*");
    }
    // Shared by the manual POST /scan-oil-reminders route and the daily
    // auto-scan scheduler (setupAutoScans) — same logic, same results.
    async function runOilReminderScan(db) {
      const today = algiersTodayStr();
      let created = 0;
      for (const v of db.vehicles || []) {
        if (!v.next_oil_change_date || !v.driver_id) continue;
        const driver = db.drivers.find((d) => d.id === v.driver_id);
        if (!driver) continue;
        const daysLeft = daysBetweenYmd(today, v.next_oil_change_date);
        const stage = reminderStageFor(daysLeft);
        if (stage == null) continue;
        let remainingKm = null;
        if (v.oil_interval_km != null && v.last_oil_odometer_km != null && v.current_odometer_km != null) {
          remainingKm = Math.round(v.oil_interval_km - (v.current_odometer_km - v.last_oil_odometer_km));
        }
        const key = `${v.id}|${stage}|${v.next_oil_change_date}`;
        const exists = (db.oil_reminders || []).some((r) => `${r.vehicle_id}|${r.stage}|${r.next_change_date}` === key);
        if (exists) continue;
        const rem = { id: adminNextId(db, "oil_reminder"), vehicle_id: v.id, driver_id: driver.id, driver_name: driver.name, phone: driver.phone, vehicle_name: v.name, stage, next_change_date: v.next_oil_change_date, days_left: daysLeft, remaining_km: remainingKm, body: oilReminderBody({ driver_name: driver.name, vehicle_name: v.name, next_change_date: v.next_oil_change_date, days_left: daysLeft, remaining_km: remainingKm, stage }), sent_via: "", send_error: "", send_attempts: 0, created_at: new Date().toISOString(), sent_at: null };
        db.oil_reminders.push(rem);
        created += 1;
      }
      // No automatic sending (owner rule, 2026-12-16): reminders are
      // created for the dashboard only; sending happens solely through
      // the operator's explicit send-now action.
      const sentAuto = 0, sendFailed = 0;
      adminDbSave();
      return { reminders_created: created, pending_reminders: (db.oil_reminders || []).filter((r) => !r.sent_at).length, sent_auto: sentAuto, send_failed: sendFailed };
    }
    if (req.method === "POST" && adminPath === "/scan-oil-reminders") {
      const result = await runOilReminderScan(db);
      return sendJson(res, 200, { ok: true, ...result }, origin || "*");
    }
    const oilRemMatch = adminPath.match(/^\/oil-reminders\/(\d+)\/(send-now|mark-sent)$/);
    if (req.method === "POST" && oilRemMatch) {
      const r = (db.oil_reminders || []).find((x) => x.id === Number(oilRemMatch[1]));
      if (!r) return sendJson(res, 404, { ok: false, error: "reminder_not_found" }, origin || "*");
      if (oilRemMatch[2] === "mark-sent") {
        r.sent_at = new Date().toISOString(); r.sent_via = "manual"; r.send_error = "";
        adminDbSave();
        return sendJson(res, 200, { ok: true, reminder: r }, origin || "*");
      }
      const s = await adminSendOne(db, r.phone, r.body, null);
      r.send_attempts = (r.send_attempts || 0) + 1;
      if (s.sentVia) { r.sent_at = new Date().toISOString(); r.sent_via = s.sentVia; r.send_error = ""; }
      else r.send_error = s.error || "send_failed";
      adminDbSave();
      return sendJson(res, 200, { ok: true, sent: !!s.sentVia, error: s.error, reminder: r }, origin || "*");
    }

    // ---- bulk driver import from pasted contacts text (Muse) ----
    if (req.method === "POST" && adminPath === "/import-drivers") {
      let body;
      try { body = await readJsonBodyLarge(req, 1024 * 1024); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const text = String(body.text || "");
      let imported = 0, skipped = 0, invalid = 0;
      const added = [];
      for (const rawLine of text.split(/\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const phone = normalizeLocalPhone(line);
        if (!phone) { invalid += 1; continue; }
        const name = line.replace(/[+]?[\d\s\-().]{7,}/g, "").replace(/[,;|]/g, " ").trim() || "سائق";
        if ((db.drivers || []).some((d) => d.phone === phone)) { skipped += 1; continue; }
        const driver = { id: adminNextId(db, "driver"), name, phone, wilaya: "", commune: "", vehicle_type: "", status: "suspended", referral_code: genReferralCode(db), referred_by_id: null, referred_by_name: null, free_months_total: 0, free_months_until: "", notes: "مستورد من ملف أرقام", created_at: new Date().toISOString(), photo_source: null };
        db.drivers.push(driver);
        added.push(driver);
        imported += 1;
        adminNotify(db, { title: "سائق جديد سجّل", body: `${name} — (${phone})`, kind: "new_driver", driver_id: driver.id });
      }
      adminDbSave();
      return sendJson(res, 200, { ok: true, imported, skipped_existing: skipped, invalid, drivers: added }, origin || "*");
    }
    if (req.method === "GET" && adminPath === "/last-import") {
      return sendJson(res, 200, { ok: true, last_import: db.last_registration_import || null }, origin || "*");
    }

    // ---- WhatsApp server link + Gemini key (Settings, Muse v22+) ----
    if (req.method === "GET" && adminPath === "/whatsapp-link-settings") {
      const s = db.app_settings || {};
      return sendJson(res, 200, { ok: true, server_url: s.whatsapp_server_url || "", admin_key_set: !!(s.whatsapp_admin_key || ""), gemini_key_set: !!(s.gemini_api_key || ""), whatsapp_configured: !!(s.whatsapp_server_url || ""), road_auto_publish: s.road_auto_publish !== false }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/whatsapp-link-settings") {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*"); }
      const s = db.app_settings || {};
      if (body.server_url !== undefined) s.whatsapp_server_url = String(body.server_url || "").trim().replace(/\/$/, "");
      if (body.admin_key !== undefined && String(body.admin_key || "").trim()) s.whatsapp_admin_key = String(body.admin_key).trim();
      if (body.gemini_api_key !== undefined) s.gemini_api_key = String(body.gemini_api_key || "").trim();
      // Road Assistant «النشر التلقائي» toggle (parity #9): persisted in
      // app_settings under the same key the client uses. Absent = true.
      if (body.road_auto_publish !== undefined) s.road_auto_publish = body.road_auto_publish === true || body.road_auto_publish === "true";
      db.app_settings = s;
      adminDbSave();
      return sendJson(res, 200, { ok: true, server_url: s.whatsapp_server_url || "", admin_key_set: !!(s.whatsapp_admin_key || ""), gemini_key_set: !!(s.gemini_api_key || ""), whatsapp_configured: !!(s.whatsapp_server_url || ""), road_auto_publish: s.road_auto_publish !== false }, origin || "*");
    }
    if (req.method === "POST" && adminPath === "/test-whatsapp-link") {
      const s = db.app_settings || {};
      const base = (s.whatsapp_server_url || "").trim();
      if (!base) return sendJson(res, 200, { ok: false, error: "no_server_url" }, origin || "*");
      let healthOk = false, keyOk = false, detail = "";
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 8000);
        const r = await fetch(base + "/api/health", { signal: ctl.signal });
        clearTimeout(t);
        healthOk = r.ok;
        detail = "HTTP " + r.status;
      } catch (e) { detail = String(e.message || "unreachable"); }
      if (healthOk && s.whatsapp_admin_key) {
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), 8000);
          const r = await fetch(base + "/api/admin/overview", { headers: { "x-admin-key": s.whatsapp_admin_key }, signal: ctl.signal });
          clearTimeout(t);
          keyOk = r.ok;
        } catch { keyOk = false; }
      }
      return sendJson(res, 200, { ok: healthOk, health_ok: healthOk, key_ok: keyOk, detail }, origin || "*");
    }

    // ---- notifications backfill (new drivers of the last 7 days) ----
    if (req.method === "POST" && adminPath === "/notifications/backfill") {
      const now = Date.now();
      let created = 0;
      for (const d of db.drivers || []) {
        const t = Date.parse(d.created_at || "");
        if (!Number.isFinite(t) || now - t >= 7 * 24 * 3600 * 1000) continue;
        if (d.status !== "suspended") continue;
        if ((db.notifications || []).some((n) => n.kind === "new_driver" && n.driver_id === d.id)) continue;
        adminNotify(db, { title: "سائق جديد سجّل", body: `${d.name} — ${d.wilaya} — ${d.vehicle_type} (${d.phone})`, kind: "new_driver", driver_id: d.id });
        created += 1;
      }
      if (created) adminDbSave();
      return sendJson(res, 200, { ok: true, created }, origin || "*");
    }
    // Deleted-driver archive (safety net — read-only).
    if (req.method === "GET" && adminPath === "/deleted") {
      return sendJson(res, 200, { ok: true, deleted: db.deleted_archive || [] }, origin || "*");
    }

    return sendJson(res, 404, { ok: false, error: "admin_not_found" }, origin || "*");
  }

  // ---- public customer order (website "طلب جديد") ----
  // POST /api/orders { customer_phone, shipment_type, from_wilaya,
  //   to_wilaya, ... } -> { ok: true, order }. No admin key, and no
  // client-side flag is trusted: the ONLY gate is a WhatsApp code this
  // server verified for the same phone in the last 15 minutes (see
  // verifiedPhones above). Same order shape/validation as the admin
  // POST /api/admin/orders, status "new". Rate-limited to 5 orders per
  // phone per hour. The website form collects no customer name, so
  // customer_name falls back to the customer's own phone number — the
  // only identifier he gave — never an invented name.
  // NOTE: this lives AFTER the admin block on purpose — adminDbLoad()
  // reads `let adminDb`, which is only initialised once the request
  // handler reaches the admin declarations above; a route placed before
  // them would crash on the temporal dead zone.
  if (req.method === "POST" && url.pathname === "/api/orders") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "bad_request" }, origin || "*");
    }
    const phoneIntl = normalizePhone(body.customer_phone);
    const phone = phoneIntl ? normalizeLocalPhone(phoneIntl) : null;
    const fromWilaya = String(body.from_wilaya || "").trim();
    const toWilaya = String(body.to_wilaya || "").trim();
    const shipmentType = String(body.shipment_type || "").trim();
    if (!phone || !fromWilaya || !toWilaya || !shipmentType) {
      return sendJson(res, 400, { ok: false, error: "invalid_input" }, origin || "*");
    }
    const verifiedAt = verifiedPhones.get(phoneIntl);
    if (!verifiedAt || Date.now() - verifiedAt > ORDER_VERIFIED_TTL_MS) {
      return sendJson(res, 403, { ok: false, error: "not_verified" }, origin || "*");
    }
    const nowMs = Date.now();
    const recentSends = (publicOrderSends.get(phoneIntl) || []).filter((t) => nowMs - t < 60 * 60 * 1000);
    if (recentSends.length >= MAX_PUBLIC_ORDERS_PER_HOUR) {
      return sendJson(res, 429, { ok: false, error: "too_many_requests" }, origin || "*");
    }
    const db = adminDbLoad();
    if (!db) {
      return sendJson(res, 503, { ok: false, error: "admin_not_seeded" }, origin || "*");
    }
    const customerName = String(body.customer_name || "").trim() || phone;
    const now = new Date().toISOString();
    const order = {
      id: adminNextId(db, "order"), customer_name: customerName, customer_phone: phone,
      shipment_type: shipmentType, vehicle_type: String(body.vehicle_type || "").trim(),
      from_wilaya: fromWilaya, from_commune: String(body.from_commune || "").trim(),
      to_wilaya: toWilaya, to_commune: String(body.to_commune || "").trim(),
      goods_description: String(body.goods_description || "").trim(),
      weight_kg: body.weight_kg == null || body.weight_kg === "" ? null : Number(body.weight_kg),
      schedule_type: body.schedule_type === "later" ? "later" : "now",
      scheduled_date: String(body.scheduled_date || "").trim(),
      time_slot: String(body.time_slot || "").trim(),
      helpers_needed: Number(body.helpers_needed) || 0,
      status: "new", driver_id: null, price_dzd: null,
      delivery_code: String(1000 + Math.floor(Math.random() * 9000)),
      notes: String(body.notes || "").trim(), created_at: now, updated_at: now,
    };
    db.orders.push(order);
    adminDbSave();
    recentSends.push(nowMs);
    publicOrderSends.set(phoneIntl, recentSends);
    console.log(`Public order ${order.id} created for ${phone} (${shipmentType} ${fromWilaya} -> ${toWilaya})`);
    return sendJson(res, 200, { ok: true, order: orderPublic(db, order) }, origin || "*");
  }


  // ---- public popup offer (read-only; website/app popup) ----
  // Returns only the image that is enabled and inside its display
  // window right now, or null. No other dashboard data is exposed.
  if (req.method === "GET" && (url.pathname === "/api/popup-offer" || url.pathname === "/api/popup-offer/image")) {
    const pdb = adminDbLoad();
    const live = pdb ? (ensureAdminCollections(pdb), popupOfferLive(pdb, Date.now())) : null;
    if (url.pathname === "/api/popup-offer") {
      return sendJson(res, 200, { ok: true, popup: live ? { id: live.id, image_url: "/api/popup-offer/image", starts_at: live.starts_at, ends_at: live.ends_at } : null }, origin || "*");
    }
    const p = live && live.image_file ? path.join(ADMIN_DIR, "popup-offers", path.basename(live.image_file)) : null;
    if (!p || !fs.existsSync(p)) return sendJson(res, 404, { ok: false, error: "no_active_popup" }, origin || "*");
    const data = fs.readFileSync(p);
    const headers = { "Content-Type": live.image_mime || "image/jpeg", "Content-Length": data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (origin) headers["Access-Control-Allow-Origin"] = origin;
    res.writeHead(200, headers);
    return res.end(data);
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
  for (const [phone, at] of verifiedPhones) {
    if (now - at > ORDER_VERIFIED_TTL_MS) verifiedPhones.delete(phone);
  }
  for (const [phone, list] of publicOrderSends) {
    const kept = list.filter((t) => now - t < 60 * 60 * 1000);
    if (kept.length) publicOrderSends.set(phone, kept);
    else publicOrderSends.delete(phone);
  }
}, 5 * 60 * 1000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Camioni WhatsApp verification server on port ${PORT} (mock=${MOCK_SEND})`);
});
