import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type { Plugin, PluginOption } from "vite";

/** Where the build records the npm packages it shipped; scripts/third-party-notices.mjs reads it. */
export const THIRD_PARTY_MANIFEST = "dist/third-party-packages.json";

type Shipped = { name: string; version: string; dir: string; in: Set<"browser" | "server"> };

// Code bundlers inject from their own packages, under virtual module ids.
const VIRTUAL_PACKAGES: [RegExp, string][] = [[/^\0?vite\//, "vite"], [/^\0?rolldown\//, "rolldown"]];

/** The node_modules directory of the package a module or asset came from, or null for app code. */
function packageDir(id: string, root: string) {
  const path = id.replace(/^\0/, "").split("?")[0];
  for (const [pattern, name] of VIRTUAL_PACKAGES) if (pattern.test(id)) return resolve(root, "node_modules", name);
  const at = path.lastIndexOf("/node_modules/");
  if (at === -1) return null;
  const rest = path.slice(at + "/node_modules/".length).split("/");
  return path.slice(0, at + "/node_modules/".length) + rest.slice(0, rest[0].startsWith("@") ? 2 : 1).join("/");
}

/**
 * The packages a published file bundles inside itself (fflate inside Spark's dist build), as the
 * `sources` of its sibling source map name them, resolved from `dir` the way Node resolves imports.
 */
async function bundledPackageDirs(file: string, dir: string) {
  let sources: unknown;
  try {
    sources = JSON.parse(await readFile(`${file}.map`, "utf8")).sources;
  } catch {
    return [];
  }
  if (!Array.isArray(sources)) return [];
  const names = new Set(sources.flatMap(source => {
    const rest = typeof source === "string" ? source.split("node_modules/").slice(1).at(-1)?.split("/") : undefined;
    return rest && rest.length > 1 ? [rest.slice(0, rest[0].startsWith("@") ? 2 : 1).join("/")] : [];
  }));
  return [...names].map(name => {
    for (let from = dir; ; from = dirname(from)) {
      const candidate = resolve(from, "node_modules", name);
      if (existsSync(resolve(candidate, "package.json"))) return candidate;
      if (dirname(from) === from) throw new Error(`${file}.map says ${name} is bundled into it, but ${name} is not installed, so its licence cannot be read.`);
    }
  });
}

/**
 * Records every npm package with code in the browser or server output (modules that survive tree-shaking,
 * assets such as the libheif .wasm, and the packages their source maps say they bundle) in
 * THIRD_PARTY_MANIFEST. `plugins` goes in `plugins`; `workerPlugins` in `worker.plugins`, because web worker bundles do not run the main plugins.
 */
export function thirdPartyPackages(): { plugins: Plugin; workerPlugins: () => PluginOption[] } {
  const shipped = new Map<string, Shipped>();
  let root = process.cwd();

  const plugin = (worker: boolean): Plugin => ({
    name: worker ? "third-party-packages:worker" : "third-party-packages",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    async generateBundle(_options, bundle) {
      const where = worker || this.environment?.name === "client" ? "browser" : "server";
      const ids = Object.values(bundle).flatMap(output => output.type === "chunk"
        ? Object.entries(output.modules).filter(([, module]) => module.renderedLength > 0).map(([id]) => id)
        : output.originalFileNames.map(name => resolve(root, name)));
      const dirs = new Set<string>();
      for (const id of ids) {
        const dir = packageDir(id, root);
        if (dir === null) continue;
        dirs.add(dir);
        for (const bundled of await bundledPackageDirs(id.replace(/^\0/, "").split("?")[0], dir)) dirs.add(bundled);
      }
      for (const dir of dirs) {
        const { name, version } = JSON.parse(await readFile(resolve(dir, "package.json"), "utf8"));
        const key = `${name}@${version}`;
        const entry = shipped.get(key) ?? { name, version, dir: relative(root, dir).split("\\").join("/"), in: new Set() };
        entry.in.add(where);
        shipped.set(key, entry);
      }
      const packages = [...shipped.values()]
        .sort((a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en"))
        .map(entry => ({ ...entry, in: [...entry.in].sort() }));
      const manifest = resolve(root, THIRD_PARTY_MANIFEST);
      await mkdir(dirname(manifest), { recursive: true });
      await writeFile(manifest, `${JSON.stringify({ packages }, null, 2)}\n`);
    },
  });

  return { plugins: plugin(false), workerPlugins: () => [plugin(true)] };
}
