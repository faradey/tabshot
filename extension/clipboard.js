// The offscreen page behind `tabshot copy`: see toClipboard() in background.js.
// execCommand, because navigator.clipboard wants a focused document and an
// offscreen one never has focus.
chrome.runtime.onMessage.addListener((m, sender, answer) => {
  if (!m || m.to !== "clipboard" || sender.id !== chrome.runtime.id) return;
  const t = document.getElementById("t");
  t.value = m.text;
  t.select();
  const ok = document.execCommand("copy");
  t.value = "";
  answer(ok);
});
