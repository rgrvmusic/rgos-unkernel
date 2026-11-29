import { run } from "./runtime.js";
import { IMAGES } from "./images.js";

const $ = (sel) => document.querySelector(sel);
const status = (text) => {
  const el = $("#status");
  el.textContent = text;
  el.hidden = !text;
};
const indicator = (text, on = false) => {
  $("#indicator-text").textContent = text;
  $("#indicator").classList.toggle("connected", on);
};

for (const button of document.querySelectorAll("[data-image]")) {
  button.addEventListener("click", () => {
    const url = new URL(location.href);
    url.search = `?image=${encodeURIComponent(button.dataset.image)}`;
    if ($("#systemd")?.checked) url.search += "&init=systemd";
    location.href = url.href;
  });
}

const params = new URLSearchParams(location.search);
const key = params.get("image");
const mode = params.get("init") === "systemd" ? "systemd" : "shell";
const image = IMAGES.find((i) => i.key === key);
if (image) {
  document.body.dataset.running = "1";
  $("#chooser").hidden = true;
  $("#term").hidden = false;
  indicator("booting", false);
  run({
    image,
    mode,
    termEl: $("#term"),
    status,
    onReady: () => indicator("connected", true),
    onExit: (res) => {
      indicator("stopped", false);
      status("");
      const el = $("#error");
      el.textContent = `the guest kernel stopped (${res.kind}): ${res.reason || res.code}`;
      el.hidden = false;
    },
  }).catch((err) => {
    indicator("error", false);
    status("");
    const el = $("#error");
    el.textContent = String(err?.message || err);
    el.hidden = false;
  });
}
