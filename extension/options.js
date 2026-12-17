const $ = (id) => document.getElementById(id);

function normalise(text) {
  const out = [];
  for (let word of text.toLowerCase().split(/[\s,;]+/)) {
    word = word.replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\*?\./, "").replace(/\.$/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(word) && !out.includes(word)) out.push(word);
  }
  return out;
}

function origins(domains) {
  return domains.flatMap((d) => [`*://${d}/*`, `*://*.${d}/*`]);
}

const hasAccess = (domain) => chrome.permissions.contains({ origins: origins([domain]) });

// Every change starts from what is stored now, not from what this page last
// drew: the options can be open in two tabs.
async function updateList(change) {
  const { domains, disabledDomains } = await chrome.storage.local.get(LIST_DEFAULTS);
  const next = change(domains, disabledDomains);
  await chrome.storage.local.set({ domains: next.domains, disabledDomains: next.disabledDomains.filter((d) => next.domains.includes(d)) });
}

const without = (list, gone) => list.filter((d) => !gone.includes(d));

async function drawList(message = "") {
  const { domains, disabledDomains } = await chrome.storage.local.get(LIST_DEFAULTS);
  const access = await Promise.all(domains.map(hasAccess));
  $("domains").replaceChildren(...domains.map((d, i) => row(d, !disabledDomains.includes(d), access[i])));
  $("list-state").textContent = message;
}

function row(domain, on, access) {
  const li = document.createElement("li");
  li.className = on ? "on" : "off";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = domain;
  li.append(name);
  // The access can be taken away in Chrome's own settings, or go with another
  // entry's. Asking for it again needs a click, so the row offers one.
  if (on && !access) li.append(button("Allow access", `Allow access to ${domain}`, () => turnOn([domain])));
  const sw = document.createElement("input");
  sw.type = "checkbox";
  sw.className = "switch";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-label", domain);
  sw.checked = on;
  sw.addEventListener("change", () => {
    sw.disabled = true;
    return sw.checked ? turnOn([domain]) : turnOff(domain);
  });
  li.append(sw, button("Remove", `Remove ${domain}`, () => remove(domain)));
  return li;
}

function button(text, label, act) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", act);
  return b;
}

// Chrome shows its prompt only from a user gesture, so the request comes before
// anything else is awaited. Nothing changes unless it is granted.
async function turnOn(wanted) {
  let ok = false;
  let why = "";
  try {
    ok = await chrome.permissions.request({ origins: origins(wanted) });
  } catch (err) {
    why = ` (${err.message})`;
  }
  if (!ok) {
    await drawList(`Chrome did not grant access to ${wanted.join(", ")}${why}; nothing changed.`);
    return false;
  }
  // New ones go on top, where they are seen; one already listed keeps its place.
  await updateList((domains, disabledDomains) => ({
    domains: [...without(wanted, domains), ...domains],
    disabledDomains: without(disabledDomains, wanted),
  }));
  await drawList(`${wanted.join(", ")}: on.`);
  return true;
}

// Going off, the list is stored first: commands are refused from then on, even
// if giving the access back fails.
async function turnOff(domain) {
  await updateList((domains, disabledDomains) => ({ domains, disabledDomains: [...without(disabledDomains, [domain]), domain] }));
  await giveBack(domain);
  await drawList(`${domain}: off.`);
}

async function remove(domain) {
  await updateList((domains, disabledDomains) => ({ domains: without(domains, [domain]), disabledDomains }));
  await giveBack(domain);
  // Off and removed are not the same under a parent that is on: with its own
  // entry gone the sub-domain is the parent's again, and that has to be said.
  const list = splitList(await chrome.storage.local.get(LIST_DEFAULTS));
  if ($("acceptTest").checked) list.on.push(TEST_TLD);
  const parent = entryFor(domain, list);
  await drawList(`${domain}: removed.` + (parent && parent.on ? ` It is still allowed, as part of ${parent.domain}.` : ""));
}

const giveBack = (domain) => chrome.permissions.remove({ origins: origins([domain]) }).catch(() => {});

$("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const field = $("new-domain");
  const wanted = normalise(field.value);
  if (!wanted.length) {
    $("list-state").textContent = "Type a domain, such as admin.example.com.";
    return;
  }
  if (await turnOn(wanted)) field.value = "";
});

async function load() {
  const c = await chrome.storage.local.get({ port: 47831, token: "", lastPoll: 0, lastError: "", idleMinutes: 60, acceptTest: false });
  $("idle").value = c.idleMinutes;
  $("port").value = c.port;
  $("token").value = c.token;
  $("noclick").checked = await chrome.permissions.contains({ origins: ["<all_urls>"] });
  // Shown on only while the access is there, the same test config() applies.
  $("acceptTest").checked = c.acceptTest && (await chrome.permissions.contains({ origins: [TEST_ORIGIN] }));
  $("covered").checked = (await chrome.storage.local.get({ coveredCapture: false })).coveredCapture;
  let s = c.lastPoll ? `Last contact with the daemon: ${new Date(c.lastPoll).toLocaleTimeString()}.` : "Never reached the daemon yet.";
  if (c.lastError) s += ` Last error: ${c.lastError}`;
  $("state").textContent = s;
  await drawList();
}

$("save").addEventListener("click", async () => {
  const port = parseInt($("port").value, 10) || 47831;
  const token = $("token").value.trim();
  const idle = parseInt($("idle").value, 10);
  const idleMinutes = Number.isFinite(idle) && idle >= 0 ? idle : 60;

  await chrome.storage.local.set({ port, token, idleMinutes, lastError: "" });
  chrome.runtime.sendMessage({ type: "config-changed" }).catch(() => {});
  await load();
  $("state").textContent += " Saved.";
});

// The prompt must come from this click, so the toggle asks (or gives back) at
// once rather than on Save.
$("noclick").addEventListener("change", async (e) => {
  const on = e.target.checked;
  try {
    if (on) {
      const ok = await chrome.permissions.request({ origins: ["<all_urls>"] });
      if (!ok) e.target.checked = false;
    } else {
      await chrome.permissions.remove({ origins: ["<all_urls>"] });
    }
  } catch (err) {
    e.target.checked = !on;
    $("state").textContent = `Could not change the access: ${err.message}`;
    return;
  }
  await load();
  $("state").textContent += e.target.checked ? " Capturing without a click." : " A click on the icon is needed again.";
});

// Same shape as the switch above: the prompt comes from this change, and the
// switch is stored only once Chrome has granted or removed the access, so the
// stored value never claims access that is not there.
$("acceptTest").addEventListener("change", async (e) => {
  const on = e.target.checked;
  try {
    if (on) {
      if (!(await chrome.permissions.request({ origins: [TEST_ORIGIN] }))) {
        e.target.checked = false;
        $("state").textContent = ".test hosts stay off: Chrome did not grant access.";
        return;
      }
    } else {
      await chrome.permissions.remove({ origins: [TEST_ORIGIN] });
    }
  } catch (err) {
    e.target.checked = !on;
    $("state").textContent = `Could not change the access: ${err.message}`;
    return;
  }
  await chrome.storage.local.set({ acceptTest: on });
  await load();
  $("state").textContent += on ? " .test hosts are on the allow list." : " .test hosts are off again.";
});

// `debugger` cannot be an optional permission in Chrome, so the manifest holds
// it and this switch decides whether it is ever used. A build packaged without
// it (bin/package-extension.sh --no-debugger) has no switch to show.
if (!chrome.debugger) $("covered-block").hidden = true;
$("covered").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ coveredCapture: e.target.checked });
  await load();
  $("state").textContent += e.target.checked ? " Covered windows are captured through the debugger." : " Covered windows give stale frames again.";
});

load();
