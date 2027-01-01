import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../scripts/check-launch.mjs", import.meta.url));
const dependencies = fileURLToPath(new URL("../node_modules", import.meta.url));

function candidate(t, { privacy, terms, license } = {}) {
  const root = mkdtempSync(join(tmpdir(), "spatial-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/check-launch.mjs"));
  symlinkSync(dependencies, join(root, "node_modules"), "junction");
  for (const [route, source] of [["privacy", privacy], ["terms", terms]]) {
    if (source === null) continue;
    mkdirSync(join(root, "app", route), { recursive: true });
    const title = route === "privacy" ? "Privacy" : "Terms";
    writeFileSync(join(root, "app", route, "page.tsx"), source ?? `export default function Page() { return <article className="legal"><h1>${title}</h1><p>Approved copy.</p></article>; }`);
  }
  if (license !== undefined) writeFileSync(join(root, "LICENSE"), license);
  return root;
}

function run(root, ...args) {
  const execution = spawnSync(process.execPath, [join(root, "scripts/check-launch.mjs"), ...args], { cwd: root, encoding: "utf8" });
  assert.ifError(execution.error);
  assert.equal(execution.signal, null);
  return execution;
}

function runJson(root, ...args) {
  const execution = run(root, "--json", ...args);
  assert.equal(execution.stderr, "");
  return { status: execution.status, report: JSON.parse(execution.stdout) };
}

const renderedDraft = `export default function Page() {
  const heading = "OWNER";
  return <article className="legal"><h1>Privacy</h1><p>[{heading}: legal entity]</p></article>;
}`;
const projectLicense = "Copyright 2026 Example Project Contributors. All rights reserved.\n";

test("blocks launch for a rendered owner placeholder and an absent repository licence", t => {
  const { status, report } = runJson(candidate(t, { privacy: renderedDraft }));
  assert.equal(status, 1);
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.repository.checks.filter(check => check.status === "blocked").map(check => check.id), ["privacy-copy", "repository-license"]);
  assert.match(report.repository.checks.find(check => check.id === "privacy-copy").detail, /legal entity/);
});

test("blocks repository checks if a legal page cannot be rendered", t => {
  const { status, report } = runJson(candidate(t, { terms: null, license: projectLicense }), "--repository-only");
  assert.equal(status, 1);
  assert.equal(report.status, "blocked");
  assert.match(report.repository.checks.find(check => check.id === "terms-copy").detail, /render/i);
});

test("blocks a remaining public draft notice and a placeholder licence file", t => {
  const privacy = `export default function Page() { return <article className="legal"><h1>Privacy</h1><p className="notice">Draft. The highlighted items are for the site’s operator to fill in before launch.</p></article>; }`;
  const { status, report } = runJson(candidate(t, { privacy, license: "# Repository License\n\nTBD\n" }));
  assert.equal(status, 1);
  assert.deepEqual(report.repository.checks.filter(check => check.status === "blocked").map(check => check.id), ["privacy-copy", "repository-license"]);
});

test("requires release, operator, deployment, physical device and pilot evidence after repository checks clear", t => {
  const { status, report } = runJson(candidate(t, { license: projectLicense }));
  assert.equal(status, 1);
  assert.equal(report.repository.status, "clear");
  assert.equal(report.status, "review-required");
  assert.deepEqual(report.review.map(check => check.id), ["release-review", "operator-decisions", "deployment", "hardware", "pilot-evidence"]);
  assert.ok(report.review.every(check => check.status === "review-required"));
});

test("allows a successful exit for repository-only scope", t => {
  const { status, report } = runJson(candidate(t, { license: projectLicense }), "--repository-only");
  assert.equal(status, 0);
  assert.equal(report.scope, "repository");
  assert.equal(report.status, "clear");
});

test("prints actionable paths in the human-readable report", t => {
  const { status, stdout } = run(candidate(t, { privacy: renderedDraft }));
  assert.equal(status, 1);
  assert.match(stdout, /\/privacy/);
  assert.match(stdout, /docs\/LAUNCH\.md/);
});
