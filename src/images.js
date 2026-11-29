// The images the page runs.
//
// scripts/mirror-images.mjs writes public/oci/<key>/{meta.json,rootfs.tar.gz}.
// Its source is the OCI layout mkosi writes for each profile
// (RegrooveOS/build/<oci>, RGOS_BUILD or --build overrides the build
// directory) when that exists. Else it pulls the registry image with podman
// or docker. The page reads the meta and fetches the tar from its own
// origin, so no registry, CORS or proxy is involved at runtime.
export const IMAGES = [
  {
    key: "rgos",
    name: "RegrooveOS",
    note: "Debian trixie userspace, systemd",
    ref: "ghcr.io/rgrvmusic/rgos-userspace:latest",
    oci: "rgos-userspace_1",
  },
  {
    key: "rgos-developer",
    name: "RegrooveOS developer",
    note: "the userspace with apt, ssh, podman and the debug tools",
    ref: "ghcr.io/rgrvmusic/rgos-developer:latest",
    oci: "rgos-developer_1",
  },
];
