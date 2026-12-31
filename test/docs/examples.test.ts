/**
 * Every example in the documentation is checked against the types of the library. Until 2026-12-31 the website told
 * people to encrypt with `{ encrypt: true }`, an option that has never existed and is ignored: their files were stored
 * readable. The README named a package that does not exist. Nobody had ever compiled the examples.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const site = join(root, "website/src/content/docs"); // a repository of its own, checked where it is there
const files = [join(root, "README.md"), join(root, "docs/API.md"), ...(existsSync(site) ? readdirSync(site).filter((f) => /\.mdx?$/.test(f) && f !== "changelog.md").map((f) => join(site, f)) : [])];

/** What is wrong with a library call. Not: names an example leaves open, such as `imageData`. */
const COUNTS = new Set([2305, 2307, 2322, 2339, 2345, 2349, 2353, 2551, 2554, 2559, 2561, 2614, 2724, 2739, 2740, 2741, 2769]);
const GIVEN: Record<string, string> = { s5: "All.S5", fs: "All.FS5", advanced: "All.FS5Advanced", walker: "All.DirectoryWalker", batch: "All.BatchOperations" };
const LIBRARY = ["S5", "FS5", "FS5Advanced", "MediaProcessor", "DirectoryWalker", "BatchOperations", "S5Indexd", "formatCID", "parseCID", "verifyCID", "cidToString", "isS5DirectoryLoadError", "isS5PathNotFoundError", "isS5PortalError"];

function examples(file: string): Array<{ name: string; code: string }> {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/^```(?:typescript|ts|javascript|js|tsx)\r?\n([\s\S]*?)^```/gm)].map((m) => {
    const before = text.slice(0, m.index), code = m[1], line = before.split("\n").length + 1;
    const about = /indexd/.test([...before.matchAll(/^##? .*$/gm)].at(-1)?.[0] ?? "") || /indexd/.test(basename(file)) || /S5Indexd/.test(code);
    const uses = (v: string) => new RegExp(`(?<![.\\w/@-])${v}\\b`).test(code);
    const has = (v: string) => new RegExp(`\\b(?:const|let|var)\\s+(?:${v}\\b|\\{[^}]*\\b${v}\\b)|\\(\\s*${v}\\s*:|import[^;"']*\\b${v}\\b|\\b(?:class|interface|function|type)\\s+${v}\\b`).test(code);
    let given = 'import type * as All from "@julesl23/s5js"; import type { S5Indexd as OwnSia } from "@julesl23/s5js/indexd"; ';
    for (const [v, type] of Object.entries(GIVEN)) if (uses(v) && !has(v)) given += `declare const ${v}: ${about && v === "s5" ? "OwnSia" : type}; `;
    for (const v of LIBRARY) if (uses(v) && !has(v)) given += `import { ${v} } from "@julesl23/s5js${v === "S5Indexd" ? "/indexd" : ""}"; `;
    return { name: `${basename(file)}:${line}`, code: `${given}\n${code}\nexport {};\n` };
  });
}

function mistakes(all: Array<{ name: string; code: string }>): string[] {
  const at = new Map(all.map((e, i) => [join(root, `example-${i}.ts`), e]));
  const options: ts.CompilerOptions = {
    noEmit: true, skipLibCheck: true, strict: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], types: ["node"], baseUrl: root,
    paths: { "@julesl23/s5js": ["src/index.ts"], "@julesl23/s5js/*": ["src/exports/*.ts"], "@/*": ["src/*"] },
  };
  const host = ts.createCompilerHost(options), { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => at.has(f) || fileExists(f);
  host.readFile = (f) => at.get(f)?.code ?? readFile(f);
  host.getSourceFile = (f, ...rest) => (at.has(f) ? ts.createSourceFile(f, at.get(f)!.code, ts.ScriptTarget.ES2022) : getSourceFile(f, ...rest));
  const program = ts.createProgram([...at.keys()], options, host);
  return [...at].flatMap(([f, e]) => {
    const source = program.getSourceFile(f)!;
    if (program.getSyntacticDiagnostics(source).length) return []; // a signature, not a program
    return program.getSemanticDiagnostics(source).filter((d) => COUNTS.has(d.code)).map((d) => `${e.name} +${source.getLineAndCharacterOfPosition(d.start ?? 0).line}: ${ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 200)}`);
  });
}

test("the check itself notices what has gone wrong before", () => {
  const given = 'import { S5 } from "@julesl23/s5js"; declare const s5: S5;\n';
  expect(mistakes([{ name: "a", code: `${given}await s5.fs.put("home/a", "x", { encrypt: true });` }])).toHaveLength(1);
  expect(mistakes([{ name: "b", code: 'import { generatePhrase } from "@julesl23/s5js";' }])).toHaveLength(1);
  expect(mistakes([{ name: "c", code: 'import { S5 } from "@s5-dev/s5js";' }])).toHaveLength(1);
  expect(mistakes([{ name: "d", code: `${given}await s5.fs.put("home/a", "x", { encryption: { algorithm: "xchacha20-poly1305" } });` }])).toEqual([]);
}, 120_000);

test("every example in the documentation fits the library", () => {
  const all = files.flatMap(examples);
  expect(all.length).toBeGreaterThan(150);
  expect(mistakes(all)).toEqual([]);
}, 120_000);
