/**
 * What the package brings along (security review 2026-12-30). The small web server of August 2025
 * (`src/server.ts`: no password, every network interface, uploads under the operator's identity) is
 * gone, and with it the packages only it needed. Whatever the library imports must be declared.
 */
import { describe, expect, test } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("the package", () => {
  test("has no web server and no script that starts one", () => {
    expect(existsSync("src/server.ts")).toBe(false);
    expect(pkg.scripts.start).toBeUndefined();
  });

  test("does not make every app install what nothing in the library uses", () => {
    for (const name of ["express", "cors", "axios", "node-fetch"]) expect(pkg.dependencies[name], name).toBeUndefined();
  });

  test("declares every package the library imports", () => {
    const declared = new Set([...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies ?? {})]);
    const builtin = new Set(builtinModules);
    const missing = new Set<string>();
    for (const file of files("src")) {
      const code = readFileSync(file, "utf8");
      for (const m of code.matchAll(/^\s*(?:import|export)\s(?!type\b)[^;]*?from\s+["']([^"'.][^"']*)["']|import\(\s*["']([^"'.][^"']*)["']\s*\)/gm)) {
        const spec = m[1] ?? m[2];
        if (spec.startsWith("node:") || spec.startsWith("@/")) continue;
        const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        if (!builtin.has(name) && !declared.has(name)) missing.add(`${name} (${file})`);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
