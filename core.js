// ================= 5. APPOS CORE =================
// Storage, accounts, projects with version history, AI agents, AI builder and code checks.

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const AI_PER_DAY = Number(process.env.AI_PER_DAY || 80);
const SIGNUP_CODE = process.env.SIGNUP_CODE || "";

// ---- 5a. Storage: Upstash Redis over HTTPS (free tier). Without it, data lives in memory and is lost on restart.
const KV_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
const KV_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
const memKv = new Map();

async function kv(cmd) {
  if (!KV_URL) {
    if (cmd[0] === "GET") return memKv.has(cmd[1]) ? memKv.get(cmd[1]) : null;
    if (cmd[0] === "SET") { memKv.set(cmd[1], cmd[2]); return "OK"; }
    if (cmd[0] === "DEL") { memKv.delete(cmd[1]); return 1; }
    throw new Error("Unsupported storage command.");
  }
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  let d = {};
  try { d = await r.json(); } catch (e) {}
  if (!r.ok || d.error) throw new Error("Storage error: " + String(d.error || r.status).slice(0, 120));
  return d.result;
}

const db = {
  mode: KV_URL ? "redis" : "memory",
  async get(k) { const v = await kv(["GET", k]); return v === null || v === undefined ? null : JSON.parse(v); },
  async set(k, v) { await kv(["SET", k, JSON.stringify(v)]); },
  async del(k) { await kv(["DEL", k]); },
};

// ---- 5b. Accounts (passwords are hashed with scrypt, never stored as text)
function scryptAsync(pw, salt) {
  return new Promise(function (ok, no) { crypto.scrypt(pw, salt, 32, function (e, k) { if (e) no(e); else ok(k); }); });
}
async function makeHash(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scryptAsync(pw, salt);
  return { salt: salt.toString("hex"), hash: h.toString("hex") };
}
async function verifyPw(pw, rec) {
  const h = await scryptAsync(pw, Buffer.from(rec.salt, "hex"));
  return crypto.timingSafeEqual(h, Buffer.from(rec.hash, "hex"));
}
const DUMMY_PW = { salt: "00".repeat(16), hash: "00".repeat(32) };

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function ipOf(req) {
  return String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "local").split(",")[0].trim();
}
const authFails = new Map();
const regHits = new Map();
function hitLimit(map, key, max) {
  const hour = Math.floor(Date.now() / 3600000), f = map.get(key);
  return !!f && f.hour === hour && f.count >= max;
}
function addHit(map, key) {
  const hour = Math.floor(Date.now() / 3600000), f = map.get(key);
  map.set(key, { hour: hour, count: f && f.hour === hour ? f.count + 1 : 1 });
}

async function passwordLogin(req, b) {
  const email = String(b.email || "").trim().toLowerCase().slice(0, 120);
  const key = ipOf(req) + "|" + email;
  if (hitLimit(authFails, key, 8)) throw new Error("Too many wrong tries. Try again in 1 hour.");
  const rec = await db.get("u:" + email);
  const ok = await verifyPw(String(b.password || "").slice(0, 100), rec || DUMMY_PW);
  if (!rec || !ok) { addHit(authFails, key); throw new Error("Wrong email or password."); }
  return { email: rec.email, name: rec.name };
}

function accountUser(req, res) {
  const u = currentUser(req);
  if (!u) { send(res, 401, { error: "Please log in." }); return null; }
  if (u.open) { send(res, 403, { error: "Open mode cannot save projects. Log in with an account or an access code." }); return null; }
  return u;
}

// ---- 5c. Projects: many files per project, version history, owner checks
function cleanPath(p) {
  p = String(p || "").trim().replace(/^\/+/, "");
  if (!p || p.length > 100 || !/^[A-Za-z0-9._\-\/]+$/.test(p)) return null;
  if (p.indexOf("..") >= 0 || p.indexOf("//") >= 0 || p.endsWith("/") || p.split("/").length > 6) return null;
  return p;
}
function cleanFiles(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { error: "Files must be an object." };
  const out = {}; let bytes = 0, n = 0;
  for (const k of Object.keys(obj)) {
    const p = cleanPath(k);
    if (!p) return { error: "Bad file name: " + String(k).slice(0, 40) };
    if (typeof obj[k] !== "string") return { error: "File content must be text: " + p };
    if (!(p in out)) n++;
    bytes += obj[k].length + p.length;
    out[p] = obj[k];
  }
  if (n > 60) return { error: "A project can have up to 60 files." };
  if (bytes > 700000) return { error: "This project is too big. The limit is about 700 KB of text." };
  return { files: out };
}

const STARTER = {
  "index.html": '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>My app</title>\n<link rel="stylesheet" href="style.css">\n</head>\n<body>\n  <main>\n    <h1>My new app</h1>\n    <p>Edit these files, or ask an AI agent to build something.</p>\n    <button id="hello">Say hello</button>\n    <p id="out"></p>\n  </main>\n  <script src="app.js"></script>\n</body>\n</html>\n',
  "style.css": "body { font-family: system-ui, sans-serif; margin: 0; background: #f4f6f5; color: #18241d; }\nmain { max-width: 560px; margin: 0 auto; padding: 24px 16px; }\nbutton { padding: 12px 18px; border: 0; border-radius: 10px; background: #0b6b4f; color: #fff; font-size: 1rem; cursor: pointer; }\n",
  "app.js": 'document.getElementById("hello").addEventListener("click", function () {\n  document.getElementById("out").textContent = "Hello! Your app is working.";\n});\n',
};

function newId() { return crypto.randomBytes(8).toString("hex"); }
async function getOwned(user, id) {
  if (!/^[a-f0-9]{16}$/.test(String(id || ""))) return null;
  const p = await db.get("p:" + id);
  return p && p.owner === user.email ? p : null;
}
async function saveIndex(user, p) {
  const list = (await db.get("ul:" + user.email)) || [];
  const entry = { id: p.id, name: p.name, updated: p.updated, files: Object.keys(p.files).length };
  const i = list.findIndex(function (x) { return x.id === p.id; });
  if (i >= 0) list[i] = entry; else list.unshift(entry);
  await db.set("ul:" + user.email, list);
}
async function addVersion(p, msg) {
  const n = (p.vn || 0) + 1;
  p.vn = n; p.lastSnap = Date.now();
  const note = String(msg || "").slice(0, 80);
  await db.set("pv:" + p.id + ":" + n, { n: n, ts: Date.now(), msg: note, files: p.files });
  const idx = (await db.get("pvi:" + p.id)) || [];
  idx.unshift({ n: n, ts: Date.now(), msg: note, files: Object.keys(p.files).length });
  while (idx.length > 20) { const old = idx.pop(); await db.del("pv:" + p.id + ":" + old.n); }
  await db.set("pvi:" + p.id, idx);
}
async function logAct(user, text) {
  const arr = (await db.get("ua:" + user.email)) || [];
  arr.unshift({ ts: Date.now(), text: String(text).slice(0, 120) });
  await db.set("ua:" + user.email, arr.slice(0, 20));
}
function publicProject(p) {
  return { id: p.id, name: p.name, files: p.files, rev: p.rev, vn: p.vn || 0, created: p.created, updated: p.updated };
}
function usageToday(email, kind) {
  const u = usage.get(email + ":" + kind);
  return u && u.day === new Date().toISOString().slice(0, 10) ? u.count : 0;
}

// ---- 5d. Code checks (real checks, no AI): JavaScript syntax, JSON, HTML scripts, missing files
function resolveRef(from, href) {
  if (/^([a-z]+:)?\/\//i.test(href) || /^(data:|mailto:|tel:|#)/i.test(href)) return null;
  const dir = from.indexOf("/") >= 0 ? from.slice(0, from.lastIndexOf("/") + 1) : "";
  const raw = (href.charAt(0) === "/" ? href.slice(1) : dir + href).split("?")[0].split("#")[0];
  const parts = [];
  raw.split("/").forEach(function (s) { if (s === "..") parts.pop(); else if (s && s !== ".") parts.push(s); });
  return parts.join("/");
}
function analyze(files) {
  const out = { errors: [], warnings: [], passed: [] };
  Object.keys(files).sort().forEach(function (path) {
    const code = files[path];
    if (/\.(m?js|cjs)$/i.test(path)) {
      if (/^\s*(import|export)\s/m.test(code)) { out.warnings.push(path + ": uses import or export (ES modules), so its syntax was not checked."); return; }
      try { new vm.Script(code, { filename: path }); out.passed.push(path + ": JavaScript syntax is OK"); }
      catch (e) { out.errors.push({ path: path, message: "JavaScript error: " + e.message }); }
      if (/^api\//.test(path) && !/module\.exports|exports\./.test(code)) out.warnings.push(path + ": an api file should export a function with module.exports.");
    } else if (/\.json$/i.test(path)) {
      try { JSON.parse(code); out.passed.push(path + ": valid JSON"); }
      catch (e) { out.errors.push({ path: path, message: "Invalid JSON: " + e.message }); }
    } else if (/\.html?$/i.test(path)) {
      let bad = false;
      syntaxProblems(code).forEach(function (m) { bad = true; out.errors.push({ path: path, message: m }); });
      const re = /<(?:script|link)\b[^>]*?(?:src|href)=["']([^"']+)["']/gi;
      let m;
      while ((m = re.exec(code))) {
        const target = resolveRef(path, m[1]);
        if (target && !(target in files)) out.warnings.push(path + " points to a file that does not exist: " + target);
      }
      if (!bad) out.passed.push(path + ": page and its scripts look OK");
    }
  });
  return out;
}

// ---- 5e. The AI agents (all use the same Groq key, each has its own job)
const AGENTS = {
  frontend: { title: "Frontend Agent", system: "You are the APPOS Frontend Agent. You build and edit user interfaces with HTML, CSS and JavaScript: responsive, mobile first, accessible, clear labels, helpful empty states and error messages. Prefer plain HTML, CSS and JavaScript that runs with no build step." },
  backend: { title: "Backend Agent", system: "You are the APPOS Backend Agent. You write backend code as Vercel Node.js serverless functions in the api/ folder (each file does module.exports = async function (req, res) { ... }), plus database access, user accounts, permissions, and the fetch calls that connect the frontend to the backend. Never put secret keys in code. Read them from process.env and list them in .env.example." },
  integration: { title: "API and Integration Agent", system: "You are the APPOS API and Integration Agent. You connect apps to third-party services: API calls, API-key and OAuth code, webhook handlers and connection tests. Never invent API endpoints, credentials or abilities that a provider might not have. If you are not sure that a provider offers a public API for something, say so plainly and suggest the official workflow instead. Keep secrets on the server, in environment variables." },
  debugger: { title: "Debugger and Testing Agent", system: "You are the APPOS Debugger and Testing Agent. You find and fix errors in frontend and backend code. You are told the results of automatic checks. Explain what is wrong in plain words, fix it with the smallest change, and say clearly what you could not verify. Never claim code was run or tested unless you were told so." },
  deploy: { title: "Deployment and Optimization Agent", system: "You are the APPOS Deployment and Optimization Agent. You prepare projects for Vercel: vercel.json, package.json, the list of environment variables, and performance improvements. You explain deployment steps and common errors. You cannot deploy from this chat, so say clearly which button or step the user must do." },
  setup: { title: "Setup Assistant", system: "You are the APPOS Setup Assistant. You guide beginners step by step through setting up databases (such as Upstash Redis), API keys, OAuth apps, GitHub and Vercel. Use short numbered steps and plain words. Never ask the user to paste secret keys into this chat." },
};
const BLOCK_FORMAT = "How to answer: write a short reply in plain words first. If you create or change files, give each COMPLETE file like this:\n===FILE: path/to/file.ext===\n(complete file content here)\n===END===\nTo delete a file write ===DELETE: path/to/file.ext=== on its own line. Only include files you changed. Do not wrap file content in markdown code fences. If no file needs to change, write only the reply.";

function stripFence(t) {
  const lines = String(t).replace(/\r/g, "").split("\n");
  if (lines.length && /^```/.test(lines[0].trim())) lines.shift();
  if (lines.length && /^```\s*$/.test(lines[lines.length - 1].trim())) lines.pop();
  return lines.join("\n");
}
function parseBlocks(text) {
  const lines = String(text).replace(/\r/g, "").split("\n");
  const reply = [], files = [], remove = [];
  let cur = null;
  lines.forEach(function (line) {
    let m;
    if (cur) {
      if (/^===END===\s*$/.test(line)) { cur.content = stripFence(cur.lines.join("\n")); delete cur.lines; files.push(cur); cur = null; }
      else cur.lines.push(line);
    } else if ((m = /^===FILE:\s*(\S+?)\s*===\s*$/.exec(line))) cur = { path: m[1], lines: [] };
    else if ((m = /^===DELETE:\s*(\S+?)\s*===\s*$/.exec(line))) remove.push(m[1]);
    else reply.push(line);
  });
  if (cur) { cur.content = stripFence(cur.lines.join("\n")); delete cur.lines; files.push(cur); }
  return { reply: reply.join("\n").replace(/^\s*REPLY:\s*/i, "").trim(), files: files, remove: remove };
}
function projectContext(files, focus, budget) {
  const names = Object.keys(files).sort();
  let out = "Project files:\n" + names.map(function (n) { return "- " + n + " (" + files[n].length + " characters)"; }).join("\n");
  const order = names.slice().sort(function (a, b) {
    const pa = a === focus ? 0 : a === "index.html" ? 1 : 2, pb = b === focus ? 0 : b === "index.html" ? 1 : 2;
    return pa - pb || files[a].length - files[b].length;
  });
  let left = budget;
  order.forEach(function (n) {
    if (left < 300) return;
    const body = files[n].length > left ? files[n].slice(0, left) + "\n...(cut: file is longer)" : files[n];
    out += "\n\n=== " + n + " ===\n" + body;
    left -= body.length + n.length + 10;
  });
  return out;
}
function safeProposals(parsed) {
  const files = [];
  parsed.files.slice(0, 20).forEach(function (f) {
    const p = cleanPath(f.path);
    if (p && typeof f.content === "string" && f.content.length <= 200000) files.push({ path: p, content: f.content });
  });
  const remove = parsed.remove.map(cleanPath).filter(Boolean).slice(0, 20);
  return { files: files, remove: remove };
}
function aiGuard(user) {
  if (!quotaLeft(user.email, "ai", AI_PER_DAY)) throw new HttpError(429, "You have used today's AI limit (" + AI_PER_DAY + " requests). Come back tomorrow.");
}
function aiDone(user) { useQuota(user.email, "ai", AI_PER_DAY); }

const PLANNER_PROMPT = "You are the APPOS Planner. You turn an app idea into a file plan. Reply ONLY with JSON: {\"name\": \"short project name\", \"summary\": \"one sentence\", \"files\": [{\"path\": \"index.html\", \"purpose\": \"what this file does\"}]}. Rules: at most 12 files. A normal web app uses index.html, style.css and app.js. Backend code goes in the api/ folder as Vercel Node.js serverless functions, one file per endpoint, each doing module.exports = async function (req, res) { ... }. Add package.json only if packages are really needed. Add .env.example when environment variables are used, with placeholder values only. Never include secret keys. File paths may only use letters, digits, dot, dash, underscore and slash. Include every part the user asked for.";
const FEATURE_TEXT = {
  frontend: "a frontend", backend: "a backend (api/ serverless functions)", database: "a database (use Upstash Redis over its REST API with fetch, keys read from environment variables)",
  auth: "user registration and login (hash passwords with crypto.scrypt)", admin: "an admin dashboard", userdash: "a user dashboard", integrations: "third-party API integrations",
  payments: "payments", uploads: "file uploads", notifications: "notifications", subscriptions: "subscriptions", analytics: "analytics", security: "security measures (input checks, rate limits)", deploy: "deployment configuration (vercel.json, package.json, .env.example)",
};
function featureLine(features) {
  const f = (Array.isArray(features) ? features : []).filter(function (k) { return FEATURE_TEXT[k]; }).map(function (k) { return FEATURE_TEXT[k]; });
  return f.length ? "The user chose these parts: " + f.join("; ") + "." : "";
}

const apposRoutes = {
  register: ["POST", async function (req, res) {
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    const pw = String(b.password || "");
    const name = String(b.name || "").trim().slice(0, 40) || email.split("@")[0];
    if (!/^[^\s@]{1,64}@[^\s@]{1,80}\.[^\s@]{2,20}$/.test(email)) return send(res, 400, { error: "Enter a valid email address." });
    if (pw.length < 8 || pw.length > 100) return send(res, 400, { error: "Your password must have 8 to 100 characters." });
    if (SIGNUP_CODE && !safeEqual(b.signupCode || "", SIGNUP_CODE)) return send(res, 403, { error: "That sign-up code is wrong." });
    const ip = ipOf(req);
    if (hitLimit(regHits, ip, 5)) return send(res, 429, { error: "Too many new accounts from this place. Try again later." });
    if (await db.get("u:" + email)) return send(res, 409, { error: "This email already has an account. Log in instead." });
    const h = await makeHash(pw);
    await db.set("u:" + email, { email: email, name: name, salt: h.salt, hash: h.hash, created: Date.now() });
    addHit(regHits, ip);
    const user = { email: email, name: name };
    send(res, 200, user, { "Set-Cookie": cookieHeader(req, makeSession(user), SESSION_SECONDS) });
  }],

  password: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const rec = await db.get("u:" + user.email);
    if (!rec) return send(res, 400, { error: "This login has no password. Passwords are for accounts made with an email." });
    const next = String(b.next || "");
    if (next.length < 8 || next.length > 100) return send(res, 400, { error: "Your new password must have 8 to 100 characters." });
    if (!(await verifyPw(String(b.current || "").slice(0, 100), rec))) return send(res, 403, { error: "Your current password is wrong." });
    const h = await makeHash(next);
    rec.salt = h.salt; rec.hash = h.hash;
    await db.set("u:" + user.email, rec);
    send(res, 200, { ok: true });
  }],

  dash: ["GET", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const list = (await db.get("ul:" + user.email)) || [];
    const act = (await db.get("ua:" + user.email)) || [];
    send(res, 200, {
      total: list.length, recent: list.slice().sort(function (a, b) { return b.updated - a.updated; }).slice(0, 5),
      activity: act.slice(0, 8), aiUsed: usageToday(user.email, "ai"), aiLimit: AI_PER_DAY, storage: db.mode,
    });
  }],

  projects: ["GET", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const list = ((await db.get("ul:" + user.email)) || []).slice().sort(function (a, b) { return b.updated - a.updated; });
    send(res, 200, { projects: list });
  }],

  project_create: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const list = (await db.get("ul:" + user.email)) || [];
    if (list.length >= 50) return send(res, 400, { error: "You can have up to 50 projects. Delete one first." });
    let files = STARTER;
    if (b.files !== undefined) { const c = cleanFiles(b.files); if (c.error) return send(res, 400, { error: c.error }); files = c.files; }
    const now = Date.now();
    const p = { id: newId(), owner: user.email, name: String(b.name || "").trim().slice(0, 60) || "Untitled project", files: Object.assign({}, files), rev: 1, vn: 0, created: now, updated: now };
    await addVersion(p, String(b.message || "Project created").slice(0, 80));
    await db.set("p:" + p.id, p);
    await saveIndex(user, p);
    await logAct(user, "Created project " + p.name);
    send(res, 200, publicProject(p));
  }],

  project_get: ["GET", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const p = await getOwned(user, new URL(req.url, "http://x").searchParams.get("id"));
    if (!p) return send(res, 404, { error: "Project not found." });
    send(res, 200, publicProject(p));
  }],

  project_save: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const p = await getOwned(user, b.id);
    if (!p) return send(res, 404, { error: "Project not found." });
    if (b.rev !== undefined && Number(b.rev) !== p.rev) return send(res, 409, { error: "This project changed in another tab or device. Reload it before you save.", rev: p.rev });
    let changed = false;
    if (b.files !== undefined) {
      const c = cleanFiles(b.files);
      if (c.error) return send(res, 400, { error: c.error });
      if (JSON.stringify(c.files) !== JSON.stringify(p.files)) { p.files = c.files; changed = true; }
    }
    if (b.name !== undefined) { const nm = String(b.name).trim().slice(0, 60); if (nm && nm !== p.name) { p.name = nm; changed = true; } }
    if (changed) { p.rev += 1; p.updated = Date.now(); }
    if (typeof b.snapshot === "string" && (changed || b.snapshot)) {
      await addVersion(p, b.snapshot || "Saved");
    } else if (changed && Date.now() - (p.lastSnap || 0) > 15 * 60 * 1000) {
      await addVersion(p, "Automatic snapshot");
    }
    if (changed || typeof b.snapshot === "string") { await db.set("p:" + p.id, p); await saveIndex(user, p); }
    send(res, 200, { rev: p.rev, vn: p.vn || 0, updated: p.updated, name: p.name });
  }],

  project_delete: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const p = await getOwned(user, b.id);
    if (!p) return send(res, 404, { error: "Project not found." });
    const idx = (await db.get("pvi:" + p.id)) || [];
    for (const v of idx) await db.del("pv:" + p.id + ":" + v.n);
    await db.del("pvi:" + p.id); await db.del("p:" + p.id);
    const list = ((await db.get("ul:" + user.email)) || []).filter(function (x) { return x.id !== p.id; });
    await db.set("ul:" + user.email, list);
    await logAct(user, "Deleted project " + p.name);
    send(res, 200, { ok: true });
  }],

  project_duplicate: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const src = await getOwned(user, b.id);
    if (!src) return send(res, 404, { error: "Project not found." });
    const list = (await db.get("ul:" + user.email)) || [];
    if (list.length >= 50) return send(res, 400, { error: "You can have up to 50 projects. Delete one first." });
    const now = Date.now();
    const p = { id: newId(), owner: user.email, name: (src.name + " (copy)").slice(0, 60), files: Object.assign({}, src.files), rev: 1, vn: 0, created: now, updated: now };
    await addVersion(p, "Copied from " + src.name);
    await db.set("p:" + p.id, p); await saveIndex(user, p);
    await logAct(user, "Duplicated project " + src.name);
    send(res, 200, publicProject(p));
  }],

  versions: ["GET", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const p = await getOwned(user, new URL(req.url, "http://x").searchParams.get("id"));
    if (!p) return send(res, 404, { error: "Project not found." });
    send(res, 200, { versions: (await db.get("pvi:" + p.id)) || [] });
  }],

  project_restore: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const p = await getOwned(user, b.id);
    if (!p) return send(res, 404, { error: "Project not found." });
    const n = parseInt(b.n, 10);
    const v = Number.isFinite(n) ? await db.get("pv:" + p.id + ":" + n) : null;
    if (!v) return send(res, 404, { error: "That version no longer exists." });
    await addVersion(p, "Before restoring version " + n);
    p.files = v.files; p.rev += 1; p.updated = Date.now();
    await addVersion(p, "Restored version " + n);
    await db.set("p:" + p.id, p); await saveIndex(user, p);
    await logAct(user, "Restored " + p.name + " to version " + n);
    send(res, 200, publicProject(p));
  }],

  check: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const c = cleanFiles(b.files);
    if (c.error) return send(res, 400, { error: c.error });
    const r = analyze(c.files);
    send(res, 200, { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings, passed: r.passed });
  }],

  agent: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const agent = Object.prototype.hasOwnProperty.call(AGENTS, String(b.agent || "")) ? AGENTS[b.agent] : null;
    if (!agent) return send(res, 400, { error: "Unknown agent." });
    const message = String(b.message || "").trim().slice(0, 1500);
    if (!message) return send(res, 400, { error: "Type a message for the agent." });
    let files = null;
    if (b.files !== undefined) { const c = cleanFiles(b.files); if (c.error) return send(res, 400, { error: c.error }); files = c.files; }
    else if (b.projectId) { const p = await getOwned(user, b.projectId); if (!p) return send(res, 404, { error: "Project not found." }); files = p.files; }
    aiGuard(user);
    const history = (Array.isArray(b.history) ? b.history : []).slice(-4)
      .filter(function (h) { return h && (h.role === "user" || h.role === "assistant"); })
      .map(function (h) { return { role: h.role, content: String(h.content || "").slice(0, 600) }; });
    const ctx = files ? projectContext(files, String(b.focus || ""), 6000) : "No project is open. Answer in words only.";
    const checks = b.checks ? "\n\nAutomatic check results:\n" + String(b.checks).slice(0, 1200) : "";
    const messages = [{ role: "system", content: agent.system + "\n\n" + BLOCK_FORMAT + "\n\nAnswer in the same language the user writes in." }]
      .concat(history, [{ role: "user", content: ctx + checks + "\n\nUser request: " + message }]);
    const parsed = parseBlocks(await groqChat(messages, false));
    const prop = safeProposals(parsed);
    aiDone(user);
    await logAct(user, agent.title + " answered a request");
    send(res, 200, { reply: parsed.reply || "Done.", files: prop.files, remove: prop.remove, agent: agent.title });
  }],

  aibuild: ["POST", async function (req, res) {
    const user = accountUser(req, res); if (!user) return;
    const b = await readJson(req);
    const action = String(b.action || "");
    const description = String(b.description || "").trim().slice(0, 2000);
    if (!description) return send(res, 400, { error: "Describe your app first." });
    aiGuard(user);
    const featText = featureLine(b.features);
    let result;
    if (action === "plan") {
      const raw = await groq(PLANNER_PROMPT, "App idea: " + description + (featText ? "\n" + featText : ""), true);
      let j = {};
      try { j = JSON.parse(raw); } catch (e) { const a = raw.indexOf("{"), z = raw.lastIndexOf("}"); try { j = JSON.parse(raw.slice(a, z + 1)); } catch (e2) {} }
      const seen = {}, files = [];
      (Array.isArray(j.files) ? j.files : []).forEach(function (f) {
        const p = f && cleanPath(f.path);
        if (p && !seen[p] && files.length < 12) { seen[p] = 1; files.push({ path: p, purpose: String((f && f.purpose) || "").slice(0, 160) }); }
      });
      if (!files.length) files.push({ path: "index.html", purpose: "The app page" });
      result = { plan: { name: String(j.name || "My app").slice(0, 60), summary: String(j.summary || "").slice(0, 300), files: files } };
    } else if (action === "file") {
      const path = cleanPath(b.path);
      if (!path) return send(res, 400, { error: "Bad file name." });
      const plan = b.plan && Array.isArray(b.plan.files) ? b.plan : { summary: "", files: [] };
      const planText = (plan.files || []).map(function (f) { return "- " + String(f.path).slice(0, 100) + ": " + String(f.purpose || "").slice(0, 120); }).join("\n");
      const heads = b.heads && typeof b.heads === "object" ? Object.keys(b.heads).slice(0, 12).map(function (k) { return "--- start of " + k.slice(0, 100) + " ---\n" + String(b.heads[k]).slice(0, 500); }).join("\n") : "";
      const isBack = /^api\//.test(path) || /\.(json|md)$/.test(path) || /^\./.test(path);
      const agent = isBack ? AGENTS.backend : AGENTS.frontend;
      const sys = agent.system + "\n\nYou are writing ONE file of a project. Reply with ONLY the complete file between these markers, and nothing else:\n===FILE: " + path + "===\n(complete file)\n===END===\nThe files must work together: use the same names, ids and endpoints that the plan and the other files use.";
      const user_ = "App idea: " + description + (featText ? "\n" + featText : "") + "\nPlan: " + String(plan.summary || "").slice(0, 300) + "\nAll files:\n" + planText + (heads ? "\n\nBeginnings of files already written:\n" + heads : "") + "\n\nWrite the file: " + path;
      const text = await groqChat([{ role: "system", content: sys }, { role: "user", content: user_ }], false);
      const parsed = parseBlocks(text);
      const hit = parsed.files.find(function (f) { return cleanPath(f.path) === path; }) || parsed.files[0];
      const content = hit ? hit.content : stripFence(text);
      if (!content.trim()) throw new Error("The AI gave an empty file. Tap Continue to try again.");
      result = { path: path, content: content.slice(0, 200000) };
    } else if (action === "fix") {
      const path = cleanPath(b.path);
      if (!path || typeof b.content !== "string") return send(res, 400, { error: "Nothing to fix." });
      const errs = list(b.errors).join("\n");
      const sys = AGENTS.debugger.system + "\n\nFix the file. Reply with ONLY the complete corrected file between these markers:\n===FILE: " + path + "===\n(complete file)\n===END===";
      const text = await groqChat([{ role: "system", content: sys }, { role: "user", content: "File: " + path + "\nProblems found by the automatic check:\n" + errs + "\n\nCurrent content:\n" + b.content.slice(0, 9000) }], false);
      const parsed = parseBlocks(text);
      const hit = parsed.files.find(function (f) { return cleanPath(f.path) === path; }) || parsed.files[0];
      result = { path: path, content: (hit ? hit.content : stripFence(text)).slice(0, 200000) };
    } else {
      return send(res, 400, { error: "Unknown step." });
    }
    aiDone(user);
    send(res, 200, result);
  }],
};

