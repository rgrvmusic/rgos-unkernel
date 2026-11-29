// The image the page runs.
//
// scripts/mirror-images.mjs writes public/oci/<key>/{meta.json,rootfs.tar.gz}.
// Its source is the OCI layout mkosi writes for the userspace profile
// (RegrooveOS/build/rgos-userspace_1, RGOS_OCI_DIR overrides it) when that
// exists. Else it pulls the registry image with podman or docker. The page
// reads the meta and fetches the tar from its own origin, so no registry,
// CORS or proxy is involved at runtime.
export const IMAGES = [
  {
    key: "rgos",
    name: "RegrooveOS",
    note: "Debian trixie userspace, systemd",
    ref: "ghcr.io/rgrvmusic/rgos-userspace:latest",
  },
];
