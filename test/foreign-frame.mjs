// End-to-end check of "Capture covered windows" on a page where another
// extension has an iframe, as password managers do: Chrome then refuses the
// debugger for that tab. Same set-up as allow-list.mjs: Chrome for Testing and
// a throwaway daemon.
//
//   node test/foreign-frame.mjs --chrome PATH [--tabshot BIN]
//
// No window is really covered here. The mark tabshot leaves on a covered tab is
// set by hand, and a failing normal capture is a stand-in; the refused debugger
// is Chrome's own.
import { createRequire } from "node:module";
import { spawn, execFile } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { chromium } = createRequire(path.join(REPO, "store/screenshots/src/package.json"))("playwright-core");
const opt = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const CHROME = opt("chrome", "");
const TABSHOT = opt("tabshot", "tabshot");
const PORT = 47897;
const WEB = 8767;
if (!CHROME) { console.error("pass --chrome PATH (Chrome for Testing)"); process.exit(2); }

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "tabshot-frame-"));
const EXT = path.join(WORK, "ext");
fs.cpSync(path.join(REPO, "extension"), EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
mf.host_permissions.push("<all_urls>");
fs.writeFileSync(path.join(EXT, "manifest.json"), JSON.stringify(mf));

// The password manager: puts its own page into /login as an iframe.
const OTHER = path.join(WORK, "other");
fs.mkdirSync(OTHER);
fs.writeFileSync(path.join(OTHER, "manifest.json"), JSON.stringify({
  manifest_version: 3, name: "other", version: "1",
  content_scripts: [{ matches: ["http://*/login"], js: ["c.js"] }],
  web_accessible_resources: [{ resources: ["menu.html"], matches: ["<all_urls>"] }],
}));
fs.writeFileSync(path.join(OTHER, "menu.html"), "menu");
fs.writeFileSync(path.join(OTHER, "c.js"), 'const f = document.createElement("iframe"); f.src = chrome.runtime.getURL("menu.html"); document.body.append(f);');

const token = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "tabshot/token"), "utf8").trim();
const web = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<body><h1>${req.url}</h1><input>`);
}).listen(WEB, "127.0.0.1");
const daemon = spawn(TABSHOT, ["serve", "--port", String(PORT)], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (...args) => new Promise((resolve) => execFile(TABSHOT, [args[0], "--port", String(PORT), ...args.slice(1)], { cwd: WORK, encoding: "utf8" },
  (e, so, se) => resolve({ ok: !e, out: (so + se).trim() })));
let passed = 0, failed = 0;
function check(name, ok, got) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — got ${JSON.stringify(got)}`}`);
}

let ctx;
try {
  await sleep(800);
  ctx = await chromium.launchPersistentContext(path.join(WORK, "profile"), {
    executablePath: CHROME, headless: false, viewport: { width: 900, height: 900 },
    args: ["--headless=new", `--disable-extensions-except=${EXT},${OTHER}`, `--load-extension=${EXT},${OTHER}`,
      "--disable-features=LocalNetworkAccessChecks,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      `--host-resolver-rules=MAP example.com 127.0.0.1:${WEB}`],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate((c) => chrome.storage.local.set(c), { token, port: PORT, domains: ["example.com"], coveredCapture: true });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json()).catch(() => ({}))).extension_connected;
    if (!up) await sleep(500);
  }
  if (!up) throw new Error("the extension never reached the daemon");
  const mark = () => sw.evaluate(async () => {
    for (const t of await chrome.tabs.query({ url: "*://example.com/*" })) await markCovered(t.id);
  });

  let r = await cli("open", "--url=http://example.com/plain");
  await mark();
  r = await cli("shot", "--domain=example.com", "--out=a.png");
  check("a covered window without such a frame still goes through the debugger", r.ok && /taken through the debugger/.test(r.out), r.out);
  await mark();
  r = await cli("open", "--url=http://example.com/plain2", "--shot=b.png");
  check("so does open --shot", r.ok && /taken through the debugger/.test(r.out), r.out);

  await cli("open", "--url=http://example.com/login");
  const raw = await sw.evaluate(async () => {
    const [t] = await chrome.tabs.query({ url: "*://example.com/login" });
    return chrome.debugger.attach({ tabId: t.id }, "1.3").then(() => "attached", (e) => e.message);
  });
  check("Chrome refuses the debugger there", /chrome-extension:/.test(raw), raw);

  await mark();
  r = await cli("shot", "--domain=example.com", "--out=c.png");
  check("shot falls back to the normal capture", r.ok && fs.existsSync(path.join(WORK, "c.png")), r.out);
  check("and says the frame may be old, and why", /may be an old one/.test(r.out) && /another extension/.test(r.out), r.out);
  await mark();
  r = await cli("open", "--url=http://example.com/login", "--shot=d.png");
  check("open --shot does the same", r.ok && /may be an old one/.test(r.out) && fs.existsSync(path.join(WORK, "d.png")), r.out);
  // The first frames after a load can differ by themselves, so shoot until two match.
  let last = "", same = false;
  for (let i = 0; i < 8 && !same; i++) {
    r = await cli("click", "--domain=example.com", "--shot=f.png", "700", "700");
    const now = fs.readFileSync(path.join(WORK, "f.png")).toString("base64");
    same = now === last;
    last = now;
  }
  check("an identical frame keeps its warning", same && /identical to the previous shot/.test(r.out) && /another extension/.test(r.out), r.out);

  await sw.evaluate(() => { chrome.tabs.captureVisibleTab = async () => { throw new Error("image readback failed"); }; });
  for (const covered of [true, false]) {
    if (covered) await mark(); else await sw.evaluate(() => chrome.storage.session.set({ covered: {} }));
    r = await cli("shot", "--domain=example.com", "--out=g.png");
    check(`with both captures failing the error names the cause (marked covered: ${covered})`, !r.ok && /another extension/.test(r.out) && !/allow list/.test(r.out), r.out);
  }
  r = await cli("open", "--url=http://example.com/login", "--shot=h.png");
  check("and so does open --shot", !r.ok && /another extension/.test(r.out) && !/allow list/.test(r.out), r.out);
} finally {
  if (ctx) await ctx.close().catch(() => {});
  daemon.kill();
  web.close();
  fs.rmSync(WORK, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
