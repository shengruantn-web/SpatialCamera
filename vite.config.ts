import vinext from "vinext";
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import hostingConfig from "./.openai/hosting.json";
import { sites } from "./build/sites-vite-plugin";
import { thirdPartyPackages } from "./build/third-party-vite-plugin";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  // Stale-lease sweep (worker/index.ts `scheduled`). The claim path also sweeps.
  triggers: { crons: ["*/5 * * * *"] },
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "site-creator-d1",
          database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
  // S15: Workers Rate Limiting binding for the public share routes (worker/share.ts, spec §7.9): 120
  // requests per client IP per 60 s. namespace_id is an arbitrary positive integer, unique within the
  // Cloudflare account. Without this binding (or if it throws) share.ts falls back to its per-isolate limiter.
  ratelimits: [
    { name: "SHARE_LIMITER", namespace_id: "1001", simple: { limit: 120, period: 60 as const } },
  ],
};

const thirdParty = thirdPartyPackages();

export default defineConfig({
  // Module workers: the HEIC worker lazy-loads libheif with a dynamic import, which needs ES format.
  worker: { format: "es", plugins: thirdParty.workerPlugins },
  plugins: [
    vinext(),
    sites(),
    thirdParty.plugins,
    cloudflare({
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
      config: localBindingConfig,
    }),
  ],
});
