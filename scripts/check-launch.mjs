// Offline preflight for public launch or customer onboarding. See docs/LAUNCH.md.
import { lstat, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "LICENCE.txt", "COPYING", "COPYING.md", "COPYING.txt"];
const LICENSE_DRAFT = /\[OWNER\s*:|^\s*(?:#+\s*)?(?:licen[cs]e\s*[:=–-]\s*)?(?:tbd|todo|placeholder|pending|coming soon|to be (?:decided|determined|added))\b/im;
// A heading, SPDX name or copyright line alone does not supply the terms. Their validity needs human review.
const LICENSE_TERMS = /\b(?:all rights reserved|public domain|redistributions?|permission|you may (?:copy|use|distribute)|permitted to (?:copy|use|distribute)|grant of (?:licen[cs]e|rights))\b/i;

const reviewGates = [
  ["release-review", "Record the candidate commit, reviewed changelog and PRD, green CI, and an online dependency audit for the locked tree."],
  ["operator-decisions", "Record the responsible processor operator and approvals for the repository licence, contact routes and the effective Privacy and Terms."],
  ["deployment", "Record the live commit and origin, dedicated lab isolation and fair dispatch checks, verified gateway and platform settings, production smoke and rollback evidence."],
  ["hardware", "Record a production capture on the supported GPU backend, physical iOS and Android checks and production Lighthouse. Validate CUDA and XR before including them in the pilot scope."],
  ["pilot-evidence", "Record the pilot owner's decision to proceed, permitted inputs, acceptance criteria and the measured outcome of a real lab workflow before claiming validation."],
].map(([id, detail]) => ({ id, status: "review-required", detail }));

async function checkLegalPage(route, title) {
  const file = `app/${route}/page.tsx`;
  const id = `${route}-copy`;
  try {
    const { build } = await import("esbuild");
    const result = await build({
      absWorkingDir: ROOT,
      entryPoints: [file],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
      jsx: "automatic",
      packages: "external",
      logLevel: "silent",
    });
    const compiled = { exports: {} };
    new Function("require", "module", "exports", result.outputFiles[0].text)(require, compiled, compiled.exports);
    const { createElement } = require("react");
    const { renderToStaticMarkup } = require("react-dom/server");
    const html = renderToStaticMarkup(createElement(compiled.exports.default));
    if (!html.includes(`<h1>${title}</h1>`)) return { id, status: "blocked", detail: `/${route} does not render the ${title} heading (${file}).` };

    const content = html.replace(/<\/(?:h[1-6]|p|li|div|section|article)>/g, " ").replace(/<[^>]+>/g, "");
    const placeholders = [...content.matchAll(/\[OWNER\s*:\s*([^\]]*)\]/gi)];
    const issues = [];
    if (placeholders.length) issues.push(`${placeholders.length} owner placeholders (${[...new Set(placeholders.map(match => match[1].trim()))].join(", ")})`);
    else if (/\[OWNER\s*:/i.test(content) || /class="[^"]*\bowner-fact\b/.test(html)) issues.push("unresolved owner copy");
    if (/\bDraft\.\s+The highlighted items\b/i.test(content)) issues.push("a public draft notice");
    if (issues.length) return { id, status: "blocked", detail: `/${route} renders ${issues.join(" and ")}. Resolve the approved copy in ${file} and components/LegalPage.tsx.` };
    return { id, status: "clear", detail: `/${route} renders without the draft notice or owner markers.` };
  } catch {
    return { id, status: "blocked", detail: `Could not render /${route} from ${file}. Check the page and install the locked dependencies with npm ci.` };
  }
}

async function checkLicense() {
  const id = "repository-license";
  for (const file of LICENSE_FILES) {
    const path = join(ROOT, file);
    try {
      const stat = await lstat(path);
      if (!stat.isFile()) return { id, status: "blocked", detail: `${file} is not a regular root licence file.` };
      const contents = await readFile(path, "utf8");
      if (LICENSE_DRAFT.test(contents) || !LICENSE_TERMS.test(contents)) {
        return { id, status: "blocked", detail: `${file} appears incomplete. Add the owner-approved repository licence terms.` };
      }
      return { id, status: "clear", detail: `${file} contains licence terms for the owner to review.` };
    } catch (error) {
      if (error.code !== "ENOENT") return { id, status: "blocked", detail: `Could not read ${file}.` };
    }
  }
  return { id, status: "blocked", detail: "No root repository licence was found. Record the owner's decision and add the agreed licence text." };
}

const USAGE = "Usage: npm run launch:check -- [--repository-only] [--json] [--help]";

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { json: { type: "boolean" }, "repository-only": { type: "boolean" }, help: { type: "boolean" } } }));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(`${USAGE}\nChecks public launch and customer-onboarding gates. Sandbox acceptance is documented in docs/LAUNCH.md.`);
    return 0;
  }

  const checks = await Promise.all([checkLegalPage("privacy", "Privacy"), checkLegalPage("terms", "Terms"), checkLicense()]);
  const blocked = checks.some(check => check.status === "blocked");
  const scope = values["repository-only"] ? "repository" : "launch";
  const report = {
    scope,
    status: blocked ? "blocked" : scope === "repository" ? "clear" : "review-required",
    repository: { status: blocked ? "blocked" : "clear", checks },
    review: reviewGates,
  };

  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    for (const check of checks) console.log(`${check.status === "blocked" ? "BLOCKED" : "CLEAR"}  ${check.detail}`);
    if (scope === "launch") for (const check of reviewGates) console.log(`REVIEW  ${check.detail}`);
    console.log(`Spatial Camera ${scope === "launch" ? "public launch" : scope} checks: ${report.status}. See docs/LAUNCH.md.`);
  }
  return report.status === "clear" ? 0 : 1;
}

process.exitCode = await main();
