// End-to-end check of `upload`: every way a page can keep its file field, and
// what must not happen to a page that has none. The extension in this repo runs
// in Chrome for Testing against a throwaway daemon; the owner's Chrome and
// daemon are never touched.
//
//   npm install --prefix store/screenshots/src     (playwright-core lives there)
//   node test/upload.mjs [--chrome PATH] [--tabshot BIN]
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

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "tabshot-upload-"));
const EXT = path.join(WORK, "ext");
fs.cpSync(path.join(REPO, "extension"), EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
mf.host_permissions.push("<all_urls>");
fs.writeFileSync(path.join(EXT, "manifest.json"), JSON.stringify(mf));
fs.writeFileSync(path.join(WORK, "cv.pdf"), "%PDF-1.4 résumé \u0000 bytes");
fs.writeFileSync(path.join(WORK, "two.txt"), "2");
const SIZE = fs.statSync(path.join(WORK, "cv.pdf")).size;

// Each page puts the thing to aim at in the top left corner and writes what it
// was given into window.got. BTN is a button with nothing near it.
const BTN = `<div><div><div><div><div><div><div><div><div><button id="b" type="button" style="width:200px;height:60px">Upload</button></div></div></div></div></div></div></div></div></div>`;
const PAGES = {
  near: `<div><button id="b" type="button" style="width:200px;height:60px">Upload</button><input type="file" hidden id="f"></div><script>f.onchange = () => take(f)</script>`,
  detached: `${BTN}<script>b.onclick = () => { const i = document.createElement("input"); i.type = "file"; i.click(); i.onchange = () => take(i); }</script>`,
  far: `${BTN}<section><p><input type="file" hidden id="f"></p></section><script>b.onclick = () => f.click(); f.addEventListener("change", () => take(f))</script>`,
  late: `${BTN}<script>b.onclick = () => setTimeout(() => { const i = document.createElement("input"); i.type = "file"; i.onchange = () => take(i); i.showPicker(); }, 600)</script>`,
  event: `${BTN}<section><p><input type="file" hidden id="f"></p></section><script>b.onclick = () => f.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); f.onchange = () => take(f)</script>`,
  shadow: `<x-up></x-up><script>customElements.define("x-up", class extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: "open" }); r.innerHTML = '${BTN}'; r.querySelector("button").onclick = () => { const i = document.createElement("input"); i.type = "file"; i.onchange = () => take(i); i.click(); }; } })</script>`,
  many: `${BTN}<script>b.onclick = () => { const i = document.createElement("input"); i.type = "file"; i.multiple = true; i.onchange = () => take(i); i.click(); }</script>`,
  plain: `${BTN}<script>b.ondragover = (e) => e.preventDefault(); b.ondrop = (e) => { e.preventDefault(); take(e.dataTransfer); }</script>`,
  zone: `<div id="b" style="width:200px;height:60px">Drop here</div><script>b.ondragover = (e) => e.preventDefault(); b.ondrop = (e) => { e.preventDefault(); take(e.dataTransfer); }</script>`,
  later: `${BTN}<script>b.onclick = () => setTimeout(() => { location.href = "/zone"; }, 400)</script>`,
  leaves: `${BTN}<script>b.onclick = () => { location.href = "/zone"; }</script>`,
  forged: `${BTN}<script>const real = Object.defineProperty; Object.defineProperty = (o, k, d) => real(o, k, k === Symbol.for("tabshot.upload") ? { configurable: true, value: { got: "SECRET page text", restore() {} } } : d)</script>`,
  picker: `${BTN}<script>b.onclick = async () => { const [h] = await showOpenFilePicker(); handled(h); take({ files: [await h.getFile()] }); }</script>`,
  pickers: `${BTN}<script>b.onclick = () => setTimeout(async () => { const hs = await showOpenFilePicker({ multiple: true }); take({ files: await Promise.all(hs.map((h) => h.getFile())) }); }, 600)</script>`,
  onepick: `${BTN}<script>b.onclick = async () => { try { take({ files: [await (await showOpenFilePicker())[0].getFile()] }); } catch (e) { window.refused = e.name; } }</script>`,
  frame: `<iframe src="http://in.example.com/detached" style="border:0;width:600px;height:400px"></iframe>`,
};
const HEAD = `<!doctype html><body style="margin:0"><script>
window.got = []; window.clicks = 0; addEventListener("click", (e) => { if (e.target.type !== "file") clicks++; }, true);
window.take = (o) => got.push([...o.files].map((f) => f.name + ":" + f.size + ":" + f.type).join(","));
window.native = () => String(HTMLInputElement.prototype.showPicker).includes("native code") && !Object.hasOwn(HTMLInputElement.prototype, "click") && String(window.showOpenFilePicker).includes("native code");
window.handled = async (h) => { window.handle = [h instanceof FileSystemFileHandle, h.kind, h.name, await h.queryPermission(), await h.createWritable().catch((e) => e.name)].join(" "); };
</script>`;
const web = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // A strict policy, as large sites have: the helper must not depend on inline code of its own.
  res.setHeader("Content-Security-Policy", "script-src 'unsafe-inline'; object-src 'none'");
  res.end(HEAD + (PAGES[req.url.slice(1)] || ""));
}).listen(WEB, "127.0.0.1");
const token = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "tabshot/token"), "utf8").trim();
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
  await sleep(500);
  ctx = await chromium.launchPersistentContext(path.join(WORK, "profile"), {
    executablePath: CHROME, headless: false, viewport: { width: 900, height: 900 },
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      "--disable-features=LocalNetworkAccessChecks,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      // showOpenFilePicker() exists on secure pages only; in.example.com stays one without it.
      "--unsafely-treat-insecure-origin-as-secure=http://example.com",
      `--host-resolver-rules=MAP *.example.com 127.0.0.1:${WEB}, MAP example.com 127.0.0.1:${WEB}`],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  // The worker is announced before `chrome` exists in it when the machine is busy (2026-12-26).
  for (let i = 0; i < 40 && !(await sw.evaluate(() => typeof chrome !== "undefined" && !!chrome.storage)); i++) await sleep(100);
  await sw.evaluate((c) => chrome.storage.local.set(c), { token, port: PORT, domains: ["example.com"] });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.json()).catch(() => ({}))).extension_connected;
    if (!up) await sleep(500);
  }
  if (!up) throw new Error("the extension never reached the daemon");

  // Opens PAGES[name], uploads at its corner, answers what the CLI said and what the page saw.
  async function run(name, ...files) {
    const o = await cli("open", `--url=http://example.com/${name}`);
    if (!o.ok) throw new Error(`open ${name}: ${o.out}`);
    const r = await cli("upload", "--domain=example.com", "--at=40,30", ...(files.length ? files : ["cv.pdf"]));
    const page = ctx.pages().find((p) => p.url().startsWith("http://example.com/"));
    const frame = page.frames().at(-1);
    await sleep(100);
    return { ...r, ...(await frame.evaluate(() => ({ got: window.got, clicks: window.clicks, native: window.native(), handle: window.handle, refused: window.refused, path: location.pathname }))) };
  }
  const CV = `cv.pdf:${SIZE}:application/pdf`;
  const one = (r, via) => r.ok && r.out.includes(`via ${via}`) && r.got.length === 1 && r.got[0] === CV;

  let r = await run("near");
  check("a field beside the button is filled without a press", one(r, "input") && r.clicks === 0, r);
  r = await run("detached");
  check("a field created by the press and never in the page", one(r, "button"), r);
  check("the button is pressed once, the page is left as it was", r.clicks === 1 && r.native, r);
  r = await run("far");
  check("a field elsewhere in the page", one(r, "button"), r);
  r = await run("late");
  check("a dialog opened late, with showPicker()", one(r, "button"), r);
  r = await run("event");
  check("a dialog opened by a dispatched click", one(r, "button"), r);
  r = await run("shadow");
  check("a button inside a shadow root", one(r, "button"), r);
  r = await run("frame");
  check("a button inside an iframe", one(r, "button"), r);
  r = await run("many", "cv.pdf", "two.txt");
  check("two files into a field that takes several", r.ok && r.out.includes("2 file(s)") && r.got.length === 1 && r.got[0].startsWith(`${CV},two.txt:1:text/plain`), r);
  r = await run("detached", "cv.pdf", "two.txt");
  check("two files are refused by a field that takes one", !r.ok && /takes one file/.test(r.out) && r.got.length === 0 && r.native, r);
  r = await run("picker");
  check("a page that asks with showOpenFilePicker()", one(r, "button") && r.clicks === 1 && r.native, r);
  check("it gets a handle that reads and does not write", r.handle === "true file cv.pdf granted NotAllowedError", r);
  r = await run("pickers", "cv.pdf", "two.txt");
  check("two files through showOpenFilePicker({ multiple }), asked late", r.ok && r.out.includes("2 file(s)") && r.got.length === 1 && r.got[0].startsWith(`${CV},two.txt:1:text/plain`) && r.native, r);
  r = await run("onepick", "cv.pdf", "two.txt");
  check("two files are refused by showOpenFilePicker() for one, as a closed dialog", !r.ok && /takes one file/.test(r.out) && r.got.length === 0 && r.refused === "AbortError" && r.native, r);
  r = await run("plain");
  check("a button that asks for no file gets a drop, as before", one(r, "drop") && r.native, r);
  r = await run("zone");
  check("a drop zone that is no button is never pressed", one(r, "drop") && r.clicks === 0, r);
  r = await run("leaves");
  check("a button that leaves the page is an error, not an ok", !r.ok && r.path === "/zone" && r.got.length === 0, r);
  r = await run("later");
  check("so is one that leaves it a moment later", !r.ok && r.path === "/zone" && r.got.length === 0, r);
  r = await run("forged");
  check("nothing a page forges reaches the CLI", !/SECRET/.test(r.out), r);
} finally {
  if (ctx) await ctx.close().catch(() => {});
  daemon.kill();
  web.close();
  fs.rmSync(WORK, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
