// Generates public/third-party-notices.txt from the npm packages the build shipped (S19):
//
//   npm run notices          builds, then rewrites the file
//   npm run notices:check    after npm run build: exits 1 when the committed file is out of date
//
// build/third-party-vite-plugin.ts records the shipped packages in dist/third-party-packages.json. The
// output depends only on that list and the licence files in node_modules, so one lockfile gives one file.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const NOTICES = "public/third-party-notices.txt";
export const MANIFEST = "dist/third-party-packages.json";
const LICENCE_FILE = /^(?:licen[cs]e|copying|notice)(?:[.-][\w.-]*)?$/i;
const RULE = "=".repeat(80);

// The HEIC converter section describes libheif-js 1.23.5 exactly (bundled libheif and libde265 versions,
// commits, file names). A different version needs that text checked by hand before it can ship.
const LIBHEIF_VERSION = "1.23.5";

/** Packages whose licence text is not just their own top-level licence files. */
const LICENCE_SOURCES = {
  "@vitejs/plugin-rsc": {
    files: ["node_modules/@vitejs/plugin-react/LICENSE"],
    preface: "The package ships no licence file. Its licence is the MIT licence of its repository,\n" +
      "vitejs/vite-plugin-react; the text below is that licence as @vitejs/plugin-react ships it.",
  },
  // Only Vite's own client helper reaches the app. LICENSE.md goes on to list the code bundled into
  // Vite's Node build, none of which ships here.
  vite: { files: ["node_modules/vite/LICENSE.md"], until: "\n# Licenses of bundled dependencies" },
  "libheif-js": {
    files: ["node_modules/libheif-js/libheif-wasm/LICENSE"],
    preface: "The text below is the COPYING file distributed with libheif and libheif-js\n" +
      "(node_modules/libheif-js/libheif-wasm/LICENSE). It includes the GNU Lesser General Public License\n" +
      "version 3, the GNU General Public License version 3 that the LGPL builds on, and the MIT licence\n" +
      "that applies to some libheif example files. libde265 is distributed under the same LGPL-3.0.",
  },
};

const tidy = text => text.replace(/\r\n?/g, "\n").replace(/^\s*\n/, "").trimEnd();
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function sourceUrl({ repository, homepage }) {
  const url = typeof repository === "string" ? repository : repository?.url;
  if (!url) return homepage ?? null;
  const https = url.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/^github:/, "")
    .replace(/^([\w.-]+\/[\w.-]+)$/, "https://github.com/$1").replace(/\.git$/, "");
  return repository?.directory ? `${https} (${repository.directory})` : https;
}

async function licenceTexts(pkg, root) {
  const source = LICENCE_SOURCES[pkg.name];
  const files = source?.files ?? (await readdir(join(root, pkg.dir))).filter(name => LICENCE_FILE.test(name)).sort(compare).map(name => `${pkg.dir}/${name}`);
  if (!files.length) throw new Error(`${pkg.name} ${pkg.version} ships no licence file. Add it to LICENCE_SOURCES in scripts/third-party-notices.mjs.`);
  const texts = await Promise.all(files.map(async file => {
    const text = tidy(await readFile(join(root, file), "utf8"));
    return { file, text: source?.until ? tidy(text.split(source.until)[0]) : text };
  }));
  return { preface: source?.preface ?? null, texts };
}

/** The notices file for the manifest's packages, read from the node_modules under `root`. */
export async function renderNotices(packages, root = ROOT) {
  const sorted = [...packages].sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
  const heif = sorted.find(pkg => pkg.name === "libheif-js");
  if (heif && heif.version !== LIBHEIF_VERSION) {
    throw new Error(`libheif-js is ${heif.version}, but scripts/third-party-notices/libheif-js.txt describes ${LIBHEIF_VERSION}. Check that text against the new release, then update LIBHEIF_VERSION.`);
  }
  const entries = await Promise.all(sorted.map(async pkg => {
    const meta = JSON.parse(await readFile(join(root, pkg.dir, "package.json"), "utf8"));
    return { ...pkg, licence: meta.license ?? "see below", source: sourceUrl(meta), ...await licenceTexts(pkg, root) };
  }));

  const width = Math.max(...entries.map(e => e.name.length)) + 2;
  const out = [
    "Spatial Camera: third-party notices",
    "===================================",
    "",
    "Spatial Camera is built with the open-source packages below. \"browser\" means the package's code is",
    "sent to your browser; \"server\" means it runs in the site's Cloudflare Worker. The licence of each",
    "follows in full, after the notes on the HEIC/HEIF photo converter.",
    "",
    ...entries.map(e => `  ${e.name.padEnd(width)}${e.version.padEnd(10)}${e.licence.padEnd(12)}${e.in.join(", ")}`),
    "",
    "This file is generated from the build by `npm run notices` (scripts/third-party-notices.mjs).",
    "",
  ];
  if (heif) out.push("", tidy(await readFile(join(root, "scripts/third-party-notices/libheif-js.txt"), "utf8")), "");
  out.push("", "Licences", "--------");
  for (const e of entries) {
    out.push("", RULE, `${e.name} ${e.version}`, `Licence:  ${e.licence}`, `Used in:  ${e.in.join(", ")}`);
    if (e.source) out.push(`Source:   ${e.source}`);
    if (e.preface) out.push("", e.preface);
    for (const { file, text } of e.texts) out.push("", `--- ${file}`, "", text);
  }
  return `${out.join("\n")}\n`;
}

async function main(check) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(ROOT, MANIFEST), "utf8"));
  } catch {
    throw new Error(`${MANIFEST} is missing. Run npm run build first (npm run notices does both).`);
  }
  const text = await renderNotices(manifest.packages);
  const path = join(ROOT, NOTICES);
  if (!check) {
    await writeFile(path, text);
    console.log(`Wrote ${NOTICES} (${manifest.packages.length} packages).`);
    return 0;
  }
  const current = await readFile(path, "utf8").catch(() => "");
  if (current === text) {
    console.log(`${NOTICES} is up to date (${manifest.packages.length} packages).`);
    return 0;
  }
  const [a, b] = [current.split("\n"), text.split("\n")];
  const line = a.findIndex((value, i) => value !== b[i]) + 1 || Math.min(a.length, b.length) + 1;
  console.error(`${NOTICES} is out of date (first difference at line ${line}). Run npm run notices and commit the result.`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.includes("--check")).then(code => { process.exitCode = code; }, error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
