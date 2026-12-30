/**
 * Turns the raw V8 coverage that scripts/coverage.sh collects into
 * coverage/lcov.info, line by line against the files in src/.
 *
 * It fails rather than leave a report it cannot stand behind. SonarCloud only
 * logs a warning for a missing or empty one and then shows 0 %, which reads
 * like a finding about the code instead of a broken step.
 */
import { existsSync, globSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CoverageReport } from "monocart-coverage-reports";
import ts from "typescript";

const ROOT = pathToFileURL(`${resolve(".")}/`).href;
const SOURCES = globSync("src/**/*.{ts,tsx}").filter((path) => !path.endsWith(".d.ts"));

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
    return url.startsWith(`${ROOT}.next/standalone/.next/server/`) && traceable(url);
  },
  // Node's own copy of a source map has its paths normalised, which loses the
  // difference `sourcePath` goes by. Without it, the .map file is read instead.
  onEntry: async (entry: { url: string; fake?: boolean; sourceMap?: unknown }) => {
    // The code tsx ran was not kept, so which lines ran would be a guess.
    if (entry.fake) throw new Error(`${entry.url} was recorded without monocart-coverage-reports/register`);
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
