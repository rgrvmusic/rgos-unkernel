import { defineConfig } from "vite";

// The site is served from a project path on GitHub Pages, so every URL is
// relative.
export default defineConfig({
  base: "./",
  // unkernel ships a .wasm next to its modules; leave the package alone so
  // the ?url import keeps pointing at the file.
  optimizeDeps: { exclude: ["unkernel"] },
  build: { target: "esnext" },
});
