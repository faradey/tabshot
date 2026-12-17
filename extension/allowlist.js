// The allow list: what is in it, and whether a host is. Loaded by the service
// worker and by the options page, so what the page shows and what a command is
// checked against cannot drift apart.
//
// Storage holds `domains`, every listed domain in the order shown, and
// `disabledDomains`, the ones among them switched off. A list saved before the
// switches existed (0.3.0) has no `disabledDomains`, so all of it counts as on.

const LIST_DEFAULTS = { domains: [], disabledDomains: [] };

// "Accept .test hosts": the whole .test TLD (RFC 2606, reserved for local
// development, so stands like senge.test) counts as one allow-list entry, off
// by default. Like a listed domain it counts only while Chrome holds the host
// permission for it; the options page grants and removes both together.
const TEST_TLD = "test";
const TEST_ORIGIN = "*://*.test/*";

function splitList({ domains, disabledDomains }) {
  return {
    on: domains.filter((d) => !disabledDomains.includes(d)),
    off: domains.filter((d) => disabledDomains.includes(d)),
  };
}

// An entry covers its sub-domains, so several can cover one host. The most
// specific decides: with example.com on and shop.example.com off, the shop and
// everything under it is refused and the rest of example.com is not. Each
// switch then means what it shows, whatever its parent says.
function entryFor(host, { on, off }) {
  let best = null;
  for (const [list, isOn] of [[off, false], [on, true]]) {
    for (const d of list) {
      if (host !== d && !host.endsWith("." + d)) continue;
      if (!best || d.length > best.domain.length) best = { domain: d, on: isOn };
    }
  }
  return best;
}

function allowed(host, list) {
  const e = entryFor(host, list);
  return !!e && e.on;
}

function switchedOff(host, list) {
  const e = entryFor(host, list);
  return !!e && !e.on;
}
