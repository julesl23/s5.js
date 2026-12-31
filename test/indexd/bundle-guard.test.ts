import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import * as esbuild from "esbuild";

const root = resolve(import.meta.dirname, "../..");

/** Every module an entry point reaches, through static AND dynamic imports; packages by name. */
function reached(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    const name = relative(root, file);
    if (seen.has(name)) return;
    seen.add(name);
    // Without comments: examples in them import things as well.
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of code.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      const target = m[1];
      if (!target.startsWith(".")) { seen.add(target); continue; }
      const path = join(dirname(file), target).replace(/\.js$/, "");
      const found = [`${path}.ts`, join(path, "index.ts"), path].find((p) => existsSync(p) && p.endsWith(".ts"));
      if (found) visit(found);
    }
  };
  visit(join(root, entry));
  return seen;
}

describe("bundles (B2)", () => {
  // T1.1
  for (const entry of ["src/index.ts", "src/exports/core.ts", "src/exports/advanced.ts", "src/exports/media.ts"]) {
    test(`${entry} never reaches the indexd backend, the Sia SDK or the BIP-39 list`, () => {
      const all = [...reached(entry)];
      expect(all.length).toBeGreaterThan(3);
      expect(all.filter((m) => m.startsWith("src/indexd") || m === "src/exports/indexd.ts" || m.startsWith("@siafoundation/") || m.startsWith("@scure/bip39"))).toEqual([]);
    });
  }

  test("the indexd entry does reach them, and only one file knows the Sia SDK, and its worker hands it over (D1.3, D1.5)", () => {
    const all = [...reached("src/exports/indexd.ts")];
    expect(all).toContain("@siafoundation/sia-storage");
    expect(all).toContain("src/indexd/sia-adapter.ts");
    const users = all.filter((m) => m.startsWith("src/") && /["']@siafoundation\//.test(readFileSync(join(root, m), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")));
    expect(users).toEqual(["src/indexd/sia-adapter.ts"]);
    // The worker is reached by its address, not by an import, so that no page loads it as well.
    expect(all).not.toContain("src/indexd/sia-worker.ts");
    expect([...reached("src/indexd/sia-worker.ts")].filter((m) => m.startsWith("src/")).sort()).toEqual(["src/indexd/assumed.ts", "src/indexd/errors.ts", "src/indexd/port.ts", "src/indexd/sia-adapter.ts", "src/indexd/sia-remote.ts", "src/indexd/sia-worker.ts"]);
    expect(all.filter((m) => /s5-node|src\/node\/(node|p2p)\.ts|src\/s5\.ts/.test(m))).toEqual([]); // D1.2: no S5Node, no WebSocket
  });

  test("a browser build of the indexd entry has the folder store and the SDK outside, behind dynamic imports", async () => {
    const built = await esbuild.build({
      entryPoints: [join(root, "src/exports/indexd.ts")], bundle: true, format: "esm", platform: "browser", target: "es2022",
      write: false, metafile: true, splitting: true, outdir: "unused", external: ["node:*", "fs", "url", "path", "@siafoundation/sia-storage"], logLevel: "silent",
    });
    const outputs = Object.values(built.metafile.outputs);
    const main = outputs.find((o) => o.entryPoint?.endsWith("exports/indexd.ts"))!;
    const reachable = new Set<string>();
    const walk = (o: (typeof outputs)[number]) => { for (const i of o.imports) { if (i.kind === "dynamic-import") continue; reachable.add(i.path); const next = built.metafile.outputs[i.path]; if (next && !reachable.has(`!${i.path}`)) { reachable.add(`!${i.path}`); walk(next); } } };
    walk(main);
    expect([...reachable].filter((p) => p.startsWith("node:") || p.includes("siafoundation"))).toEqual([]);
  });
});
