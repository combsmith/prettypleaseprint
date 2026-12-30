/**
 * Turns the raw V8 coverage that scripts/coverage.sh collects into
 * coverage/lcov.info, line by line against the TypeScript the app is made of:
 * src/, prisma/ and next.config.ts.
 *
 * It fails rather than leave a report it cannot stand behind. SonarCloud only
 * logs a warning for a missing or empty one and then shows 0 %, which reads
 * like a finding about the code instead of a broken step.
 */
import { existsSync, globSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CoverageReport } from "monocart-coverage-reports";
import { transform } from "next/dist/build/swc";
import ts from "typescript";

const ROOT = pathToFileURL(`${resolve(".")}/`).href;
const SOURCES = ["next.config.ts", ...globSync(["prisma/*.ts", "src/**/*.{ts,tsx}"])]
  .filter((path) => !path.endsWith(".d.ts"));

/*
 * Next compiles next.config.ts in memory and keeps no copy, so what ran is made
 * again here, with the options of next/dist/build/next-config-ts and a source
 * map. Should Next change those, the length below no longer matches.
 */
const CONFIG = `${ROOT}next.config.compiled.js`;
const config = await transform(readFileSync("next.config.ts", "utf8"), {
  filename: "next.config.ts",
  sourceMaps: true,
  jsc: { target: "es5", parser: { syntax: "typescript" }, paths: { "@/*": ["./src/*"] }, baseUrl: resolve(".") },
  module: { type: "commonjs" },
  isModule: "unknown",
});

/** A bundle of nothing but JSON has a map with no sources: nothing to trace. */
const traceable = (url: string) => {
  const map = `${fileURLToPath(url)}.map`;
  return existsSync(map) && JSON.parse(readFileSync(map, "utf8")).sources.length > 0;
};

// The files of src/ seen in the two places that run them: the built server, and
// the suites that import a module directly.
const ran = { server: new Set<string>(), suites: new Set<string>() };

const report = new CoverageReport({
  outputDir: "coverage",
  clean: false,
  reports: ["lcovonly"],
  // No comment in the code can take lines out of the count.
  v8Ignore: false,
  entryFilter: ({ url }: { url: string }) => {
    if (url.startsWith(`${ROOT}src/`)) return ran.suites.add(url).size > 0;
    if (url === CONFIG || url.startsWith(`${ROOT}prisma/`)) return true;
    return url.startsWith(`${ROOT}.next/standalone/.next/server/`) && traceable(url);
  },
  // Node's own copy of a source map has its paths normalised, which loses the
  // difference `sourcePath` goes by. Without it, the .map file is read instead.
  onEntry: async (entry) => {
    // The code tsx ran was not kept, so which lines ran would be a guess.
    if (entry.fake) {
      // Build-time entries (.next/) are always "fake" (not instrumented with register hook).
      // Exclude compiled src/ artifacts from build, but keep CONFIG for validation below.
      if (entry.url.startsWith(`${ROOT}.next/`) && entry.url !== CONFIG) {
        return;
      }
      // For non-.next/ entries, fake means register hook was not used - unexpected.
      if (!entry.url.startsWith(`${ROOT}.next/`)) {
        throw new Error(`${entry.url} was recorded without monocart-coverage-reports/register`);
      }
    }
    if (entry.url === CONFIG && entry.functions?.[0]?.ranges[0]?.endOffset !== config.code.length) {
      throw new Error("Next compiles next.config.ts differently now; see the top of this script");
    }
    if (entry.url.includes("/.next/")) delete entry.sourceMap;
  },
  // Webpack names this app's files "webpack://<name>/./src/…". Next's own
  // bundled files are "webpack://<name>/../../src/…" and must not land on ours.
  sourcePath: (path, info) => {
    if (!info.url?.startsWith("webpack://")) return path;
    const own = /^webpack:\/\/[^/]+\/\.\/(src\/[^?]+)/.exec(info.url)?.[1];
    if (own && SOURCES.includes(own)) ran.server.add(own);
    return own ?? `bundled/${path}`;
  },
  sourceFilter: (path: string) => SOURCES.includes(path),
  // A file nothing ever loaded still counts, with every line uncovered.
  all: {
    dir: "src",
    filter: (path: string) => /\.tsx?$/.test(path),
    transformer: async (entry: { sourcePath: string; source: string; sourceMap?: unknown }) => {
      const out = ts.transpileModule(entry.source, {
        fileName: entry.sourcePath,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX, sourceMap: true,
        },
      });
      entry.sourceMap = {
        ...JSON.parse(out.sourceMapText!), sources: [entry.sourcePath], sourcesContent: [entry.source],
      };
      entry.source = out.outputText;
    },
  },
});

// The form the register hook keeps the suites' code in.
const inlineMap = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(config.map).toString("base64")}`;
writeFileSync("coverage/raw/source-next-config.json",
              JSON.stringify({ url: CONFIG, source: `${config.code}\n${inlineMap}` }));

await report.addFromDir("coverage/raw");
await report.generate();

const lcov = readFileSync("coverage/lcov.info", "utf8");
const files = [...lcov.matchAll(/^SF:(.*)$/gm)].map((match) => match[1]!);
const lines = [...lcov.matchAll(/^DA:\d+,(\d+)/gm)];
const covered = lines.filter((match) => match[1] !== "0").length;
console.info(
  `${covered} of ${lines.length} lines covered (${((100 * covered) / lines.length).toFixed(1)} %) in ${files.length} of ${SOURCES.length} files;` +
    ` ${ran.server.size} of them seen in the server, ${ran.suites.size} imported by the suites`,
);
// Every file, and no other: a file missing here would vanish from the figure.
const wrong = [...files.filter((file) => !SOURCES.includes(file)), ...SOURCES.filter((file) => !files.includes(file))];
let problem = "";
if (wrong.length > 0) problem = `it names, or is missing, the wrong files: ${wrong.join(", ")}`;
else if (!ran.server.size || !ran.suites.size || !covered) problem = "nothing came from the server, or nothing from the suites";
if (problem) {
  rmSync("coverage/lcov.info");
  throw new Error(`the coverage report is not usable: ${problem}`);
}
