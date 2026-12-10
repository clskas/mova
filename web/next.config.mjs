import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const buildId = (
  process.env.NEXT_PUBLIC_BUILD_ID ||
  process.env.GITHUB_SHA ||
  process.env.RENDER_GIT_COMMIT ||
  process.env.SOURCE_VERSION ||
  ""
).trim() || `dev-${Date.now()}`;

const root = dirname(fileURLToPath(import.meta.url));
const versionPath = join(root, "public", "version.json");
const versionBody = JSON.stringify({
  buildId,
  version: process.env.npm_package_version ?? "0.1.0",
});
mkdirSync(join(root, "public"), { recursive: true });
try {
  if (readFileSync(versionPath, "utf8") !== versionBody) writeFileSync(versionPath, versionBody);
} catch {
  writeFileSync(versionPath, versionBody);
}

const swPath = join(root, "public", "sw.js");
try {
  let sw = readFileSync(swPath, "utf8");
  if (!sw.includes("__MOVA_BUILD_ID__") && !/BUILD_ID:/.test(sw)) {
    sw = `/* BUILD_ID: __MOVA_BUILD_ID__ */\n` + sw;
  }
  sw = sw.replace(/\/\* BUILD_ID:[^*]*\*\//g, "/* BUILD_ID: __MOVA_BUILD_ID__ */");
  const stamped = sw.replace(/__MOVA_BUILD_ID__/g, buildId);
  if (stamped !== readFileSync(swPath, "utf8")) writeFileSync(swPath, stamped);
} catch {
  /* sw.js optional in some contexts */
}

/**
 * Site statique (Render « Static Site », gratuit) : `next build` écrit tout dans out/.
 * Les en-têtes HTTP (sécurité, no-store sur sw.js et version.json) sont posés par Render.
 */
/** @type {import('next').NextConfig} */
const nextConfig = {
  generateBuildId: () => buildId,
  env: { NEXT_PUBLIC_BUILD_ID: buildId },
  output: "export",
  images: { unoptimized: true },
  poweredByHeader: false,
};

export default nextConfig;
