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
// Groq changes its model list from time to time. If GROQ_MODEL is not set, Launchly asks Groq
// which models your key can use today and picks a good one. No more "model does not exist" errors.
let modelCache = "";

async function pickModel() {
  if (process.env.GROQ_MODEL) return process.env.GROQ_MODEL;
  if (modelCache) return modelCache;
  const r = await fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + KEY } });
  if (!r.ok) throw new Error("Groq error " + r.status + " while listing models: " + (await r.text()).slice(0, 200));
  const d = await r.json();
  const ids = (d.data || [])
    .map(function (m) { return String(m.id); })
    .filter(function (id) { return !/whisper|guard|tts|playai|orpheus|embed|moderation|safeguard/i.test(id); });
  if (!ids.length) throw new Error("Your Groq key has no chat models available.");
  const prefs = ["llama-3.3-70b", "llama-4-maverick", "gpt-oss-120b", "llama-4-scout", "kimi", "gpt-oss-20b", "llama-3.1-8b"];
  let chosen = ids[0];
  for (let k = 0; k < prefs.length; k++) {
    const hit = ids.find(function (id) { return id.toLowerCase().indexOf(prefs[k]) >= 0; });
    if (hit) { chosen = hit; break; }
  }
  modelCache = chosen;
  return chosen;
}

// Groq's free plan has a limit per minute. When Groq says "try again in X seconds", Launchly waits
// and continues by itself, instead of failing. waitLeft is how many seconds it may wait in one request.
let waitLeft = 0;
const WAIT_BUDGET = Number(process.env.RATE_WAIT_BUDGET || 35);

function parseWait(text, header) {
  let secs = 0;
  const m = /try again in\s+([0-9a-z.]+)/i.exec(text);
  if (m) {
    const str = m[1].replace(/\.$/, "");
    const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
    let p;
    while ((p = re.exec(str))) {
      const n = parseFloat(p[1]);
      secs += p[2] === "h" ? n * 3600 : p[2] === "m" ? n * 60 : p[2] === "ms" ? n / 1000 : n;
    }
  }
  if (!secs && header && !isNaN(parseFloat(header))) secs = parseFloat(header);
  return secs || 20;
}

async function groqChat(messages, asJson, retried, waited) {
  if (!KEY) throw new Error("The server is missing GROQ_API_KEY.");
  const model = await pickModel();
  const body = { model: model, temperature: 0.2, messages: messages };
  if (asJson) body.response_format = { type: "json_object" };
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text();
    // Too many requests: wait a few seconds and try again, or tell the page how long to wait
    if (r.status === 429) {
      const wait = parseWait(text, r.headers.get("retry-after"));
      if (wait <= 8 && !waited) {
        await new Promise(function (ok) { setTimeout(ok, wait * 1000 + 300); });
        return groqChat(messages, asJson, retried, true);
      }
      const err = new Error("Groq is busy (rate limit).");
      err.retryAfter = wait;
      throw err;
    }
    // Free limit per minute reached: wait as long as Groq asks, then continue
    if (r.status === 429) {
      const m = /try again in ([0-9.]+)\s*(ms|s)/i.exec(text);
      const ask = m ? (m[2].toLowerCase() === "ms" ? parseFloat(m[1]) / 1000 : parseFloat(m[1])) : 8;
      const wait = Math.min(ask + 0.7, 20, waitLeft);
      if (wait > 0 && ask <= waitLeft) {
        waitLeft -= wait;
        await new Promise(function (ok) { setTimeout(ok, wait * 1000); });
        return groqChat(messages, asJson, retried);
      }
      throw new Error("Groq free limit reached for this minute. Wait about one minute, then tap Build again.");
    }
    // The model is gone: forget it, look at the list again, and try once more
    if (r.status === 404 && !retried && !process.env.GROQ_MODEL) {
      modelCache = "";
      return groqChat(messages, asJson, true);
    }
    // This model may not support JSON mode: ask again without it and cut the JSON out of the answer
    if (r.status === 400 && asJson && !retried) {
      const t = await groqChat(messages, false, true);
      const a = t.indexOf("{"), b = t.lastIndexOf("}");
      return a >= 0 && b > a ? t.slice(a, b + 1) : t;
    }
    throw new Error("Groq error " + r.status + ": " + text.slice(0, 300));
  }
  const data = await r.json();
  // Some models print their thinking inside <think> tags. Remove it.
  return String(data.choices[0].message.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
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
  waitLeft = 12;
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
  waitLeft = WAIT_BUDGET;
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
function quotaLeft(email, kind, max) {
  const day = new Date().toISOString().slice(0, 10);
  const u = usage.get(email + ":" + kind);
  return !u || u.day !== day || u.count < max;
}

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
// Accepts yes, Yes, YES, true, 1, on (extra spaces or quotes are ignored)
const OPEN_ACCESS = ["yes", "true", "1", "on"].indexOf(
  String(process.env.OPEN_ACCESS || "").replace(/["']/g, "").trim().toLowerCase()
) >= 0;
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

// Vercel does not allow you to set variables whose names start with VERCEL_, so use LAUNCHLY_VERCEL_TOKEN
const DEPLOY_TOKEN = process.env.LAUNCHLY_VERCEL_TOKEN || process.env.VERCEL_TOKEN || "";
const DEPLOY_TEAM = process.env.LAUNCHLY_TEAM_ID || process.env.VERCEL_TEAM_ID || "";

// ================= 4. PUBLISH TO VERCEL =================

async function deployToVercel(html) {
  const token = DEPLOY_TOKEN;
  if (!token) throw new Error("The server is missing LAUNCHLY_VERCEL_TOKEN.");
  const teamQuery = DEPLOY_TEAM ? "&teamId=" + encodeURIComponent(DEPLOY_TEAM) : "";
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
    send(res, 200, { clientId: process.env.GOOGLE_CLIENT_ID || "", codeLogin: ACCESS_CODES.length > 0, open: OPEN_ACCESS, canPublish: Boolean(DEPLOY_TOKEN) });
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
    const canDeploy = Boolean(DEPLOY_TOKEN) && !user.open;
    result.deployToken = result.works && canDeploy ? deployToken(user.email, result.html) : "";
    send(res, 200, result);
  }],

  step: ["POST", async function (req, res) {
    const user = currentUser(req);
    if (!user) return send(res, 401, { error: "Please log in with Gmail." });
    const b = await readJson(req);
    const action = String(b.action || "");
    const description = String(b.description || "").slice(0, 2000).trim();
    if (!description) return send(res, 400, { error: "Describe your app first." });
    const lang = String(b.lang || "en");
    const limit = (user.open ? OPEN_PER_IP : BUILDS_PER_DAY) * 8;
    const totalLimit = OPEN_DAILY_TOTAL * 8;
    if (!quotaLeft(user.email, "step", limit)) {
      return send(res, 429, { error: "You don use up today's limit. Come back tomorrow." });
    }
    if (user.open && !quotaLeft("ALL", "step", totalLimit)) {
      return send(res, 429, { error: "Launchly is busy today. Try again tomorrow." });
    }
    const plan = {
      features: list(b.plan && b.plan.features),
      screens: list(b.plan && b.plan.screens),
    };
    const html = String(b.html || "").slice(0, 400000);
    const problems = list(b.problems);
    let result;
    if (action === "plan") {
      result = { plan: await planner(description) };
    } else if (action === "build") {
      result = { html: await builder(description, plan) };
    } else if (action === "test") {
      if (!html) return send(res, 400, { error: "Nothing to test yet." });
      const syntax = syntaxProblems(html);
      const rev = await tester(description, plan, html);
      const works = syntax.length === 0 && rev.works;
      result = {
        works: works,
        problems: works ? [] : syntax.concat(rev.missing, rev.issues),
        deployToken: works && DEPLOY_TOKEN && !user.open ? deployToken(user.email, html) : "",
      };
    } else if (action === "fix") {
      if (!html) return send(res, 400, { error: "Nothing to fix yet." });
      result = { html: await fixer(description, plan, html, problems) };
    } else if (action === "explain") {
      const fixes = Math.max(0, Math.min(5, parseInt(b.fixes, 10) || 0));
      result = { message: await bellaVerdict(lang, description, b.works === true, problems, fixes) };
    } else {
      return send(res, 400, { error: "Unknown step." });
    }
    useQuota(user.email, "step", limit);
    if (user.open) useQuota("ALL", "step", totalLimit);
    send(res, 200, result);
  }],

  publish: ["POST", async function (req, res) {
    const user = currentUser(req);
    if (!user) return send(res, 401, { error: "Please log in first." });
    if (user.open) return send(res, 403, { error: "Log in with an access code to publish your code. Open mode cannot publish." });
    if (!DEPLOY_TOKEN) return send(res, 400, { error: "Publishing is not set up yet. The server is missing LAUNCHLY_VERCEL_TOKEN." });
    const b = await readJson(req);
    let html = String(b.html || "").trim();
    if (!html) return send(res, 400, { error: "Paste your code first." });
    if (html.length > 400000) return send(res, 400, { error: "That code is too big. Keep it under 400 KB." });
    if (html.indexOf("<") < 0) {
      return send(res, 400, { error: "This looks like JavaScript, not a web page. Paste a full HTML page (one file with the CSS and JavaScript inside)." });
    }
    if (!/<html[\s>]/i.test(html)) {
      html = '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>My app</title></head><body>\n' + html + "\n</body></html>";
    }
    const problems = syntaxProblems(html);
    if (problems.length) return send(res, 400, { error: "Fix this first: " + problems.join(" ") });
    if (!useQuota(user.email, "deploy", DEPLOYS_PER_DAY)) {
      return send(res, 429, { error: "You don publish " + DEPLOYS_PER_DAY + " apps today. Come back tomorrow." });
    }
    const url = await deployToVercel(html);
    send(res, 200, { url: url });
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

// The page is stored inside this file, so Vercel never needs to find a separate index.html
const PAGE_HTML = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Launchly</title>\n<script src=\"https://accounts.google.com/gsi/client\" async defer></script>\n<style>\n  :root {\n    --bg: #f2f5f1; --card: #ffffff; --text: #18241d; --muted: #5d6b62;\n    --green: #0b6b4f; --green-soft: #dcefe6; --red: #b3261e; --red-soft: #fbe3e1;\n    --gold: #f2b705; --line: #d5ddd7;\n  }\n  @media (prefers-color-scheme: dark) {\n    :root {\n      --bg: #101a15; --card: #18261f; --text: #eaf2ed; --muted: #a2b3a9;\n      --green: #4cc79b; --green-soft: #17372b; --red: #ff8a80; --red-soft: #3b1d1b;\n      --gold: #f2b705; --line: #2c4036;\n    }\n  }\n  * { box-sizing: border-box; }\n  body { margin: 0; background: var(--bg); color: var(--text);\n    font: 17px/1.5 system-ui, -apple-system, \"Segoe UI\", Roboto, sans-serif; }\n  main { max-width: 640px; margin: 0 auto; padding: 24px 18px 60px; }\n  h1 { font-size: 2rem; line-height: 1.15; margin: 8px 0 6px; letter-spacing: -0.5px; }\n  .sub { color: var(--muted); margin: 0 0 22px; }\n  .langs { display: flex; gap: 8px; margin-bottom: 16px; }\n  .langs button { flex: 1; padding: 10px; border-radius: 10px; border: 2px solid var(--line);\n    background: var(--card); color: var(--text); font: inherit; cursor: pointer; }\n  .langs button[aria-pressed=\"true\"] { border-color: var(--green); background: var(--green-soft); font-weight: 700; }\n  textarea { width: 100%; min-height: 130px; padding: 14px; border-radius: 12px; border: 2px solid var(--line);\n    background: var(--card); color: var(--text); font: inherit; resize: vertical; }\n  textarea:focus, button:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }\n  .go { width: 100%; margin-top: 12px; padding: 16px; border: 0; border-radius: 12px;\n    background: var(--green); color: #fff; font: inherit; font-weight: 700; font-size: 1.05rem; cursor: pointer; }\n  .go:disabled { opacity: .6; cursor: wait; }\n  #status { margin: 18px 0; color: var(--muted); min-height: 1.5em; }\n  .verdict { border-radius: 14px; padding: 16px 18px; margin: 16px 0; }\n  .verdict.yes { background: var(--green-soft); border: 2px solid var(--green); }\n  .verdict.no { background: var(--red-soft); border: 2px solid var(--red); }\n  .verdict h2 { margin: 0 0 6px; font-size: 1.25rem; }\n  .verdict ul { margin: 8px 0 0; padding-left: 20px; }\n  iframe { width: 100%; height: 520px; border: 2px solid var(--line); border-radius: 12px; background: #fff; }\n  .dl { margin-top: 10px; padding: 12px 16px; border-radius: 10px; border: 2px solid var(--green);\n    background: transparent; color: var(--green); font: inherit; font-weight: 700; cursor: pointer; }\n  .team { color: var(--muted); font-size: .9rem; margin: 0 0 12px; }\n  .bella { background: var(--card); border: 2px solid var(--line); border-radius: 14px; padding: 14px 16px; margin: 0 0 16px; }\n  .bella strong { color: var(--green); }\n  .bella p { margin: 6px 0; }\n  .m.you { color: var(--muted); }\n  .ask { display: flex; gap: 8px; margin-top: 10px; }\n  .ask input { flex: 1; min-width: 0; padding: 12px; border-radius: 10px; border: 2px solid var(--line);\n    background: var(--bg); color: var(--text); font: inherit; }\n  .ask button { padding: 12px 16px; border: 0; border-radius: 10px; background: var(--green); color: #fff;\n    font: inherit; font-weight: 700; cursor: pointer; }\n  .ask input:focus, .ask button:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }\n  .who { display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--muted); margin: 0 0 12px; }\n  .link { background: none; border: 0; color: var(--green); font: inherit; font-weight: 700; cursor: pointer; text-decoration: underline; }\n  #login { background: var(--card); border: 2px solid var(--line); border-radius: 14px; padding: 18px; }\n  #loginErr { color: var(--red); margin: 10px 0 0; }\n  #liveLink { color: var(--green); font-weight: 700; word-break: break-all; }\n  #launchMsg { color: var(--muted); }\n  #codeInput { width: 100%; padding: 12px; margin-top: 10px; border-radius: 10px; border: 2px solid var(--line);\n    background: var(--bg); color: var(--text); font: inherit; }\n  #codeInput:focus { outline: 3px solid var(--gold); outline-offset: 2px; }\n  .modes { display: flex; gap: 8px; margin: 0 0 14px; }\n  .mode { flex: 1; padding: 12px 8px; border-radius: 10px; border: 2px solid var(--line); background: var(--card);\n    color: var(--text); font: inherit; font-weight: 700; cursor: pointer; }\n  .mode.on { border-color: var(--green); background: var(--green-soft); }\n  #pubCode { min-height: 240px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: .85rem; }\n  .row2 { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }\n  #pubMsg { color: var(--muted); }\n  #pubLink { color: var(--green); font-weight: 700; word-break: break-all; }\n  [hidden] { display: none !important; }\n</style>\n</head>\n<body>\n<main>\n  <h1 id=\"title\"></h1>\n  <p class=\"sub\" id=\"sub\"></p>\n\n  <div class=\"langs\" role=\"group\" aria-label=\"Language\">\n    <button data-l=\"en\">English</button>\n    <button data-l=\"pcm\">Pidgin</button>\n    <button data-l=\"ha\">Hausa</button>\n  </div>\n\n  <section id=\"login\">\n    <p id=\"loginText\"></p>\n    <div id=\"gbtn\"></div>\n    <div id=\"codeBox\" hidden>\n      <input id=\"codeInput\" type=\"password\" autocomplete=\"off\" maxlength=\"200\">\n      <button class=\"go\" id=\"codeBtn\"></button>\n    </div>\n    <p id=\"loginErr\" role=\"alert\"></p>\n  </section>\n\n  <div id=\"app\" hidden>\n  <p class=\"who\"><span id=\"who\"></span> <button class=\"link\" id=\"logout\"></button></p>\n  <div class=\"modes\" role=\"group\" aria-label=\"Mode\">\n    <button class=\"mode on\" id=\"modeBuild\"></button>\n    <button class=\"mode\" id=\"modePublish\"></button>\n  </div>\n  <div id=\"buildPane\">\n  <textarea id=\"desc\"></textarea>\n  <button class=\"go\" id=\"go\"></button>\n  <div id=\"status\" role=\"status\"></div>\n  <button class=\"dl\" id=\"resumeBtn\" hidden></button>\n\n  <div id=\"result\" hidden>\n    <div class=\"verdict\" id=\"verdict\">\n      <h2 id=\"vtitle\"></h2>\n      <div id=\"vtext\"></div>\n      <ul id=\"vlist\"></ul>\n    </div>\n    <p class=\"team\" id=\"team\"></p>\n    <div class=\"bella\">\n      <strong>Bella</strong>\n      <p id=\"bmsg\"></p>\n      <div id=\"chat\"></div>\n      <div class=\"ask\">\n        <input id=\"q\" type=\"text\" maxlength=\"500\">\n        <button id=\"send\"></button>\n      </div>\n    </div>\n    <iframe id=\"preview\" sandbox=\"allow-scripts\" title=\"App preview\"></iframe>\n    <button class=\"dl\" id=\"dl\"></button>\n    <div id=\"launch\" hidden>\n      <button class=\"go\" id=\"launchBtn\"></button>\n      <p id=\"launchMsg\" role=\"status\"></p>\n      <p id=\"liveBox\" hidden><a id=\"liveLink\" target=\"_blank\" rel=\"noopener\"></a> <button class=\"link\" id=\"copyBtn\"></button></p>\n    </div>\n  </div>\n  </div>\n  <div id=\"publishPane\" hidden>\n    <p class=\"sub\" id=\"pubHint\"></p>\n    <textarea id=\"pubCode\" spellcheck=\"false\" autocapitalize=\"off\" autocomplete=\"off\"></textarea>\n    <input type=\"file\" id=\"pubFile\" accept=\".html,.htm,text/html\" hidden>\n    <div class=\"row2\">\n      <button class=\"dl\" id=\"pubPick\"></button>\n      <button class=\"dl\" id=\"pubPreviewBtn\"></button>\n    </div>\n    <button class=\"go\" id=\"pubGo\"></button>\n    <p id=\"pubMsg\" role=\"status\"></p>\n    <p id=\"pubLive\" hidden><a id=\"pubLink\" target=\"_blank\" rel=\"noopener\"></a> <button class=\"link\" id=\"pubCopy\"></button></p>\n    <iframe id=\"pubPreview\" sandbox=\"allow-scripts\" title=\"Preview\" hidden></iframe>\n  </div>\n  </div>\n</main>\n\n<script>\nvar T = {\n  en: {\n    title: \"Launchly\",\n    sub: \"Tell us what your app should do. We build it, test it, and fix it.\",\n    ph: \"Example: I want an app for my boutique where people can see clothes, buy clothes, and pay by bank transfer.\",\n    go: \"Build my app\",\n    working: \"Building and checking your app. This can take a minute...\",\n    yes: \"Yes, this app will work for you.\",\n    yesText: \"All your features are in. You can launch it.\",\n    no: \"No, this app is not ready yet.\",\n    noText: \"We tried to fix it, but these problems remain:\",\n    fixed: \"Fixed automatically: \",\n    dl: \"Download app\",\n    ask: \"Ask Bella anything about your app\",\n    send: \"Ask\",\n    team: \"5 AIs worked on this: Planner, Builder, Tester, Fixer and Bella.\",\n    launch: \"Launch live on Vercel\",\n    launching: \"Publishing your app. Wait small...\",\n    live: \"Your app is live:\",\n    copy: \"Copy link\",\n    copied: \"Copied\",\n    s_plan: \"Step 1: Planner is reading your idea...\",\n    s_build: \"Step 2: Builder is writing your app...\",\n    s_test: \"Step 3: Tester is checking your app...\",\n    s_fix: \"Fixer is repairing problems...\",\n    s_explain: \"Bella is writing your result...\",\n    waiting: \"Groq is busy. Waiting {n}s, then I continue by myself...\",\n    daily: \"Groq daily limit reached. Come back in about {t}.\",\n    busy: \"Groq is very busy.\",\n    saved: \"Your progress is saved. Tap Continue to carry on.\",\n    resume: \"Continue where it stopped\",\n    modeBuild: \"Build with AI\",\n    modePublish: \"Publish my code\",\n    pubHint: \"Paste your web page code (one HTML file), or pick a .html file. We put it online and give you a live link.\",\n    pubPh: \"Paste your HTML code here...\",\n    pubPick: \"Pick .html file\",\n    pubPreview: \"Preview\",\n    pubGo: \"Publish live on Vercel\",\n    pubEmpty: \"Paste your code first.\",\n    pubNoLogin: \"Log in with an access code to publish. Open mode cannot publish.\",\n    pubBig: \"That file is too big. Keep it under 400 KB.\",\n    pubLive: \"Your code is live:\",\n    loginCode: \"Enter your access code to start.\",\n    codeHint: \"Access code\",\n    codeBtn: \"Enter\",\n    login: \"Log in with your Gmail to start.\",\n    logout: \"Log out\",\n    err: \"Something went wrong: \"\n  },\n  pcm: {\n    title: \"Launchly\",\n    sub: \"Tell us wetin your app go do. We go build am, test am, and fix am.\",\n    ph: \"Example: I want app for my boutique, wey people fit see clothes, buy clothes, pay with transfer.\",\n    go: \"Build my app\",\n    working: \"We dey build and check your app. E fit take small time...\",\n    yes: \"Yes, this app go work for you.\",\n    yesText: \"All wetin you ask for dey inside. You fit launch am.\",\n    no: \"No, this app never ready.\",\n    noText: \"We try fix am, but these problems still dey:\",\n    fixed: \"We don fix am by ourselves: \",\n    dl: \"Download app\",\n    ask: \"Ask Bella anything about your app\",\n    send: \"Ask\",\n    team: \"5 AI dey work for you: Planner, Builder, Tester, Fixer and Bella.\",\n    launch: \"Launch live on Vercel\",\n    launching: \"We dey publish your app. Wait small...\",\n    live: \"Your app don dey live:\",\n    copy: \"Copy link\",\n    copied: \"Copied\",\n    s_plan: \"Step 1: Planner dey read your idea...\",\n    s_build: \"Step 2: Builder dey write your app...\",\n    s_test: \"Step 3: Tester dey check your app...\",\n    s_fix: \"Fixer dey repair the problems...\",\n    s_explain: \"Bella dey write your result...\",\n    waiting: \"Groq dey busy. We go wait {n}s, then we go continue by ourselves...\",\n    daily: \"Groq daily limit don finish. Come back after about {t}.\",\n    busy: \"Groq dey very busy.\",\n    saved: \"Your progress dey saved. Tap Continue make we carry on.\",\n    resume: \"Continue from where e stop\",\n    modeBuild: \"Build with AI\",\n    modePublish: \"Publish my code\",\n    pubHint: \"Paste your web page code (one HTML file), or pick a .html file. We go put am online and give you a live link.\",\n    pubPh: \"Paste your HTML code here...\",\n    pubPick: \"Pick .html file\",\n    pubPreview: \"Preview\",\n    pubGo: \"Publish live on Vercel\",\n    pubEmpty: \"Paste your code first.\",\n    pubNoLogin: \"Log in with access code to publish. Open mode no fit publish.\",\n    pubBig: \"That file too big. Make am under 400 KB.\",\n    pubLive: \"Your code don dey live:\",\n    loginCode: \"Put your access code make we start.\",\n    codeHint: \"Access code\",\n    codeBtn: \"Enter\",\n    login: \"Log in with your Gmail make we start.\",\n    logout: \"Log out\",\n    err: \"Wahala dey: \"\n  },\n  ha: {\n    title: \"Launchly\",\n    sub: \"Gaya mana abin da app dinka zai yi. Za mu gina shi, mu gwada shi, mu gyara shi.\",\n    ph: \"Misali: Ina son app na boutique dina, inda mutane za su ga kaya, su saya, su biya ta transfer.\",\n    go: \"Gina app dina\",\n    working: \"Muna ginawa da dubawa. Zai dauki 'yan lokaci...\",\n    yes: \"Eh, wannan app zai yi aiki.\",\n    yesText: \"Duk abubuwan da ka nema suna ciki. Za ka iya kaddamar da shi.\",\n    no: \"A'a, wannan app bai kammala ba tukuna.\",\n    noText: \"Mun yi kokarin gyarawa, amma wadannan matsalolin sun rage:\",\n    fixed: \"An gyara kai tsaye: \",\n    dl: \"Sauke app\",\n    ask: \"Tambayi Bella game da app dinka\",\n    send: \"Tambaya\",\n    team: \"AI guda 5 sun yi aiki: Planner, Builder, Tester, Fixer da Bella.\",\n    launch: \"Kaddamar da shi a Vercel\",\n    launching: \"Muna wallafa app dinka. Jira kadan...\",\n    live: \"App dinka yana nan kai tsaye:\",\n    copy: \"Kwafi link\",\n    copied: \"An kwafa\",\n    s_plan: \"Mataki na 1: Planner yana karanta ra'ayinka...\",\n    s_build: \"Mataki na 2: Builder yana rubuta app dinka...\",\n    s_test: \"Mataki na 3: Tester yana duba app dinka...\",\n    s_fix: \"Fixer yana gyara matsalolin...\",\n    s_explain: \"Bella tana rubuta sakamakon...\",\n    waiting: \"Groq yana cikin aiki. Muna jira {n}s, sannan mu ci gaba...\",\n    daily: \"Iyakar Groq ta yau ta cika. Dawo bayan kusan {t}.\",\n    busy: \"Groq yana cikin aiki sosai.\",\n    saved: \"An ajiye ci gabanka. Danna Continue domin ci gaba.\",\n    resume: \"Ci gaba daga inda ya tsaya\",\n    modeBuild: \"Gina da AI\",\n    modePublish: \"Wallafa code dina\",\n    pubHint: \"Manna code din shafin yanar gizonka (fayil HTML guda daya), ko ka zabi fayil .html. Za mu saka shi a intanet mu ba ka link.\",\n    pubPh: \"Manna code din HTML dinka a nan...\",\n    pubPick: \"Zabi fayil .html\",\n    pubPreview: \"Duba\",\n    pubGo: \"Wallafa a Vercel\",\n    pubEmpty: \"Manna code dinka tukuna.\",\n    pubNoLogin: \"Shiga da lambar shiga domin wallafawa. Open mode ba zai iya wallafawa ba.\",\n    pubBig: \"Wannan fayil ya yi girma. Ka rage shi kasa da 400 KB.\",\n    pubLive: \"Code dinka yana nan kai tsaye:\",\n    loginCode: \"Shigar da lambar shiga domin farawa.\",\n    codeHint: \"Lambar shiga\",\n    codeBtn: \"Shiga\",\n    login: \"Shiga da Gmail dinka domin farawa.\",\n    logout: \"Fita\",\n    err: \"An samu matsala: \"\n  }\n};\n\nvar lang = \"pcm\";\nvar lastHtml = \"\";\nvar ctx = { description: \"\", works: false, problems: [] };\nvar chatHistory = [];\nvar $ = function (id) { return document.getElementById(id); };\n\nfunction applyLang() {\n  var t = T[lang];\n  document.documentElement.lang = lang === \"ha\" ? \"ha\" : \"en\";\n  $(\"title\").textContent = t.title;\n  $(\"sub\").textContent = t.sub;\n  $(\"desc\").placeholder = t.ph;\n  $(\"go\").textContent = t.go;\n  $(\"dl\").textContent = t.dl;\n  $(\"q\").placeholder = t.ask;\n  $(\"send\").textContent = t.send;\n  $(\"team\").textContent = t.team;\n  $(\"loginText\").textContent = (CODE_LOGIN && !GOOGLE_CLIENT_ID) ? t.loginCode : t.login;\n  $(\"codeInput\").placeholder = t.codeHint;\n  $(\"codeBtn\").textContent = t.codeBtn;\n  $(\"logout\").textContent = t.logout;\n  $(\"resumeBtn\").textContent = t.resume;\n  $(\"launchBtn\").textContent = t.launch;\n  $(\"copyBtn\").textContent = t.copy;\n  $(\"modeBuild\").textContent = t.modeBuild;\n  $(\"modePublish\").textContent = t.modePublish;\n  $(\"pubHint\").textContent = t.pubHint;\n  $(\"pubCode\").placeholder = t.pubPh;\n  $(\"pubPick\").textContent = t.pubPick;\n  $(\"pubPreviewBtn\").textContent = t.pubPreview;\n  $(\"pubGo\").textContent = t.pubGo;\n  $(\"pubCopy\").textContent = t.copy;\n  document.querySelectorAll(\".langs button\").forEach(function (b) {\n    b.setAttribute(\"aria-pressed\", String(b.dataset.l === lang));\n  });\n}\n\ndocument.querySelectorAll(\".langs button\").forEach(function (b) {\n  b.addEventListener(\"click\", function () { lang = b.dataset.l; applyLang(); });\n});\n\nvar JOB_KEY = \"launchly.job\";\nfunction saveJob(job) { try { localStorage.setItem(JOB_KEY, JSON.stringify(job)); } catch (e) {} }\nfunction loadJob() {\n  try { var j = JSON.parse(localStorage.getItem(JOB_KEY) || \"null\"); return j && j.description ? j : null; }\n  catch (e) { return null; }\n}\nfunction clearJob() { try { localStorage.removeItem(JOB_KEY); } catch (e) {} }\nfunction sleep(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }\nfunction niceTime(sec) {\n  var h = Math.floor(sec / 3600), m = Math.ceil((sec % 3600) / 60);\n  return h ? h + \" hour\" + (h > 1 ? \"s \" : \" \") + m + \" min\" : m + \" min\";\n}\n\n// One small step at a time. If Groq says \"too busy\", we wait and carry on from the same step.\nasync function callStep(body) {\n  var t = T[lang];\n  for (var attempt = 0; attempt < 8; attempt++) {\n    var r = await fetch(\"/api?r=step\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify(body)\n    });\n    var d = await r.json();\n    if (r.status === 401) showLogin();\n    if (r.status === 429 && d.retryAfter) {\n      if (d.retryAfter > 90) throw new Error(t.daily.replace(\"{t}\", niceTime(d.retryAfter)));\n      for (var s = Math.ceil(d.retryAfter) + 1; s > 0; s--) {\n        $(\"status\").textContent = t.waiting.replace(\"{n}\", s);\n        await sleep(1000);\n      }\n      continue;\n    }\n    if (!r.ok) throw new Error(d.error || r.status);\n    return d;\n  }\n  throw new Error(t.busy);\n}\n\nfunction showResult(job) {\n  var t = T[lang];\n  lastHtml = job.html;\n  $(\"verdict\").className = \"verdict \" + (job.works ? \"yes\" : \"no\");\n  $(\"vtitle\").textContent = (job.works ? \"\u2705 \" : \"\u274c \") + (job.works ? t.yes : t.no);\n  var text = job.works ? t.yesText : t.noText;\n  if (job.fixes > 0 && job.works) text += \" \" + t.fixed + job.fixes + \"x\";\n  $(\"vtext\").textContent = text;\n  var list = $(\"vlist\");\n  list.innerHTML = \"\";\n  (job.works ? [] : job.problems).forEach(function (p) {\n    var li = document.createElement(\"li\");\n    li.textContent = p;\n    list.appendChild(li);\n  });\n  ctx = { description: job.description, works: job.works, problems: job.problems };\n  chatHistory = [];\n  $(\"chat\").innerHTML = \"\";\n  $(\"bmsg\").textContent = job.message;\n  deployToken = job.deployToken || \"\";\n  $(\"launch\").hidden = !(job.works && deployToken);\n  $(\"liveBox\").hidden = true;\n  $(\"launchMsg\").textContent = \"\";\n  $(\"preview\").srcdoc = job.html;\n  $(\"result\").hidden = false;\n  $(\"status\").textContent = \"\";\n}\n\nasync function runJob(job) {\n  var t = T[lang], d;\n  $(\"go\").disabled = true;\n  $(\"resumeBtn\").hidden = true;\n  $(\"result\").hidden = true;\n  try {\n    if (!job.plan) {\n      $(\"status\").textContent = t.s_plan;\n      d = await callStep({ action: \"plan\", description: job.description, lang: job.lang });\n      job.plan = d.plan; saveJob(job);\n    }\n    if (!job.html) {\n      $(\"status\").textContent = t.s_build;\n      d = await callStep({ action: \"build\", description: job.description, lang: job.lang, plan: job.plan });\n      job.html = d.html; saveJob(job);\n    }\n    while (true) {\n      if (job.works === null) {\n        $(\"status\").textContent = t.s_test;\n        d = await callStep({ action: \"test\", description: job.description, lang: job.lang, plan: job.plan, html: job.html });\n        job.works = d.works; job.problems = d.problems; job.deployToken = d.deployToken || \"\"; saveJob(job);\n      }\n      if (job.works || job.fixes >= 2) break;\n      $(\"status\").textContent = t.s_fix;\n      d = await callStep({ action: \"fix\", description: job.description, lang: job.lang, plan: job.plan, html: job.html, problems: job.problems });\n      job.html = d.html; job.fixes++; job.works = null; saveJob(job);\n    }\n    if (!job.message) {\n      $(\"status\").textContent = t.s_explain;\n      d = await callStep({ action: \"explain\", description: job.description, lang: job.lang, works: job.works, problems: job.problems, fixes: job.fixes });\n      job.message = d.message; saveJob(job);\n    }\n    showResult(job);\n    clearJob();\n  } catch (e) {\n    $(\"status\").textContent = t.err + e.message + \" \" + t.saved;\n    $(\"resumeBtn\").hidden = false;\n  } finally {\n    $(\"go\").disabled = false;\n  }\n}\n\n$(\"go\").addEventListener(\"click\", function () {\n  var description = $(\"desc\").value.trim();\n  if (!description) { $(\"desc\").focus(); return; }\n  var job = { description: description, lang: lang, plan: null, html: \"\", works: null, problems: [], fixes: 0, deployToken: \"\", message: \"\" };\n  saveJob(job);\n  runJob(job);\n});\n\n$(\"resumeBtn\").addEventListener(\"click\", function () {\n  var job = loadJob();\n  if (job) runJob(job); else $(\"resumeBtn\").hidden = true;\n});\n\n$(\"dl\").addEventListener(\"click\", function () {\n  var blob = new Blob([lastHtml], { type: \"text/html\" });\n  var a = document.createElement(\"a\");\n  a.href = URL.createObjectURL(blob);\n  a.download = \"my-app.html\";\n  a.click();\n});\n\nfunction addMsg(who, text) {\n  var p = document.createElement(\"p\");\n  p.className = \"m \" + who;\n  p.textContent = (who === \"bella\" ? \"Bella: \" : \"\") + text;\n  $(\"chat\").appendChild(p);\n}\n\nasync function askBella() {\n  var q = $(\"q\").value.trim();\n  if (!q) return;\n  addMsg(\"you\", q);\n  $(\"q\").value = \"\";\n  $(\"send\").disabled = true;\n  try {\n    var r = await fetch(\"/api?r=bella\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({\n        lang: lang, description: ctx.description, works: ctx.works,\n        problems: ctx.problems, history: chatHistory, message: q\n      })\n    });\n    var d = await r.json();\n    if (!r.ok) throw new Error(d.error || r.status);\n    addMsg(\"bella\", d.reply);\n    chatHistory.push({ role: \"user\", content: q }, { role: \"assistant\", content: d.reply });\n  } catch (e) {\n    addMsg(\"bella\", T[lang].err + e.message);\n  } finally {\n    $(\"send\").disabled = false;\n  }\n}\n$(\"send\").addEventListener(\"click\", askBella);\n$(\"q\").addEventListener(\"keydown\", function (e) { if (e.key === \"Enter\") askBella(); });\n\nvar GOOGLE_CLIENT_ID = \"\";\nvar OPEN_USER = false;\nvar deployToken = \"\";\n\nfunction showApp(user) {\n  $(\"login\").hidden = true;\n  $(\"app\").hidden = false;\n  $(\"who\").textContent = user.name;\n  $(\"logout\").hidden = !!user.open;\n  OPEN_USER = !!user.open;\n  var saved = loadJob();\n  if (saved) { $(\"resumeBtn\").hidden = false; if (!$(\"desc\").value) $(\"desc\").value = saved.description; }\n}\n\nfunction showLogin() {\n  $(\"app\").hidden = true;\n  $(\"result\").hidden = true;\n  $(\"login\").hidden = false;\n}\n\nasync function onGoogle(resp) {\n  $(\"loginErr\").textContent = \"\";\n  try {\n    var r = await fetch(\"/api?r=login\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({ credential: resp.credential })\n    });\n    var d = await r.json();\n    if (!r.ok) throw new Error(d.error || r.status);\n    showApp(d);\n  } catch (e) {\n    $(\"loginErr\").textContent = T[lang].err + e.message;\n  }\n}\n\nvar CODE_LOGIN = false;\n\nasync function initGoogle() {\n  if (!GOOGLE_CLIENT_ID && !CODE_LOGIN) {\n    try {\n      var c = await fetch(\"/api?r=config\");\n      var cfg = await c.json();\n      GOOGLE_CLIENT_ID = cfg.clientId || \"\";\n      CODE_LOGIN = !!cfg.codeLogin;\n    } catch (e) {}\n    $(\"codeBox\").hidden = !CODE_LOGIN;\n    applyLang();\n    if (!GOOGLE_CLIENT_ID && !CODE_LOGIN) {\n      $(\"loginErr\").textContent = T[lang].err + \"Login is not set up.\";\n      return;\n    }\n  }\n  if (!GOOGLE_CLIENT_ID) return;\n  if (!window.google || !google.accounts) { setTimeout(initGoogle, 200); return; }\n  google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: onGoogle });\n  google.accounts.id.renderButton($(\"gbtn\"), { theme: \"outline\", size: \"large\", text: \"continue_with\", width: 280 });\n}\n\nasync function codeLogin() {\n  var code = $(\"codeInput\").value.trim();\n  if (!code) return;\n  $(\"loginErr\").textContent = \"\";\n  $(\"codeBtn\").disabled = true;\n  try {\n    var r = await fetch(\"/api?r=login\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({ code: code })\n    });\n    var d = await r.json();\n    if (!r.ok) throw new Error(d.error || r.status);\n    $(\"codeInput\").value = \"\";\n    showApp(d);\n  } catch (e) {\n    $(\"loginErr\").textContent = T[lang].err + e.message;\n  } finally {\n    $(\"codeBtn\").disabled = false;\n  }\n}\n$(\"codeBtn\").addEventListener(\"click\", codeLogin);\n$(\"codeInput\").addEventListener(\"keydown\", function (e) { if (e.key === \"Enter\") codeLogin(); });\n\n$(\"logout\").addEventListener(\"click\", async function () {\n  await fetch(\"/api?r=logout\", { method: \"POST\" });\n  if (window.google && google.accounts) google.accounts.id.disableAutoSelect();\n  showLogin();\n});\n\n$(\"launchBtn\").addEventListener(\"click\", async function () {\n  var t = T[lang];\n  $(\"launchBtn\").disabled = true;\n  $(\"liveBox\").hidden = true;\n  $(\"launchMsg\").textContent = t.launching;\n  try {\n    var r = await fetch(\"/api?r=deploy\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({ html: lastHtml, token: deployToken })\n    });\n    var d = await r.json();\n    if (r.status === 401) showLogin();\n    if (!r.ok) throw new Error(d.error || r.status);\n    $(\"liveLink\").href = d.url;\n    $(\"liveLink\").textContent = d.url;\n    $(\"liveBox\").hidden = false;\n    $(\"launchMsg\").textContent = t.live;\n  } catch (e) {\n    $(\"launchMsg\").textContent = t.err + e.message;\n  } finally {\n    $(\"launchBtn\").disabled = false;\n  }\n});\n\n$(\"copyBtn\").addEventListener(\"click\", function () {\n  navigator.clipboard.writeText($(\"liveLink\").href).then(function () {\n    $(\"copyBtn\").textContent = T[lang].copied;\n    setTimeout(function () { $(\"copyBtn\").textContent = T[lang].copy; }, 1500);\n  });\n});\n\nfunction setMode(m) {\n  $(\"buildPane\").hidden = m !== \"build\";\n  $(\"publishPane\").hidden = m !== \"publish\";\n  $(\"modeBuild\").classList.toggle(\"on\", m === \"build\");\n  $(\"modePublish\").classList.toggle(\"on\", m === \"publish\");\n  if (m === \"publish\" && OPEN_USER) $(\"pubMsg\").textContent = T[lang].pubNoLogin;\n  else if (m === \"publish\") $(\"pubMsg\").textContent = \"\";\n}\n$(\"modeBuild\").addEventListener(\"click\", function () { setMode(\"build\"); });\n$(\"modePublish\").addEventListener(\"click\", function () { setMode(\"publish\"); });\n\nfunction prepPage(code) {\n  code = code.trim();\n  if (/<html[\\s>]/i.test(code)) return code;\n  return '<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>My app</title></head><body>' + code + '</body></html>';\n}\n\n$(\"pubPick\").addEventListener(\"click\", function () { $(\"pubFile\").click(); });\n$(\"pubFile\").addEventListener(\"change\", async function () {\n  var f = $(\"pubFile\").files && $(\"pubFile\").files[0];\n  if (!f) return;\n  if (f.size > 400000) { $(\"pubMsg\").textContent = T[lang].pubBig; $(\"pubFile\").value = \"\"; return; }\n  $(\"pubCode\").value = await f.text();\n  $(\"pubMsg\").textContent = \"\";\n  $(\"pubFile\").value = \"\";\n});\n\n$(\"pubPreviewBtn\").addEventListener(\"click\", function () {\n  var code = $(\"pubCode\").value;\n  if (!code.trim()) { $(\"pubMsg\").textContent = T[lang].pubEmpty; return; }\n  $(\"pubPreview\").srcdoc = prepPage(code);\n  $(\"pubPreview\").hidden = false;\n});\n\n$(\"pubGo\").addEventListener(\"click\", async function () {\n  var t = T[lang], code = $(\"pubCode\").value;\n  if (!code.trim()) { $(\"pubMsg\").textContent = t.pubEmpty; $(\"pubCode\").focus(); return; }\n  $(\"pubGo\").disabled = true;\n  $(\"pubLive\").hidden = true;\n  $(\"pubMsg\").textContent = t.launching;\n  try {\n    var r = await fetch(\"/api?r=publish\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({ html: code })\n    });\n    var d = await r.json();\n    if (r.status === 401) showLogin();\n    if (!r.ok) throw new Error(d.error || r.status);\n    $(\"pubLink\").href = d.url;\n    $(\"pubLink\").textContent = d.url;\n    $(\"pubLive\").hidden = false;\n    $(\"pubMsg\").textContent = t.pubLive;\n  } catch (e) {\n    $(\"pubMsg\").textContent = t.err + e.message;\n  } finally {\n    $(\"pubGo\").disabled = false;\n  }\n});\n\n$(\"pubCopy\").addEventListener(\"click\", function () {\n  navigator.clipboard.writeText($(\"pubLink\").href).then(function () {\n    $(\"pubCopy\").textContent = T[lang].copied;\n    setTimeout(function () { $(\"pubCopy\").textContent = T[lang].copy; }, 1500);\n  });\n});\n\napplyLang();\nfetch(\"/api?r=me\")\n  .then(function (r) { return r.ok ? r.json() : null; })\n  .then(function (u) { if (u) showApp(u); });\ninitGoogle();\n</script>\n</body>\n</html>";

// One door for everything: the page at "/" and the server calls at "/api?r=<name>"
module.exports = async function (req, res) {
  try {
    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const page = PAGE_HTML;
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
    if (e && e.retryAfter) return send(res, 429, { error: e.message, retryAfter: e.retryAfter });
    send(res, 500, { error: e.message });
  }
};
