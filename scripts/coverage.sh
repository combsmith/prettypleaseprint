#!/usr/bin/env bash
#
# How much of the app the verification suites run, as coverage/lcov.info for
# SonarCloud (.github/workflows/sonarcloud.yml, docs/development.md "Coverage").
#
# There is no unit-test runner to ask. The suites drive a running server, so
# this records what the server ran: it builds the app with source maps, serves
# it on this machine under Node's own coverage recorder, runs every suite CI
# runs, unchanged, and maps the result back to the TypeScript.
#
# It needs what the suites need, already up: Postgres, Mailpit and the two
# stand-ins, a .env that points at them, and the app's own settings from
# docker-compose.test.yml in .env.coverage. The workflow prepares all of it.
#
# DESTRUCTIVE, as the suites are: they empty the database .env points at.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

for file in .env .env.coverage; do
  [[ -f "$file" ]] || { echo "coverage: $file is missing; see the head of this script" >&2; exit 1; }
done

# The list CI runs, read from CI, so a suite added there is counted here.
suites="$(grep -oE 'npm run (verify|probe):[a-z-]+' .github/workflows/ci.yml | awk '{ print $3 }')"
[[ -n "$suites" ]] || { echo "coverage: found no suites in ci.yml" >&2; exit 1; }

rm -rf coverage .next
mkdir -p coverage/raw
raw="$PWD/coverage/raw"

set -a
# shellcheck disable=SC1091
. ./.env
set +a
# The server changes directory when it starts, so a relative path would move.
mkdir -p "$MODELS_ROOT"
models="$(cd "$MODELS_ROOT" && pwd)"

# One script, recorded. By its path rather than `npm run`: the hook that keeps
# the code tsx ran, without which its line numbers cannot be trusted, has to load
# after tsx does.
record() {
  NODE_V8_COVERAGE="$raw" node_modules/.bin/tsx --import monocart-coverage-reports/register -- "$1"
}

# Recorded for next.config.ts, which only runs now.
PPP_COVERAGE=1 NODE_V8_COVERAGE="$raw" npm run build
# And for nothing else. The build loads the parts of src/ which that file imports
# as well, compiled its own way, and the report would lay those line numbers over
# the code the suites ran.
node -e '
  const fs = require("node:fs");
  for (const name of fs.readdirSync(process.argv[1])) {
    const file = `${process.argv[1]}/${name}`;
    const { result } = JSON.parse(fs.readFileSync(file, "utf8"));
    const kept = result.filter(({ url }) => url.endsWith("/next.config.compiled.js"));
    if (kept.length > 0) fs.writeFileSync(file, JSON.stringify({ result: kept }));
    else fs.rmSync(file);
  }
' -- "$raw"
# What the Dockerfile copies beside the bundle, and the source maps, which
# Next does not trace into it for the middleware.
cp -R .next/static .next/server .next/standalone/.next/
cp -R public .next/standalone/

node_modules/.bin/prisma migrate deploy
record prisma/seed.ts

(
  set -a
  # shellcheck disable=SC1091
  . ./.env.coverage
  # .env again: it knows the database, the mail and the files from this side.
  # shellcheck disable=SC1091
  . ./.env
  MODELS_ROOT="$models"
  export NODE_ENV=production PORT=3000 HOSTNAME=127.0.0.1 NODE_V8_COVERAGE="$raw"
  exec node .next/standalone/server.js
) >coverage/server.log 2>&1 &
server=$!
stop() {
  local status=$?
  kill "$server" 2>/dev/null || true
  [[ "$status" -eq 0 ]] || tail -n 200 coverage/server.log
}
trap stop EXIT

for attempt in $(seq 60); do
  curl -fsS -m 3 http://localhost:3000/api/health >/dev/null 2>&1 && break
  [[ "$attempt" -lt 60 ]] || { echo "coverage: the app never became healthy" >&2; exit 1; }
  sleep 1
done

# Whether the suites pass is the `verify` gate's to say, against the real image.
# Here a suite that stops early would lower the figure without a word, so it
# still has to pass; a second go keeps one lost race from failing the scan.
for suite in $suites; do
  echo "== $suite"
  script="$(node -p 'require("./package.json").scripts[process.argv[1]].replace(/^tsx /, "")' -- "$suite")"
  record "$script" || {
    echo "::warning title=Coverage::$suite failed once and is being run again"
    record "$script"
  }
done

# The recorder writes its file as the process leaves, so wait for that.
kill -TERM "$server"
# Its exit status after SIGTERM is Next's to choose; the report check below is
# what says whether the recording is whole.
wait "$server" || true

node_modules/.bin/tsx scripts/coverage-report.ts
