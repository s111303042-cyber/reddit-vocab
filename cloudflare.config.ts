import { defineConfig, bindings } from "cf/config";

export default defineConfig({
  worker: {
    name: "reddit-bilingual-api",
    entrypoint: "./worker.js",
    compatibilityDate: "2026-12-04",
    env: {
      AI: bindings.ai(),
      FEED_CACHE: bindings.kv({ id: "c413a516cbe1421d81b9b90f0a6ab403" }),
      GEMINI_API_KEY: bindings.secret(),
    },
  },
});
