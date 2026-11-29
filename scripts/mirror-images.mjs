#!/usr/bin/env node
// Mirrors the RegrooveOS images into public/oci/<key>/ for the page.
//
//   node scripts/mirror-images.mjs [--build DIR] [--only KEY]
//
// Source, per image, in this order:
// 1. The OCI layout that mkosi writes for its profile under
//    RegrooveOS/build/<oci> (RGOS_BUILD or --build overrides the build
//    directory): rgos-userspace_1 and rgos-developer_1. mkosi writes one
//    layer there, and that layer is already the gzipped root filesystem, so
//    it is copied as is. No container engine is needed.
// 2. Else the registry image (ghcr.io/rgrvmusic/rgos-userspace or
//    rgos-developer), pulled linux/arm64 with podman or docker, created
//    (never started) and exported. The workflow logs in with GHCR_TOKEN
//    when it is set.
//
// The page unpacks one tar and chroots into it: no layer order, no overlay,
// no registry and no CORS at runtime. public/oci is a build artifact.
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";

import { IMAGES } from "../src/images.js";

const OUT = path.resolve("public/oci");
const DEFAULT_BUILD = path.join(os.homedir(), "Projects/gbraad-music/RegrooveOS/build");
const only = [];
let buildDir = process.env.RGOS_BUILD || DEFAULT_BUILD;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--only") only.push(process.argv[++i]);
  else if (process.argv[i] === "--build") buildDir = path.resolve(process.argv[++i]);
  else throw new Error(`unknown argument ${process.argv[i]}`);
}

const MiB = (n) => `${(n / 1048576).toFixed(1)} MiB`;

function have(cmd) {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function engine() {
  if (process.env.KW_ENGINE) return process.env.KW_ENGINE;
  // A working daemon first (CI runners have docker); podman needs no
  // service and is the local path when docker is absent.
  if (have("docker")) {
    try {
      execFileSync("docker", ["info"], { stdio: "ignore" });
      return "docker";
    } catch {}
  }
  if (have("podman")) return "podman";
  throw new Error("need podman or docker (or set KW_ENGINE)");
}

const run = (eng, args, opts = {}) =>
  execFileSync(eng, args, { stdio: ["ignore", "pipe", "inherit"], ...opts });

function digestOf(eng, ref) {
  if (eng === "podman") {
    return run(eng, ["image", "inspect", "--format", "{{.Digest}}", ref]).toString().trim();
  }
  const repoDigest = run(eng, ["image", "inspect", "--format", "{{index .RepoDigests 0}}", ref])
    .toString()
    .trim();
  const at = repoDigest.indexOf("@");
  return at >= 0 ? repoDigest.slice(at + 1) : "";
}

function blobPath(dir, digest) {
  return path.join(dir, "blobs", "sha256", digest.replace(/^sha256:/, ""));
}

async function rootfsSize(file) {
  let n = 0;
  await pipeline(
    createReadStream(file),
    createGunzip(),
    new Writable({
      write(chunk, _enc, done) {
        n += chunk.length;
        done();
      },
    }),
  );
  return n;
}

function metaFor(image, { rootfsBytes, gzBytes, sha256, digest, config }) {
  // The guest unpacks the tar into a tmpfs, so the VM memory has to hold the
  // whole root filesystem plus the kernel, the base image and the shell.
  const rootMB = Math.ceil(rootfsBytes / 1048576);
  const memoryMiB = Math.min(3840, Math.max(1536, Math.ceil((rootMB + 448) / 128) * 128));
  const tmpfsMB = memoryMiB - 256;
  if (rootMB + 64 > tmpfsMB) {
    throw new Error(`${image.key}: ${rootMB} MiB does not fit a ${tmpfsMB} MiB tmpfs`);
  }
  return {
    key: image.key,
    name: image.name,
    note: image.note,
    image: image.ref,
    digest,
    file: "rootfs.tar.gz",
    rootfsBytes,
    gzBytes,
    sha256,
    memoryMiB,
    tmpfsMB,
    config,
    built: new Date().toISOString(),
  };
}

async function mirrorOci(image, dir) {
  console.log(`[oci] ${image.key}: using the OCI layout ${dir}`);
  const index = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8"));
  const entry = index.manifests?.[0];
  if (!entry) throw new Error(`${dir}: no manifest in index.json`);
  const manifest = JSON.parse(await readFile(blobPath(dir, entry.digest), "utf8"));
  const layers = manifest.layers ?? [];
  if (layers.length !== 1) {
    throw new Error(`${dir}: expected one layer (mkosi's userspace layout), found ${layers.length}`);
  }
  const layer = layers[0];
  const src = blobPath(dir, layer.digest);

  const head = Buffer.alloc(2);
  const fh = await open(src, "r");
  try {
    await fh.read(head, 0, 2, 0);
  } finally {
    await fh.close();
  }
  if (head[0] !== 0x1f || head[1] !== 0x8b) throw new Error(`${src} is not a gzipped tar`);

  const outDir = path.join(OUT, image.key);
  await mkdir(outDir, { recursive: true });
  const out = path.join(outDir, "rootfs.tar.gz");
  await copyFile(src, out);

  const gzBytes = (await stat(out)).size;
  const rootfsBytes = await rootfsSize(out);
  let config;
  if (manifest.config?.digest) {
    try {
      config = JSON.parse(await readFile(blobPath(dir, manifest.config.digest), "utf8")).config;
    } catch {}
  }

  const meta = metaFor(image, {
    rootfsBytes,
    gzBytes,
    sha256: layer.digest.replace(/^sha256:/, ""),
    digest: entry.digest,
    config,
  });
  await writeFile(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(
    `[oci] ${image.key}: rootfs ${MiB(rootfsBytes)}, gz ${MiB(gzBytes)}, ` +
      `memory ${meta.memoryMiB} MiB, tmpfs ${meta.tmpfsMB} MiB`,
  );
}

async function mirrorRegistry(image) {
  const eng = engine();
  const outDir = path.join(OUT, image.key);
  await mkdir(outDir, { recursive: true });
  const out = path.join(outDir, "rootfs.tar.gz");
  const name = `kw-mirror-${image.key}`;

  console.log(`[oci] ${image.key}: pulling ${image.ref} (linux/arm64) with ${eng}`);
  run(eng, ["pull", "--quiet", "--platform", "linux/arm64", image.ref]);
  const digest = digestOf(eng, image.ref);

  const quiet = { stdio: ["ignore", "ignore", "ignore"] };
  try {
    run(eng, ["rm", "-f", name], quiet);
  } catch {}
  // --platform again: the store may hold another architecture under the tag.
  run(eng, ["create", "--name", name, "--platform", "linux/arm64", image.ref]);
  console.log(`[oci] ${image.key}: exporting the root file system`);

  let rootfsBytes = 0;
  let gzBytes = 0;
  const gzHash = createHash("sha256");
  const count = new Transform({
    transform(chunk, _enc, done) {
      rootfsBytes += chunk.length;
      done(null, chunk);
    },
  });
  const hashOut = new Transform({
    transform(chunk, _enc, done) {
      gzBytes += chunk.length;
      gzHash.update(chunk);
      done(null, chunk);
    },
  });

  try {
    const child = spawn(eng, ["export", name], { stdio: ["ignore", "pipe", "inherit"] });
    // Listen before the pipeline: a command that fails at once could
    // otherwise close before the listener is added, and the await would
    // never settle.
    const exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    await pipeline(
      child.stdout,
      count,
      zlib.createGzip({ level: 6 }),
      hashOut,
      createWriteStream(out),
    );
    const code = await exited;
    if (code !== 0) throw new Error(`${eng} export exited ${code}`);
    if (!rootfsBytes) throw new Error(`${eng} export wrote nothing`);
  } finally {
    try {
      run(eng, ["rm", "-f", name], quiet);
    } catch {}
  }

  const meta = metaFor(image, {
    rootfsBytes,
    gzBytes,
    sha256: gzHash.digest("hex"),
    digest,
  });
  await writeFile(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(
    `[oci] ${image.key}: rootfs ${MiB(rootfsBytes)}, gz ${MiB(gzBytes)}, ` +
      `memory ${meta.memoryMiB} MiB, tmpfs ${meta.tmpfsMB} MiB`,
  );
}

const selected = IMAGES.filter((i) => !only.length || only.includes(i.key));
if (!selected.length) throw new Error(`no such image: ${only.join(", ")}`);
for (const image of selected) {
  const dir = path.join(buildDir, image.oci);
  if (image.oci && existsSync(path.join(dir, "index.json"))) await mirrorOci(image, dir);
  else await mirrorRegistry(image);
}
