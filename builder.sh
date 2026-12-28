#!/bin/sh
set -eu
cd "$(dirname "$0")"

image=subsyncarr-ng:latest
tmp=$(mktemp -d)
container=
cleanup() {
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Keep the current tag intact until the candidate passes its startup checks.
docker build --load --iidfile "$tmp/image" "$@" .
candidate=$(cat "$tmp/image")
container=$(docker run -d --network none -e CRON_SCHEDULE=disabled -e WEB_HOST=127.0.0.1 "$candidate")
if ! docker exec -i "$container" node - <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {setTimeout: wait} = require('node:timers/promises');

(async () => {
  const base = 'http://127.0.0.1:3000';
  for (let i = 0; i < 60; i++) {
    const response = await fetch(base, {signal: AbortSignal.timeout(2000)}).catch(() => null);
    if (!response) {
      await wait(250);
      continue;
    }
    assert.equal(response.status, 200);
    assert.match(await response.text(), /id="runSettingsModal"/);
    const settings = await fetch(base + '/api/run/settings', {signal: AbortSignal.timeout(5000)});
    assert.equal(settings.status, 200);
    const data = await settings.json();
    assert.deepEqual(data.engines.slice().sort(), ['alass', 'autosubsync', 'ffsubsync', 'subsync']);
    assert(data.fields.general.some(([name]) => name === 'force'));
    assert(data.maxAttempts > 1);
    console.log('WebUI and engine settings passed on Alpine ' + fs.readFileSync('/etc/alpine-release', 'utf8').trim());
    return;
  }
  throw new Error('Dashboard did not start');
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
then
  docker logs --tail 40 "$container" >&2
  exit 1
fi

sha256sum public/*.js public/*.css public/index.html entrypoint.sh > "$tmp/assets"
sed 's|  entrypoint.sh$|  /entrypoint.sh|' "$tmp/assets" | docker exec -i "$container" sha256sum -c -
docker tag "$candidate" "$image"
echo "Verified $image ($candidate)"
