/**
 * Lets a script outside Next import modules that start with
 * `import "server-only"`. Next resolves that package itself and it is not
 * installed, so plain Node cannot. Used by `verify:sso` for the one probe that
 * has to call the app's own server code in process (scripts/passwords-off-probe.ts):
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/passwords-off-probe.ts
 */
import { register } from "node:module";

// Under scripts/coverage.sh the scripts started this way are recorded too, and
// this is the one place that is loaded after tsx in each of them. Import the
// coverage register first, before resolving anything else.
if (process.env.NODE_V8_COVERAGE) {
  await import("monocart-coverage-reports/register");
}

register(
  "data:text/javascript," +
    encodeURIComponent(
      'export async function resolve(specifier, context, next) {' +
        ' if (specifier === "server-only") return { url: "data:text/javascript,", shortCircuit: true };' +
        " return next(specifier, context); }",
    ),
);
