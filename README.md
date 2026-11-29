# RegrooveOS userspace, in a tab

Run the RegrooveOS Debian userspace in a browser tab. The page boots a
Linux kernel compiled to WebAssembly with
[unkernel](https://github.com/pithings/unkernel), starts the image's own
systemd, and opens a shell.

The site is static. The build copies the image into the site. A run needs
no registry, no CORS proxy and no server.

## How it works

1. `scripts/mirror-images.mjs` reads the OCI layout that mkosi writes for
   the userspace profile (`RegrooveOS/build/rgos-userspace_1`, or the path
   in `RGOS_OCI_DIR`). That layout has one layer, which is already the
   gzipped root filesystem, so it is copied to
   `public/oci/rgos/rootfs.tar.gz`. Without a local layout the script
   pulls `ghcr.io/rgrvmusic/rgos-userspace` with podman or docker and
   exports the container root filesystem.
2. The page reads the tar from the site. The first download is kept in the
   browser's Cache Storage for the tab session. The bytes go into a
   `MemoryFs`, which unkernel mounts at `/mnt/oci` in the guest.
3. The guest unpacks the tar into a tmpfs. The systemd option starts
   `/sbin/init` as PID 1 in a PID, mount, UTS and IPC namespace, binds
   cgroup2 and `/dev` from the base, waits for systemd, and then attaches
   a shell with `nsenter`. Without the option it starts the shell directly.

systemd starts with the pids cgroup controller only. The userspace leaves
root locked and starts no getty, so the attached shell is the login path.
The systemd log is `/var/log/kw-systemd.log` in the guest.

## Build locally

Needs Node 20 or later. The local OCI layout needs no container engine.
The registry path needs podman or docker.

```sh
npm ci
node scripts/mirror-images.mjs
npm run dev
```

Open http://localhost:5173/?image=rgos.

The default source is
`~/Projects/gbraad-music/RegrooveOS/build/rgos-userspace_1`. Use
`--oci DIR` or `RGOS_OCI_DIR` for another layout. Without one, the script
pulls the registry image.

The output goes to `public/oci/`. Git ignores this directory.

## Deploy

Push to `main`. The workflow `.github/workflows/pages.yml` mirrors the
image, builds the site with Vite and deploys `dist/` to GitHub Pages.
Vite uses `base: "./"`, so the project path works. Set the repository
Pages source to "GitHub Actions".

The package `ghcr.io/rgrvmusic/rgos-userspace` is private. Add a
`read:packages` token as the `GHCR_TOKEN` secret, or make the package
public. The workflow logs in only when the secret is set.

## Limits

- Use Chrome or Edge with WebAssembly JSPI.
- The first run downloads the mirrored tar. A reload keeps it for the tab
  session; closing the tab drops it. A new image downloads once.
- The guest unpacks the image in the tab. The userspace needs about
  1.5 GB of memory. `meta.json` sets the VM memory.
- A new RegrooveOS userspace needs a new mirror. A push rebuilds it.
