import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { checkSupport, createKernel, MemoryFs } from "unkernel";
import kernelWasmUrl from "unkernel/unkernel.wasm?url";
import { RUN_SCRIPT } from "./guest.js";

const MiB = (n) => `${(n / 1048576).toFixed(1)} MiB`;

// The guest's network goes through a Wisp server. The default server has an
// origin allow list, so a site on another origin sets VITE_WISP at build
// time (or edits this) to its own server.
const WISP_SERVER = import.meta.env.VITE_WISP || "wss://wisp.unkernel.dev:6680/";

// The image is kept for the tab's session only. A reload keeps
// sessionStorage, so it reads the image from Cache Storage; closing the tab
// ends the session, and the next one drops the old entry and downloads
// once. A re-run that does not reload the page uses the bytes in memory.
const IMAGE_CACHE = "rgos-images-v1";
const loadedImages = new Map();

function imageSession() {
  try {
    let id = sessionStorage.getItem("kw-image-session");
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem("kw-image-session", id);
    }
    return id;
  } catch {
    return "";
  }
}

async function openCache() {
  try {
    return await caches.open(IMAGE_CACHE);
  } catch {
    return null;
  }
}

async function dropOldSessions(cache, session) {
  if (!session) return;
  try {
    for (const req of await cache.keys()) {
      const old = new URL(req.url).searchParams.get("s");
      if (old && old !== session) await cache.delete(req);
    }
  } catch {}
}

async function loadImage(url, meta, say, progress) {
  const inMemory = loadedImages.get(url.href);
  if (inMemory) {
    say(`using ${meta.name} from this tab...`);
    return inMemory;
  }
  const cache = await openCache();
  const session = imageSession();
  if (cache) {
    await dropOldSessions(cache, session);
    try {
      const hit = await cache.match(url.href);
      if (hit) {
        say(`loading ${meta.name} from this tab's cache...`);
        const bytes = new Uint8Array(await hit.arrayBuffer());
        loadedImages.set(url.href, bytes);
        return bytes;
      }
    } catch {}
  }
  say(`downloading ${meta.name} (${MiB(meta.gzBytes)})...`);
  const bytes = await fetchWithProgress(url, (got, total) => {
    progress(
      total
        ? `downloading ${meta.name}: ${Math.round((got / total) * 100)}%`
        : `downloading ${meta.name}: ${MiB(got)}`,
    );
  });
  loadedImages.set(url.href, bytes);
  if (cache) {
    try {
      await cache.put(
        url.href,
        new Response(bytes, { headers: { "content-type": "application/gzip" } }),
      );
    } catch {}
  }
  return bytes;
}

// fetch with a progress callback; the whole body is kept (it goes into the
// 9p file system next).
async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url.pathname}: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const chunks = [];
  let got = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress?.(got, total);
    }
  } else {
    const body = new Uint8Array(await res.arrayBuffer());
    chunks.push(body);
    got = body.length;
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export async function run({ image, mode = "shell", termEl, onReady, onExit }) {
  const support = await checkSupport();
  if (!support.ok) {
    throw new Error(
      `This browser cannot run it: ${support.problems.join(", ")}. Use Chrome or Edge with WebAssembly JSPI.`,
    );
  }

  // xterm measures the font when it opens. Load it first, so the cell
  // width and the powerline glyphs in the prompt are right from the start.
  try {
    await document.fonts.load('normal 13px "Sauce Code Pro Nerd Font"');
    await document.fonts.load('bold 13px "Sauce Code Pro Nerd Font"');
  } catch {}

  // One terminal for the whole run: the page's own progress lines and the
  // guest's lines then look the same.
  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: "block",
    fontFamily: '"Sauce Code Pro Nerd Font", "Source Code Pro", "Sauce Code Pro", Monaco, Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.4,
    scrollback: 8000,
    theme: {
      background: "#000000",
      foreground: "#ffffff",
      cursor: "#00FF00",
      cursorAccent: "#000000",
      selection: "#3a3a3a",
      black: "#000000",
      red: "#CF1A37",
      green: "#00FF00",
      yellow: "#ffff00",
      blue: "#0066FF",
      magenta: "#ff00ff",
      cyan: "#00ffff",
      white: "#ffffff",
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(termEl);
  fit.fit();

  const say = (text) => term.writeln(`kw: ${text}`);
  const progress = (text) => term.write(`\r\x1b[2Kkw: ${text}`);

  let shell = null;
  const resize = new ResizeObserver(() => {
    fit.fit();
    if (shell) shell.resize(Math.max(20, term.cols), Math.max(8, term.rows));
  });
  resize.observe(termEl);

  say("reading the image index...");
  const base = new URL("./oci/", location.href);
  // no-cache: a new mirror must not hide behind a stale index.
  const metaRes = await fetch(new URL(`${image.key}/meta.json`, base), { cache: "no-cache" });
  if (!metaRes.ok) throw new Error(`no mirrored ${image.name} image (${metaRes.status})`);
  const meta = await metaRes.json();

  // The hash makes the cache key follow the image content; the session id
  // makes it belong to this tab.
  const imageUrl = new URL(`${image.key}/${meta.file}`, base);
  imageUrl.searchParams.set("v", meta.sha256 || meta.built || "");
  imageUrl.searchParams.set("s", imageSession());
  const bytes = await loadImage(imageUrl, meta, say, progress);
  term.write("\r\x1b[2K");

  const memFs = new MemoryFs();
  memFs.mkdirp(`/${image.key}`);
  memFs.writeFile(`/${image.key}/${meta.file}`, bytes);
  memFs.writeFile("/run.sh", RUN_SCRIPT);

  say(`booting Linux with ${meta.memoryMiB} MiB...`);
  const vm = await createKernel({
    kernel: kernelWasmUrl,
    memoryMiB: meta.memoryMiB,
    // No quiet fallback: a smaller allocation cannot hold the root file
    // system, and the guest would panic while unpacking.
    memoryFallbackMiB: [],
    mounts: { "/mnt/oci": memFs },
    // The SDK's default is no network device. The guest's TCP and DNS go
    // through the unkernel Wisp server, the same default the page uses.
    net: {
      kind: "net",
      backend: { kind: "wisp", servers: WISP_SERVER },
    },
  });

  vm.exited
    .then((res) => {
      if (res.kind === "panic" || res.kind === "fatal" || res.kind === "trap") onExit?.(res);
    })
    .catch(() => {});

  say("starting the guest...");
  shell = await vm.spawn("sh", ["/mnt/oci/run.sh", image.key, String(meta.tmpfsMB), mode], {
    cols: Math.max(20, term.cols),
    rows: Math.max(8, term.rows),
    env: { TERM: "xterm-256color" },
  });
  onReady?.();

  term.onData((data) => {
    try {
      shell.write(data);
    } catch {
      // The session ended (the kernel stopped); the error is shown above.
    }
  });
  const reader = shell.output.getReader();
  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        term.write(value);
      }
    } catch {
      // the VM went away; the page keeps the last screen
    }
  })();

  term.focus();
}
