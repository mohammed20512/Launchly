// Launchly: the whole server in one file (server.js)
// Parts: 1) helpers  2) the 5 AIs  3) Gmail login and limits  4) publish to Vercel  5) routes

// ================= 1. HELPERS =================
function send(res, status, obj, headers) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  Object.keys(headers || {}).forEach(function (k) { res.setHeader(k, headers[k]); });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  // On Vercel the body is already parsed. In local dev we read the stream.
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      try { return Promise.resolve(JSON.parse(req.body || "{}")); }
      catch (e) { return Promise.reject(new Error("Bad request.")); }
    }
    return Promise.resolve(req.body);
  }
  return new Promise(function (resolve, reject) {
    var data = "";
    req.on("data", function (c) {
      data += c;
      if (data.length > 600000) { reject(new Error("Request too large.")); req.destroy(); }
    });
    req.on("end", function () {
      try { resolve(JSON.parse(data || "{}")); }
      catch (e) { reject(new Error("Bad request.")); }
    });
    req.on("error", reject);
  });
}

function handler(method, fn) {
  return async function (req, res) {
    try {
      if (req.method !== method) return send(res, 405, { error: "Method not allowed." });
      await fn(req, res);
    } catch (e) {
      console.error(e);
      send(res, 500, { error: e.message });
    }
  };
}


// ================= 2. THE 5 AIs =================
const vm = require("vm");

const KEY = process.env.GROQ_API_KEY;
const MODEL = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const MAX_FIX_ROUNDS = 2;

// ---------- Groq (one key, used by all 5 AIs) ----------
async function groqChat(messages, asJson) {
  if (!KEY) throw new Error("The server is missing GROQ_API_KEY.");
  const body = { model: MODEL, temperature: 0.2, messages: messages };
  if (asJson) body.response_format = { type: "json_object" };
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("Groq error " + r.status + ": " + (await r.text()).slice(0, 300));
  const data = await r.json();
  return data.choices[0].message.content;
}

function groq(system, user, asJson) {
  return groqChat([{ role: "system", content: system }, { role: "user", content: user }], asJson);
}

function stripFences(text) {
  return text.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/i, "").trim();
}

function list(x) {
  return Array.isArray(x) ? x.map(String).slice(0, 30) : [];
}

// ---------- Real code test (not AI: catches missing commas, brackets, etc.) ----------
function syntaxProblems(html) {
  const problems = [];
  if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) {
    problems.push("The page is incomplete: missing <html> or </html>.");
  }
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m, n = 0;
  while ((m = re.exec(html))) {
    n++;
    try {
      new vm.Script(m[1]);
    } catch (e) {
      problems.push("JavaScript error in script " + n + ": " + e.message);
    }
  }
  return problems;
}

// ---------- The 5 AIs ----------
const LANG_NAME = { en: "clear, simple English", pcm: "Nigerian Pidgin English", ha: "simple Hausa" };
function langName(l) { return LANG_NAME[l] || LANG_NAME.en; }

const PLANNER_SYSTEM =
  "You are PLANNER, the first AI in a team. A non-technical person describes an app. " +
  "List exactly what the app must do so the other AIs can build and test it. " +
  'Reply ONLY with JSON: {"features": ["short, testable feature", ...], "screens": ["screen name", ...]}. ' +
  "Include every feature the person mentioned, plus only the basics needed to make them usable. Max 12 features.";

const BUILDER_SYSTEM =
  "You are BUILDER, a senior web developer. Build ONE complete, mobile-friendly app as a single HTML file " +
  "with inline CSS and inline JavaScript. No external libraries, no CDN links, no localStorage " +
  "(keep data in JavaScript variables). Every feature in the plan must be visible and usable. " +
  "Where real payment or a server is needed, build a working simulated version (for example a bank " +
  "transfer screen with account details and an 'I have paid' button) and label it clearly. " +
  "Never put secret keys in the code. Output ONLY the HTML code, no explanation, no markdown fences.";

const TESTER_SYSTEM =
  "You are TESTER, a strict code reviewer. Decide whether this code really delivers the plan. " +
  "Check every feature one by one. Reply ONLY with JSON: " +
  '{"works": true or false, "missing": ["features that are absent or broken"], "issues": ["bugs or errors"]}. ' +
  "Be honest. If you are unsure a feature works, list it.";

const FIXER_SYSTEM =
  BUILDER_SYSTEM +
  " You are now FIXER. Keep what already works, fix every listed problem, and return the full corrected HTML file.";

function bellaSystem(lang) {
  return (
    "You are Bella, a warm and honest AI advisor for people who do not know code. " +
    "Speak in " + langName(lang) + ". Use short sentences and no technical words. " +
    "Tell the truth: never promise that an app is perfect, and say plainly when something is missing. " +
    "Help the person decide what to do next. Keep every answer under 80 words."
  );
}

async function planner(description) {
  const raw = await groq(PLANNER_SYSTEM, description, true);
  try {
    const j = JSON.parse(raw);
    return { features: list(j.features), screens: list(j.screens) };
  } catch (e) {
    return { features: [], screens: [] };
  }
}

async function builder(description, plan) {
  const user =
    "USER DESCRIPTION:\n" + description +
    "\n\nPLAN:\nFeatures: " + plan.features.join("; ") +
    "\nScreens: " + plan.screens.join(", ");
  return stripFences(await groq(BUILDER_SYSTEM, user));
}

async function tester(description, plan, html) {
  const user =
    "USER DESCRIPTION:\n" + description +
    "\n\nPLAN FEATURES:\n- " + plan.features.join("\n- ") +
    "\n\nCODE:\n" + html;
  const raw = await groq(TESTER_SYSTEM, user, true);
  try {
    const j = JSON.parse(raw);
    return { works: j.works === true, missing: list(j.missing), issues: list(j.issues) };
  } catch (e) {
    return { works: false, missing: [], issues: ["The tester gave an unreadable answer."] };
  }
}

async function fixer(description, plan, html, problems) {
  const user =
    "USER DESCRIPTION:\n" + description +
    "\n\nPLAN FEATURES:\n- " + plan.features.join("\n- ") +
    "\n\nPROBLEMS TO FIX:\n- " + problems.join("\n- ") +
    "\n\nCURRENT CODE:\n" + html;
  return stripFences(await groq(FIXER_SYSTEM, user));
}

async function bellaVerdict(lang, description, works, problems, fixes) {
  const facts =
    "The person asked for: " + description +
    "\nResult: " + (works ? "the app passed all checks" : "the app did NOT pass all checks") +
    "\nAuto-fixes done: " + fixes +
    "\nRemaining problems: " + (problems.length ? problems.join("; ") : "none");
  return groq(
    bellaSystem(lang),
    facts + "\n\nExplain this result to the person and tell them the best next step.",
    false
  );
}

async function bellaChat(lang, ctx, history, message) {
  const context =
    "App the person asked for: " + ctx.description +
    "\nLast result: " + (ctx.works ? "passed all checks" : "did not pass all checks") +
    "\nRemaining problems: " + (ctx.problems.length ? ctx.problems.join("; ") : "none");
  const msgs = [{ role: "system", content: bellaSystem(lang) + "\n\n" + context }]
    .concat(history)
    .concat([{ role: "user", content: message }]);
  return groqChat(msgs, false);
}

async function makeApp(description, lang) {
  const plan = await planner(description);
  let html = await builder(description, plan);
  let problems = [];
  let works = false;
  let fixes = 0;
  for (let round = 0; round <= MAX_FIX_ROUNDS; round++) {
    const syntax = syntaxProblems(html);
    const rev = await tester(description, plan, html);
    problems = syntax.concat(rev.missing, rev.issues);
    works = syntax.length === 0 && rev.works;
    if (works || round === MAX_FIX_ROUNDS) break;
    html = await fixer(description, plan, html, problems);
    fixes++;
  }
  if (works) problems = [];
  const message = await bellaVerdict(lang, description, works, problems, fixes);
  return { html, works, problems, fixes, features: plan.features, message };
}

// ---------- Web page ----------
const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Launchly</title>
<script src="https://accounts.google.com/gsi/client" async defer></script>
<style>
  :root {
    --bg: #f2f5f1; --card: #ffffff; --text: #18241d; --muted: #5d6b62;
    --green: #0b6b4f; --green-soft: #dcefe6; --red: #b3261e; --red-soft: #fbe3e1;
    --gold: #f2b705; --line: #d5ddd7;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101a15; --card: #18261f; --text: #eaf2ed; --muted: #a2b3a9;
      --green: #4cc79b; --green-soft: #17372b; --red: #ff8a80; --red-soft: #3b1d1b;
      --gold: #f2b705; --line: #2c4036;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
    font: 17px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 640px; margin: 0 auto; padding: 24px 18px 60px; }
  h1 { font-size: 2rem; line-height: 1.15; margin: 8px 0 6px; letter-spacing: -0.5px; }
  .sub { color: var(--muted); margin: 0 0 22px; }
  .langs { display: flex; gap: 8px; margin-bottom: 16px; }
  .langs button { flex: 1; padding: 10px; border-radius: 10px; border: 2px solid var(--line);
    background: var(--card); color: var(--text); font: inherit; cursor: pointer; }
  .langs button[aria-pressed="true"] { border-color: var(--green); background: var(--green-soft); font-weight: 700; }
  textarea { width: 100%; min-height: 130px; padding: 14px; border-radius: 12px; border: 2px solid var(--line);
    background: var(--card); color: var(--text); font: inherit; resize: vertical; }
  textarea:focus, button:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
  .go { width: 100%; margin-top: 12px; padding: 16px; border: 0; border-radius: 12px;
    background: var(--green); color: #fff; font: inherit; font-weight: 700; font-size: 1.05rem; cursor: pointer; }
  .go:disabled { opacity: .6; cursor: wait; }
  #status { margin: 18px 0; color: var(--muted); min-height: 1.5em; }
  .verdict { border-radius: 14px; padding: 16px 18px; margin: 16px 0; }
  .verdict.yes { background: var(--green-soft); border: 2px solid var(--green); }
  .verdict.no { background: var(--red-soft); border: 2px solid var(--red); }
  .verdict h2 { margin: 0 0 6px; font-size: 1.25rem; }
  .verdict ul { margin: 8px 0 0; padding-left: 20px; }
  iframe { width: 100%; height: 520px; border: 2px solid var(--line); border-radius: 12px; background: #fff; }
  .dl { margin-top: 10px; padding: 12px 16px; border-radius: 10px; border: 2px solid var(--green);
    background: transparent; color: var(--green); font: inherit; font-weight: 700; cursor: pointer; }
  .team { color: var(--muted); font-size: .9rem; margin: 0 0 12px; }
  .bella { background: var(--card); border: 2px solid var(--line); border-radius: 14px; padding: 14px 16px; margin: 0 0 16px; }
  .bella strong { color: var(--green); }
  .bella p { margin: 6px 0; }
  .m.you { color: var(--muted); }
  .ask { display: flex; gap: 8px; margin-top: 10px; }
  .ask input { flex: 1; min-width: 0; padding: 12px; border-radius: 10px; border: 2px solid var(--line);
    background: var(--bg); color: var(--text); font: inherit; }
  .ask button { padding: 12px 16px; border: 0; border-radius: 10px; background: var(--green); color: #fff;
    font: inherit; font-weight: 700; cursor: pointer; }
  .ask input:focus, .ask button:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
  .who { display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--muted); margin: 0 0 12px; }
  .link { background: none; border: 0; color: var(--green); font: inherit; font-weight: 700; cursor: pointer; text-decoration: underline; }
  #login { background: var(--card); border: 2px solid var(--line); border-radius: 14px; padding: 18px; }
  #loginErr { color: var(--red); margin: 10px 0 0; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1 id="title"></h1>
  <p class="sub" id="sub"></p>

  <div class="langs" role="group" aria-label="Language">
    <button data-l="en">English</button>
    <button data-l="pcm">Pidgin</button>
    <button data-l="ha">Hausa</button>
  </div>

  <section id="login">
    <p id="loginText"></p>
    <div id="gbtn"></div>
    <p id="loginErr" role="alert"></p>
  </section>

  <div id="app" hidden>
  <p class="who"><span id="who"></span> <button class="link" id="logout"></button></p>
  <textarea id="desc"></textarea>
  <button class="go" id="go"></button>
  <div id="status" role="status"></div>

  <div id="result" hidden>
    <div class="verdict" id="verdict">
      <h2 id="vtitle"></h2>
      <div id="vtext"></div>
      <ul id="vlist"></ul>
    </div>
    <p class="team" id="team"></p>
    <div class="bella">
      <strong>Bella</strong>
      <p id="bmsg"></p>
      <div id="chat"></div>
      <div class="ask">
        <input id="q" type="text" maxlength="500">
        <button id="send"></button>
      </div>
    </div>
    <iframe id="preview" sandbox="allow-scripts" title="App preview"></iframe>
    <button class="dl" id="dl"></button>
  </div>
  </div>
</main>

<script>
var T = {
  en: {
    title: "Launchly",
    sub: "Tell us what your app should do. We build it, test it, and fix it.",
    ph: "Example: I want an app for my boutique where people can see clothes, buy clothes, and pay by bank transfer.",
    go: "Build my app",
    working: "Building and checking your app. This can take a minute...",
    yes: "Yes, this app will work for you.",
    yesText: "All your features are in. You can launch it.",
    no: "No, this app is not ready yet.",
    noText: "We tried to fix it, but these problems remain:",
    fixed: "Fixed automatically: ",
    dl: "Download app",
    ask: "Ask Bella anything about your app",
    send: "Ask",
    team: "5 AIs worked on this: Planner, Builder, Tester, Fixer and Bella.",
    login: "Log in with your Gmail to start.",
    logout: "Log out",
    err: "Something went wrong: "
  },
  pcm: {
    title: "Launchly",
    sub: "Tell us wetin your app go do. We go build am, test am, and fix am.",
    ph: "Example: I want app for my boutique, wey people fit see clothes, buy clothes, pay with transfer.",
    go: "Build my app",
    working: "We dey build and check your app. E fit take small time...",
    yes: "Yes, this app go work for you.",
    yesText: "All wetin you ask for dey inside. You fit launch am.",
    no: "No, this app never ready.",
    noText: "We try fix am, but these problems still dey:",
    fixed: "We don fix am by ourselves: ",
    dl: "Download app",
    ask: "Ask Bella anything about your app",
    send: "Ask",
    team: "5 AI dey work for you: Planner, Builder, Tester, Fixer and Bella.",
    login: "Log in with your Gmail make we start.",
    logout: "Log out",
    err: "Wahala dey: "
  },
  ha: {
    title: "Launchly",
    sub: "Gaya mana abin da app dinka zai yi. Za mu gina shi, mu gwada shi, mu gyara shi.",
    ph: "Misali: Ina son app na boutique dina, inda mutane za su ga kaya, su saya, su biya ta transfer.",
    go: "Gina app dina",
    working: "Muna ginawa da dubawa. Zai dauki 'yan lokaci...",
    yes: "Eh, wannan app zai yi aiki.",
    yesText: "Duk abubuwan da ka nema suna ciki. Za ka iya kaddamar da shi.",
    no: "A'a, wannan app bai kammala ba tukuna.",
    noText: "Mun yi kokarin gyarawa, amma wadannan matsalolin sun rage:",
    fixed: "An gyara kai tsaye: ",
    dl: "Sauke app",
    ask: "Tambayi Bella game da app dinka",
    send: "Tambaya",
    team: "AI guda 5 sun yi aiki: Planner, Builder, Tester, Fixer da Bella.",
    login: "Shiga da Gmail dinka domin farawa.",
    logout: "Fita",
    err: "An samu matsala: "
  }
};

var lang = "pcm";
var lastHtml = "";
var ctx = { description: "", works: false, problems: [] };
var chatHistory = [];
var $ = function (id) { return document.getElementById(id); };

function applyLang() {
  var t = T[lang];
  document.documentElement.lang = lang === "ha" ? "ha" : "en";
  $("title").textContent = t.title;
  $("sub").textContent = t.sub;
  $("desc").placeholder = t.ph;
  $("go").textContent = t.go;
  $("dl").textContent = t.dl;
  $("q").placeholder = t.ask;
  $("send").textContent = t.send;
  $("team").textContent = t.team;
  $("loginText").textContent = t.login;
  $("logout").textContent = t.logout;
  document.querySelectorAll(".langs button").forEach(function (b) {
    b.setAttribute("aria-pressed", String(b.dataset.l === lang));
  });
}

document.querySelectorAll(".langs button").forEach(function (b) {
  b.addEventListener("click", function () { lang = b.dataset.l; applyLang(); });
});

$("go").addEventListener("click", async function () {
  var description = $("desc").value.trim();
  if (!description) { $("desc").focus(); return; }
  var t = T[lang];
  $("go").disabled = true;
  $("result").hidden = true;
  $("status").textContent = t.working;
  try {
    var r = await fetch("/api/make", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: description, lang: lang })
    });
    var data = await r.json();
    if (r.status === 401) showLogin();
    if (!r.ok) throw new Error(data.error || r.status);
    lastHtml = data.html;
    $("verdict").className = "verdict " + (data.works ? "yes" : "no");
    $("vtitle").textContent = (data.works ? "✅ " : "❌ ") + (data.works ? t.yes : t.no);
    var text = data.works ? t.yesText : t.noText;
    if (data.fixes > 0 && data.works) text += " " + t.fixed + data.fixes + "x";
    $("vtext").textContent = text;
    var list = $("vlist");
    list.innerHTML = "";
    data.problems.forEach(function (p) {
      var li = document.createElement("li");
      li.textContent = p;
      list.appendChild(li);
    });
    ctx = { description: description, works: data.works, problems: data.problems };
    chatHistory = [];
    $("chat").innerHTML = "";
    $("bmsg").textContent = data.message;
    $("preview").srcdoc = data.html;
    $("result").hidden = false;
    $("status").textContent = "";
  } catch (e) {
    $("status").textContent = t.err + e.message;
  } finally {
    $("go").disabled = false;
  }
});

$("dl").addEventListener("click", function () {
  var blob = new Blob([lastHtml], { type: "text/html" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "my-app.html";
  a.click();
});

function addMsg(who, text) {
  var p = document.createElement("p");
  p.className = "m " + who;
  p.textContent = (who === "bella" ? "Bella: " : "") + text;
  $("chat").appendChild(p);
}

async function askBella() {
  var q = $("q").value.trim();
  if (!q) return;
  addMsg("you", q);
  $("q").value = "";
  $("send").disabled = true;
  try {
    var r = await fetch("/api/bella", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lang: lang, description: ctx.description, works: ctx.works,
        problems: ctx.problems, history: chatHistory, message: q
      })
    });
    var d = await r.json();
    if (!r.ok) throw new Error(d.error || r.status);
    addMsg("bella", d.reply);
    chatHistory.push({ role: "user", content: q }, { role: "assistant", content: d.reply });
  } catch (e) {
    addMsg("bella", T[lang].err + e.message);
  } finally {
    $("send").disabled = false;
  }
}
$("send").addEventListener("click", askBella);
$("q").addEventListener("keydown", function (e) { if (e.key === "Enter") askBella(); });

var GOOGLE_CLIENT_ID = "__GOOGLE_CLIENT_ID__";

function showApp(user) {
  $("login").hidden = true;
  $("app").hidden = false;
  $("who").textContent = user.name;
}

function showLogin() {
  $("app").hidden = true;
  $("result").hidden = true;
  $("login").hidden = false;
}

async function onGoogle(resp) {
  $("loginErr").textContent = "";
  try {
    var r = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: resp.credential })
    });
    var d = await r.json();
    if (!r.ok) throw new Error(d.error || r.status);
    showApp(d);
  } catch (e) {
    $("loginErr").textContent = T[lang].err + e.message;
  }
}

function initGoogle() {
  if (!window.google || !google.accounts) { setTimeout(initGoogle, 200); return; }
  google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: onGoogle });
  google.accounts.id.renderButton($("gbtn"), { theme: "outline", size: "large", text: "continue_with", width: 280 });
}

$("logout").addEventListener("click", async function () {
  await fetch("/api/logout", { method: "POST" });
  if (window.google && google.accounts) google.accounts.id.disableAutoSelect();
  showLogin();
});

applyLang();
fetch("/api/me")
  .then(function (r) { return r.ok ? r.json() : null; })
  .then(function (u) { if (u) showApp(u); });
initGoogle();
</script>
</body>
</html>`;


// ================= 3. GMAIL LOGIN AND LIMITS =================
const crypto = require("crypto");

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const SESSION_SECRET = process.env.SESSION_SECRET;
const BUILDS_PER_DAY = Number(process.env.BUILDS_PER_DAY || 5);
const CHATS_PER_DAY = Number(process.env.CHATS_PER_DAY || 50);
const DEPLOYS_PER_DAY = Number(process.env.DEPLOYS_PER_DAY || 3);

function secret() {
  if (!SESSION_SECRET) throw new Error("The server is missing SESSION_SECRET.");
  return SESSION_SECRET;
}

// ---------- Gmail login ----------
const SESSION_SECONDS = 7 * 24 * 3600;

function sign(payload) {
  return crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
}

function makeSession(user) {
  const payload = Buffer.from(
    JSON.stringify({ email: user.email, name: user.name, exp: Date.now() + SESSION_SECONDS * 1000 })
  ).toString("base64url");
  return payload + "." + sign(payload);
}

function readSession(req) {
  const part = (req.headers.cookie || "")
    .split(";")
    .map(function (c) { return c.trim(); })
    .find(function (c) { return c.indexOf("session=") === 0; });
  if (!part) return null;
  const bits = part.slice(8).split(".");
  if (bits.length !== 2) return null;
  const a = Buffer.from(bits[1]);
  const b = Buffer.from(sign(bits[0]));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const u = JSON.parse(Buffer.from(bits[0], "base64url").toString());
    return u.exp > Date.now() ? u : null;
  } catch (e) {
    return null;
  }
}

function cookieHeader(req, value, maxAge) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return "session=" + value + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + maxAge + secure;
}

async function verifyGoogle(credential) {
  if (!GOOGLE_CLIENT_ID) throw new Error("The server is missing GOOGLE_CLIENT_ID.");
  const r = await fetch(
    "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(credential).slice(0, 4000))
  );
  if (!r.ok) throw new Error("Google login failed. Try again.");
  const t = await r.json();
  const okIssuer = t.iss === "accounts.google.com" || t.iss === "https://accounts.google.com";
  if (t.aud !== GOOGLE_CLIENT_ID || !okIssuer || String(t.email_verified) !== "true" || Number(t.exp) * 1000 < Date.now()) {
    throw new Error("Google login was not accepted.");
  }
  return { email: String(t.email).toLowerCase(), name: String(t.name || t.email) };
}

// Daily limits per user, so nobody can burn your Groq key
const usage = new Map();
function useQuota(email, kind, max) {
  const day = new Date().toISOString().slice(0, 10);
  const key = email + ":" + kind;
  let u = usage.get(key);
  if (!u || u.day !== day) u = { day: day, count: 0 };
  if (u.count >= max) return false;
  u.count++;
  usage.set(key, u);
  return true;
}

// Only apps that Launchly built and passed can be published: the token proves it
function deployToken(email, html) {
  return crypto.createHmac("sha256", secret()).update("deploy\n" + email + "\n" + html).digest("base64url");
}

function deployTokenOk(email, html, token) {
  const a = Buffer.from(token);
  const b = Buffer.from(deployToken(email, html));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}


// Access-code login: no Google needed. Put codes in ACCESS_CODES, separated by commas.
// Each code is its own user, so each code gets its own daily limits. Use codes of 8+ characters.
const ACCESS_CODES = String(process.env.ACCESS_CODES || "")
  .split(",")
  .map(function (c) { return c.trim(); })
  .filter(function (c) { return c.length >= 8; });
const failedCodes = new Map();

function checkAccessCode(req, code) {
  if (!ACCESS_CODES.length) throw new Error("Access code login is not set up.");
  const ip = String(req.headers["x-forwarded-for"] || "local").split(",")[0].trim();
  const hour = Math.floor(Date.now() / 3600000);
  const f = failedCodes.get(ip);
  if (f && f.hour === hour && f.count >= 10) throw new Error("Too many wrong codes. Try again in 1 hour.");
  const sha = function (t) { return crypto.createHash("sha256").update(t).digest("hex"); };
  const given = Buffer.from(sha(String(code).slice(0, 200)));
  let ok = false;
  ACCESS_CODES.forEach(function (c) {
    if (crypto.timingSafeEqual(given, Buffer.from(sha(c)))) ok = true;
  });
  if (!ok) {
    failedCodes.set(ip, { hour: hour, count: f && f.hour === hour ? f.count + 1 : 1 });
    throw new Error("Wrong access code.");
  }
  const id = sha("code:" + String(code)).slice(0, 10);
  return { email: "code-" + id, name: "Guest " + id.slice(0, 4) };
}

// Open mode: set OPEN_ACCESS=yes to let anybody use Launchly with no login (for testing).
// Safer because: no publishing, a small daily limit per visitor (by IP), and a daily limit for everybody together.
// These counts live in server memory on Vercel, so they are best-effort and can reset.
const OPEN_ACCESS = process.env.OPEN_ACCESS === "yes";
const OPEN_PER_IP = Number(process.env.OPEN_PER_IP || 3);
const OPEN_DAILY_TOTAL = Number(process.env.OPEN_DAILY_TOTAL || 30);
const OPEN_DAILY_CHATS = Number(process.env.OPEN_DAILY_CHATS || 200);

function currentUser(req) {
  let u = null;
  try { u = readSession(req); } catch (e) {}
  if (u) return u;
  if (!OPEN_ACCESS) return null;
  const ip = String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "local").split(",")[0].trim();
  const id = crypto.createHash("sha256").update("open:" + ip).digest("hex").slice(0, 10);
  return { email: "open-" + id, name: "Guest", open: true };
}

// ================= 4. PUBLISH TO VERCEL =================

async function deployToVercel(html) {
  const token = process.env.VERCEL_TOKEN;
  if (!token) throw new Error("The server is missing VERCEL_TOKEN.");
  const teamQuery = process.env.VERCEL_TEAM_ID ? "&teamId=" + encodeURIComponent(process.env.VERCEL_TEAM_ID) : "";
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const name = "launchly-" + crypto.randomBytes(4).toString("hex");

  const r = await fetch("https://api.vercel.com/v13/deployments?skipAutoDetectionConfirmation=1" + teamQuery, {
    method: "POST",
    headers: headers,
    body: JSON.stringify({
      name: name,
      target: "production",
      files: [{ file: "index.html", data: html, encoding: "utf-8" }],
      projectSettings: { framework: null },
    }),
  });
  const first = await r.json();
  if (!r.ok) throw new Error("Vercel error: " + ((first.error && first.error.message) || r.status));

  let dep = first;
  const stop = Date.now() + 40000;
  while (Date.now() < stop && !(dep.readyState === "READY" && dep.alias && dep.alias.length)) {
    await new Promise(function (ok) { setTimeout(ok, 1500); });
    const g = await fetch("https://api.vercel.com/v13/deployments/" + first.id + "?" + teamQuery.slice(1), { headers: headers });
    if (g.ok) dep = await g.json();
    if (dep.readyState === "ERROR" || dep.readyState === "CANCELED") {
      throw new Error("Vercel could not publish this app.");
    }
  }
  const aliases = (dep.alias || []).slice().sort(function (a, b) { return a.length - b.length; });
  return "https://" + (aliases[0] || dep.url || first.url);
}


// ================= ROUTES =================
// Every call from the page goes to /api?r=<name>

const routes = {
  config: ["GET", async function (req, res) {
    send(res, 200, { clientId: process.env.GOOGLE_CLIENT_ID || "", codeLogin: ACCESS_CODES.length > 0, open: OPEN_ACCESS });
  }],

  me: ["GET", async function (req, res) {
    const u = currentUser(req);
    if (!u) return send(res, 401, { error: "Not logged in." });
    send(res, 200, { email: u.email, name: u.name, open: !!u.open });
  }],

  login: ["POST", async function (req, res) {
    const b = await readJson(req);
    let user;
    try {
      user = b.code !== undefined ? checkAccessCode(req, b.code) : await verifyGoogle(b.credential);
    } catch (e) {
      return send(res, 401, { error: e.message });
    }
    send(res, 200, user, { "Set-Cookie": cookieHeader(req, makeSession(user), SESSION_SECONDS) });
  }],

  logout: ["POST", async function (req, res) {
    send(res, 200, {}, { "Set-Cookie": cookieHeader(req, "", 0) });
  }],

  make: ["POST", async function (req, res) {
    const user = currentUser(req);
    if (!user) return send(res, 401, { error: "Please log in with Gmail." });
    const body = await readJson(req);
    const description = String(body.description || "").slice(0, 2000).trim();
    if (!description) return send(res, 400, { error: "Describe your app first." });
    const buildLimit = user.open ? OPEN_PER_IP : BUILDS_PER_DAY;
    if (!useQuota(user.email, "build", buildLimit)) {
      return send(res, 429, { error: "You don use your " + buildLimit + " builds for today. Come back tomorrow." });
    }
    if (user.open && !useQuota("ALL", "build", OPEN_DAILY_TOTAL)) {
      return send(res, 429, { error: "Launchly is busy today. Try again tomorrow." });
    }
    const result = await makeApp(description, String(body.lang || "en"));
    const canDeploy = Boolean(process.env.VERCEL_TOKEN) && !user.open;
    result.deployToken = result.works && canDeploy ? deployToken(user.email, result.html) : "";
    send(res, 200, result);
  }],

  bella: ["POST", async function (req, res) {
    const user = currentUser(req);
    if (!user) return send(res, 401, { error: "Please log in with Gmail." });
    const b = await readJson(req);
    const message = String(b.message || "").slice(0, 500).trim();
    if (!message) return send(res, 400, { error: "Type a question for Bella." });
    const history = (Array.isArray(b.history) ? b.history : [])
      .slice(-6)
      .filter(function (h) { return h && (h.role === "user" || h.role === "assistant"); })
      .map(function (h) { return { role: h.role, content: String(h.content || "").slice(0, 500) }; });
    const ctx = {
      description: String(b.description || "").slice(0, 2000),
      works: b.works === true,
      problems: list(b.problems),
    };
    if (!useQuota(user.email, "chat", CHATS_PER_DAY) || (user.open && !useQuota("ALL", "chat", OPEN_DAILY_CHATS))) {
      return send(res, 429, { error: "Bella don reach her limit for today. Come back tomorrow." });
    }
    const reply = await bellaChat(String(b.lang || "en"), ctx, history, message);
    send(res, 200, { reply: reply });
  }],

  deploy: ["POST", async function (req, res) {
    const user = currentUser(req);
    if (!user) return send(res, 401, { error: "Please log in with Gmail." });
    const b = await readJson(req);
    if (user.open) return send(res, 403, { error: "Log in with an access code to publish apps." });
    const html = String(b.html || "");
    if (!html || html.length > 400000) return send(res, 400, { error: "This app is too big to publish." });
    if (!deployTokenOk(user.email, html, String(b.token || ""))) {
      return send(res, 403, { error: "Only apps that Launchly built and passed can be published." });
    }
    if (syntaxProblems(html).length) return send(res, 400, { error: "This app has code errors. Build it again." });
    if (!useQuota(user.email, "deploy", DEPLOYS_PER_DAY)) {
      return send(res, 429, { error: "You don publish " + DEPLOYS_PER_DAY + " apps today. Come back tomorrow." });
    }
    const url = await deployToVercel(html);
    send(res, 200, { url: url });
  }],
};

const fs = require("fs");
const path = require("path");

// One door for everything: the page at "/" and the server calls at "/api?r=<name>"
module.exports = async function (req, res) {
  try {
    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const page = fs.readFileSync(path.join(__dirname, "index.html"));
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.end(page);
    }

    if (url.pathname !== "/api") return send(res, 404, { error: "Not found." });

    const name = url.searchParams.get("r");
    if (!name || !Object.prototype.hasOwnProperty.call(routes, name)) {
      return send(res, 404, { error: "Not found." });
    }
    if (req.method !== routes[name][0]) return send(res, 405, { error: "Method not allowed." });
    await routes[name][1](req, res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
};
