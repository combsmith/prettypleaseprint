/**
 * Turns the raw V8 coverage that scripts/coverage.sh collects into
 * coverage/lcov.info, line by line against the files in src/.
 *
 * It fails rather than write a report it cannot stand behind. SonarCloud only
 * logs a warning for a missing or empty one and then shows 0 %, which reads
 * like a finding about the code instead of a broken step.
 */
import { existsSync, globSync, readFileSync } from "node:fs";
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

// The two places that run src/: the built server, and the suites that import a
// module from it directly.
const ran = { server: 0, suites: 0 };

const report = new CoverageReport({
  outputDir: "coverage",
  clean: false,
  reports: ["lcovonly"],
  // No comment in the code can take lines out of the count.
  v8Ignore: false,
  entryFilter: ({ url }: { url: string }) => {
    if (url.startsWith(`${ROOT}src/`)) return ++ran.suites > 0;
    if (url.startsWith(`${ROOT}.next/standalone/.next/server/`) && traceable(url)) return ++ran.server > 0;
    return false;
  },
  // Node's own copy of a source map has its paths normalised, which loses the
  // difference `sourcePath` goes by. Without it, the .map file is read instead.
  onEntry: async (entry: { url: string; sourceMap?: unknown }) => {
    if (entry.url.includes("/.next/")) delete entry.sourceMap;
  },
  // Webpack names this app's files "webpack://<name>/./src/…". Next's own
  // bundled files are "webpack://<name>/../../src/…" and must not land on ours.
  sourcePath: (path, info) => {
    if (!info.url?.startsWith("webpack://")) return path;
    return /^webpack:\/\/[^/]+\/\.\/(src\/[^?]+)/.exec(info.url)?.[1] ?? `bundled/${path}`;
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
    ` read from ${ran.server} server bundles and ${ran.suites} modules the suites imported`,
);
// Every file, and no other: a file missing here would vanish from the figure.
const wrong = [...files.filter((file) => !SOURCES.includes(file)), ...SOURCES.filter((file) => !files.includes(file))];
if (wrong.length > 0) throw new Error(`the report names, or is missing, the wrong files: ${wrong.join(", ")}`);
if (!ran.server || !ran.suites || !covered) throw new Error("no coverage came from the server, or none from the suites");
