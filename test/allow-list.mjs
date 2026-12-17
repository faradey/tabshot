// End-to-end check of the allow list: the options page (add, switch, remove) and
// what the CLI is then allowed to do. The extension in this repo runs in Chrome
// for Testing against a throwaway daemon; the owner's Chrome and daemon are
// never touched.
//
//   npm install --prefix store/screenshots/src     (playwright-core lives there)
//   node test/allow-list.mjs [--chrome PATH] [--tabshot BIN] [--shot FILE]
//
// Not covered: Chrome's own permission prompt. Nothing can press its buttons
// here, so the copy under test holds <all_urls> and the options page gets a
// stand-in for chrome.permissions that records what was asked and given back.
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
const PORT = 47898;
const WEB = 8766;
if (!CHROME) { console.error("no Chrome for Testing found — pass --chrome PATH"); process.exit(2); }

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "tabshot-allow-"));
const EXT = path.join(WORK, "ext");
fs.cpSync(path.join(REPO, "extension"), EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
mf.host_permissions.push("<all_urls>");
fs.writeFileSync(path.join(EXT, "manifest.json"), JSON.stringify(mf));

const token = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "tabshot/token"), "utf8").trim();
// /frame is a page of one host with a full-size iframe of another.
const web = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(req.url === "/frame"
    ? `<body style="margin:0"><iframe src="http://shop.example.com/" style="border:0;width:600px;height:400px"></iframe>`
    : `<body><h1>${req.headers.host}</h1><input>`);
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
const REFUSED = /is not on the allow list/;

let ctx;
try {
  await sleep(800);
  ctx = await chromium.launchPersistentContext(path.join(WORK, "profile"), {
    executablePath: CHROME, headless: false, viewport: { width: 900, height: 900 },
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      // Chrome 160 answers ERR_BLOCKED_BY_CLIENT to an http name mapped onto this
      // machine, where 151 loaded it (measured 2026-12-17).
      "--disable-features=LocalNetworkAccessChecks,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      `--host-resolver-rules=MAP *.example.com 127.0.0.1:${WEB}, MAP example.com 127.0.0.1:${WEB}, MAP *.example.net 127.0.0.1:${WEB}, MAP example.net 127.0.0.1:${WEB}`],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  // What 0.3.0 left behind: a plain list, nothing about switches.
  await sw.evaluate((c) => chrome.storage.local.set(c), { token, port: PORT, domains: ["example.com", "example.net"] });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json()).catch(() => ({}))).extension_connected;
    if (!up) await sleep(500);
  }
  if (!up) throw new Error("the extension never reached the daemon");

  const page = await ctx.newPage();
  await page.addInitScript(() => {
    window.asked = [];
    window.grant = true;
    const p = chrome.permissions;
    p.request = async ({ origins }) => { window.asked.push(["request", origins]); return window.grant; };
    p.remove = async ({ origins }) => {
      window.asked.push(["remove", origins, (await chrome.storage.local.get("disabledDomains")).disabledDomains]);
      return true;
    };
  });
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/options.html`);
  const row = (d) => page.locator("#domains li").filter({ has: page.locator(".name", { hasText: new RegExp(`^${d.replace(/\./g, "\\.")}$`) }) });
  const rows = () => page.locator("#domains li").evaluateAll((l) => l.map((li) => `${li.querySelector(".name").textContent}:${li.querySelector(".switch").checked ? "on" : "off"}`));
  const said = async (re) => { await page.locator("#list-state", { hasText: re }).waitFor({ timeout: 5000 }).catch(() => {}); return page.locator("#list-state").textContent(); };
  const asked = () => page.evaluate(() => window.asked.splice(0));
  const add = async (t) => { await page.fill("#new-domain", t); await page.click("#add button"); };
  await row("example.com").waitFor();

  // --- migration
  check("a 0.3.0 list is shown, all on", String(await rows()) === "example.com:on,example.net:on", await rows());
  let r = await cli("status");
  check("status lists them", /allowed: .*example\.com.*example\.net/s.test(r.out), r.out);

  // --- add
  await add("https://Shop.Example.com:8443/path?q=1");
  await said(/shop\.example\.com: on/);
  check("added on top, on, without Save", (await rows())[0] === "shop.example.com:on", await rows());
  check("Chrome is asked for that domain only", JSON.stringify(await asked()) === JSON.stringify([["request", ["*://shop.example.com/*", "*://*.shop.example.com/*"]]]));
  check("the field is cleared", (await page.inputValue("#new-domain")) === "");
  await add("shop.example.com");
  await sleep(300);
  check("adding it twice keeps one row", (await rows()).length === 3, await rows());
  await add("not a/ _domain_!");
  await add("%%%");
  check("junk is refused", /Type a domain/.test(await said(/Type a domain/)), await rows());
  for (const d of ["not", "a"]) await row(d).getByRole("button", { name: "Remove" }).click().catch(() => {});
  await sleep(300);
  await page.evaluate(() => { window.grant = false; });
  await add("refused.example.org");
  check("a declined prompt adds nothing", /did not grant/.test(await said(/did not grant/)) && !(await rows()).some((x) => x.startsWith("refused")), await rows());
  await page.evaluate(() => { window.grant = true; });
  await asked();

  // --- open tabs while everything is on
  r = await cli("open", "--url=http://shop.example.com/");
  check("a listed domain opens", r.ok, r.out);
  r = await cli("shot", "--domain=example.com", "--out=a.png");
  check("the parent domain finds the sub-domain's tab", r.ok, r.out);

  // --- switch off the sub-domain, parent on
  await page.fill("#port", "12345"); // typed, not saved
  await sleep(2000); // the last step is recorded and the next poll is hanging, with the old settings read
  await row("shop.example.com").locator(".switch").click();
  r = await cli("shot", "--domain=shop.example.com", "--out=b.png"); // at once: the poll was already hanging
  check("the very next command is refused", !r.ok && REFUSED.test(r.out), r.out);
  await said(/shop\.example\.com: off/);
  check("the row stays, off", (await rows())[0] === "shop.example.com:off", await rows());
  let a = await asked();
  check("its access is given back, after the refusal is stored", a.length === 1 && a[0][0] === "remove" && a[0][1][0] === "*://shop.example.com/*" && String(a[0][2]) === "shop.example.com", a);
  check("an unsaved field is left alone", (await page.inputValue("#port")) === "12345");
  r = await cli("status");
  check("status no longer lists it", !/shop\.example\.com/.test(r.out) && /example\.com/.test(r.out), r.out);
  r = await cli("open", "--url=http://a.shop.example.com/");
  check("its sub-domains are refused too", !r.ok && REFUSED.test(r.out), r.out);
  r = await cli("shot", "--domain=example.com", "--out=c.png");
  check("the parent domain does not reach its open tab", !r.ok && /no open tab/.test(r.out) && !/shop/.test(r.out), r.out);
  r = await cli("open", "--url=http://other.example.com/");
  check("the rest of the parent still works", r.ok, r.out);
  r = await cli("open", "--url=http://notshop.example.com/");
  check("a name that only ends alike is not caught", r.ok, r.out);

  // --- an iframe of the switched-off domain inside an allowed page
  await cli("open", "--url=http://example.net/frame");
  r = await cli("click", "--domain=example.net", "100", "100");
  check("a click into its iframe is refused", !r.ok && /switched off/.test(r.out), r.out);

  // --- the switch survives a reload, a declined prompt leaves it off
  await page.reload();
  await row("example.com").waitFor();
  check("off survives a page reload", (await rows())[0] === "shop.example.com:off", await rows());
  await page.evaluate(() => { window.grant = false; });
  await row("shop.example.com").locator(".switch").click();
  await said(/did not grant/);
  check("a declined prompt leaves it off", (await rows())[0] === "shop.example.com:off", await rows());
  await page.evaluate(() => { window.grant = true; });
  if (opt("shot", "")) await page.screenshot({ path: opt("shot", "") });

  // --- on again
  await row("shop.example.com").locator(".switch").click();
  await said(/shop\.example\.com: on/);
  r = await cli("click", "--domain=example.net", "100", "100");
  check("on again, the iframe takes the click", r.ok, r.out);
  r = await cli("shot", "--domain=shop.example.com", "--out=d.png");
  check("on again, its tab is reached", r.ok, r.out);

  // --- parent off, sub-domain on: each switch means what it shows
  await row("example.com").locator(".switch").click();
  await said(/^example\.com: off/);
  r = await cli("shot", "--domain=shop.example.com", "--out=e.png");
  check("a sub-domain that is on works under a parent that is off", r.ok, r.out);
  r = await cli("open", "--url=http://other.example.com/");
  check("the parent that is off refuses the rest", !r.ok && REFUSED.test(r.out), r.out);
  await row("example.com").locator(".switch").click();
  await said(/^example\.com: on/);

  // --- remove
  await row("shop.example.com").locator(".switch").click();
  await said(/shop\.example\.com: off/);
  await row("shop.example.com").getByRole("button", { name: "Remove" }).click();
  check("removing it says the parent still covers it", /still allowed, as part of example\.com/.test(await said(/removed/)), await said(/removed/));
  await row("example.net").getByRole("button", { name: "Remove" }).click();
  await said(/example\.net: removed/);
  check("removed rows are gone", String(await rows()) === "example.com:on", await rows());
  check("no trace left in the settings", JSON.stringify(await sw.evaluate(() => chrome.storage.local.get(["domains", "disabledDomains"]))) === '{"disabledDomains":[],"domains":["example.com"]}');
  r = await cli("open", "--url=http://example.net/");
  check("a removed domain is refused", !r.ok && REFUSED.test(r.out), r.out);

  // --- Save keeps to its own fields
  await page.fill("#idle", "7");
  await page.click("#save");
  await page.locator("#state", { hasText: "Saved" }).waitFor();
  const st = await sw.evaluate(() => chrome.storage.local.get(["domains", "idleMinutes", "port"]));
  check("Save stores the fields and not the list", st.idleMinutes === 7 && st.port === PORT && String(st.domains) === "example.com", st);

  // --- access lost behind the extension's back
  await page.evaluate(async () => { chrome.permissions.contains = async () => false; await drawList(); });
  await row("example.com").getByRole("button", { name: "Allow access" }).click();
  await said(/example\.com: on/);
  a = await asked();
  check("a row without access offers to ask again", a.some((x) => x[0] === "request" && x[1][0] === "*://example.com/*"), a);
} finally {
  if (ctx) await ctx.close().catch(() => {});
  daemon.kill();
  web.close();
  fs.rmSync(WORK, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
