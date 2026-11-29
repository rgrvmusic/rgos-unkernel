# RegrooveOS, in a tab

Run the RegrooveOS userspace and developer images in a browser tab. The
page boots a Linux kernel compiled to WebAssembly with
[unkernel](https://github.com/pithings/unkernel), starts the image's own
systemd, and opens a shell.

The site is static. The build copies the images into the site. A run needs
no registry, no CORS proxy and no server.

## How it works

1. `scripts/mirror-images.mjs` reads the OCI layout that mkosi writes for
   each profile under `RegrooveOS/build/` (`rgos-userspace_1` and
   `rgos-developer_1`, or the paths under `RGOS_BUILD`). Each layout has
   one layer, which is already the gzipped root filesystem, so it is
   copied to `public/oci/<key>/rootfs.tar.gz`. Without a local layout the
   script pulls the registry image (`ghcr.io/rgrvmusic/rgos-userspace` or
   `rgos-developer`) with podman or docker and exports the container root
   filesystem.
2. The page reads the tar from the site. The first download is kept in the
   browser's Cache Storage for the tab session. The bytes go into a
   `MemoryFs`, which unkernel mounts at `/mnt/oci` in the guest.
3. The guest unpacks the tar into a tmpfs. The systemd option starts
   `/sbin/init` as PID 1 in a PID, mount, UTS and IPC namespace, binds
   cgroup2 and `/dev` from the base, waits for systemd, and then attaches
   a shell with `nsenter`. Without the option it starts the shell directly.

systemd starts with the pids cgroup controller only. The console getty and
`systemd-resolved` are masked: the attached shell is the login path, and
DNS comes from the guest's network stack. The systemd log is
`/var/log/kw-systemd.log` in the guest.

## Network

The guest's TCP goes through a Wisp server. The page uses
`wss://wisp.unkernel.dev:6680/` by default, but that server has an origin
allow list and does not accept this site. The deployed page needs its own
Wisp server. Set the repository variable `WISP_SERVER` to
`wss://your-wisp.example/`, or set `VITE_WISP` when you run `npm run build`.
The fallback is in `WISP_SERVER` in `src/runtime.js`.

A Wisp server is one Node service behind TLS: `@mercuryworkshop/wisp-js`
with `npx wisp-js-server`, and a reverse proxy for the WebSocket upgrade.

## Build locally

Needs Node 20 or later. The local OCI layouts need no container engine.
The registry path needs podman or docker.

```sh
make userspace   # RegrooveOS/build/rgos-userspace_1
make developer   # RegrooveOS/build/rgos-developer_1
npm ci
node scripts/mirror-images.mjs
npm run dev
```

Open http://localhost:5173/?image=rgos or
http://localhost:5173/?image=rgos-developer.

The default build directory is `~/Projects/gbraad-music/RegrooveOS/build`.
Use `--build DIR` or `RGOS_BUILD` for another one. Use `--only rgos` or
`--only rgos-developer` to mirror one image. Without a local layout, the
script pulls the registry image.

The output goes to `public/oci/`. Git ignores this directory.

## Deploy

Push to `main`. The workflow `.github/workflows/pages.yml` mirrors the
images, builds the site with Vite and deploys `dist/` to GitHub Pages.
Vite uses `base: "./"`, so the project path works. Set the repository
Pages source to "GitHub Actions".

The workflow pulls the images from ghcr.io and logs in with the
`GHCR_TOKEN` secret when it is set.

## Limits

- Use Chrome or Edge with WebAssembly JSPI.
- The first run downloads the mirrored tar. A reload keeps it for the tab
  session; closing the tab drops it. A new image downloads once.
- The guest unpacks the image in the tab. The userspace needs about
  1.5 GB of memory; the developer image needs more. `meta.json` sets the
  VM memory.
- A new RegrooveOS image needs a new mirror. A push rebuilds it.
