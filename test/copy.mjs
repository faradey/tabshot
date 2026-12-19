// End-to-end check of `tabshot copy`: the value reaches the clipboard, and it
// reaches nothing else — not the CLI's answer, not the recording. Chrome for
// Testing and a throwaway daemon, as in allow-list.mjs.
//
//   npm install --prefix store/screenshots/src     (playwright-core lives there)
//   node test/copy.mjs [--chrome PATH] [--tabshot BIN]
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
function defaultChrome() {
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const builds = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => +b.split("-")[1] - +a.split("-")[1]) : [];
  for (const b of builds) {
    for (const p of [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      "chrome-linux/chrome",
    ]) if (fs.existsSync(path.join(cache, b, p))) return path.join(cache, b, p);
  }
  return "";
}
const CHROME = opt("chrome", defaultChrome());
const TABSHOT = opt("tabshot", "tabshot");
const PORT = 47897;
const WEB = 8767;
if (!CHROME) { console.error("no Chrome for Testing found — pass --chrome PATH"); process.exit(2); }

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "tabshot-copy-"));
const EXT = path.join(WORK, "ext");
fs.cpSync(path.join(REPO, "extension"), EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
mf.host_permissions.push("<all_urls>");
fs.writeFileSync(path.join(EXT, "manifest.json"), JSON.stringify(mf));

const token = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "tabshot/token"), "utf8").trim();
const SECRET = "k3yShownOnce0123456789abcdefABCD";
const field = (top, attrs) => `<input style="position:absolute;left:20px;top:${top}px;width:300px;height:30px" ${attrs}>`;
const web = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<body style="margin:0">${field(20, `type="password" readonly value="${SECRET}"`)}
    ${field(80, 'type="password" autocomplete="current-password" value="savedOne"')}
    ${field(140, 'type="text"')}
    <h1 style="position:absolute;left:20px;top:200px;margin:0">heading</h1>`);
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
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      "--disable-features=LocalNetworkAccessChecks,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      `--host-resolver-rules=MAP example.com 127.0.0.1:${WEB}`],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sw.evaluate((c) => chrome.storage.local.set(c), { token, port: PORT, domains: ["example.com"] });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json()).catch(() => ({}))).extension_connected;
    if (!up) await sleep(500);
  }
  if (!up) throw new Error("the extension never reached the daemon");

  // What is on the clipboard is read by pasting into an extension page.
  const reader = await ctx.newPage();
  await reader.goto(`chrome-extension://${new URL(sw.url()).host}/options.html`);
  const clipboard = async () => {
    await reader.bringToFront();
    await reader.evaluate(() => { const t = document.createElement("textarea"); t.id = "paste"; document.body.replaceChildren(t); t.focus(); });
    await reader.keyboard.press("ControlOrMeta+V");
    return reader.inputValue("#paste");
  };

  let r = await cli("open", "--url=http://example.com/");
  check("the page opens", r.ok, r.out);
  r = await cli("copy", "--domain=example.com", "--at=100,35");
  check("a masked read-only field is copied", r.ok && r.out === `ok — ${SECRET.length} character(s) copied to the clipboard`, r.out);
  check("the clipboard holds its value", (await clipboard()) === SECRET, "something else");

  r = await cli("copy", "--domain=example.com", "--at=100,95");
  check("a current-password field is refused", !r.ok && /saved password/.test(r.out) && !/savedOne/.test(r.out), r.out);
  r = await cli("copy", "--domain=example.com", "--at=100,155");
  check("an empty field is refused", !r.ok && /empty/.test(r.out), r.out);
  r = await cli("copy", "--domain=example.com", "--at=60,215");
  check("what is not a field is refused", !r.ok && /no text field/.test(r.out), r.out);
  check("refusals leave the clipboard alone", (await clipboard()) === SECRET, "something else");
  r = await cli("copy", "--domain=example.org", "--at=100,35");
  check("a domain off the allow list is refused", !r.ok && /allow list/.test(r.out), r.out);
  r = await cli("copy", "--domain=example.com");
  check("--at is required", !r.ok && /--at/.test(r.out), r.out);

  await sleep(2500); // steps are written after the answer
  const steps = await sw.evaluate(async () => {
    const db = await recDb();
    return recReq(db.transaction("steps").objectStore("steps").getAll());
  });
  const text = JSON.stringify(steps.map(({ frame, ...s }) => s));
  check("the recording has the step", steps.some((s) => s.action === "copy" && s.ok), text);
  check("the recording has no value", !text.includes(SECRET) && !text.includes("savedOne"), text);
} finally {
  if (ctx) await ctx.close().catch(() => {});
  daemon.kill();
  web.close();
  fs.rmSync(WORK, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
