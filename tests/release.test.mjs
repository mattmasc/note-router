import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function runRelease(tag, pages, apiFails = false) {
  const dir = mkdtempSync(join(tmpdir(), 'note-router-release-'));
  try {
    const log = join(dir, 'calls');
    writeFileSync(join(dir, 'gh'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$MOCK_LOG"\nif [[ "$1" == api ]]; then\n  if [[ "$MOCK_FAIL" == true ]]; then exit 1; fi\n  printf '%s' "$MOCK_RELEASES"\nfi\n`, { mode: 0o755 });
    const result = spawnSync('bash', [resolve('.github/scripts/draft-release.sh')], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELEASE_TAG: tag, MOCK_LOG: log, MOCK_FAIL: String(apiFails), MOCK_RELEASES: JSON.stringify(pages) },
    });
    return { status: result.status, stderr: result.stderr, calls: readFileSync(log, 'utf8').trim().split('\n') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('creates a stable draft and uploads plugin assets', () => {
  const result = runRelease('1.0.0', [[]]);
  assert.equal(result.status, 0);
  assert.match(result.calls[1], /release create 1\.0\.0 .*--prerelease=false/);
  assert.match(result.calls[2], /release upload 1\.0\.0 main\.js manifest\.json styles\.css --clobber/);
});

test('resumes a draft on a later page and marks a prerelease', () => {
  const result = runRelease('1.1.0-beta.1', [[{ tag_name: '1.0.0', draft: false }], [{ tag_name: '1.1.0-beta.1', draft: true }]]);
  assert.equal(result.status, 0);
  assert.match(result.calls[1], /release edit 1\.1\.0-beta\.1 --prerelease=true/);
  assert.match(result.calls[2], /release upload/);
});

test('build metadata alone is not a prerelease', () => {
  const result = runRelease('1.0.0+build-1', [[]]);
  assert.equal(result.status, 0);
  assert.match(result.calls[1], /--prerelease=false/);
});

test('does not modify published releases or continue after lookup errors', () => {
  for (const result of [runRelease('1.0.0', [[{ tag_name: '1.0.0', draft: false }]]), runRelease('1.0.0', [], true)]) {
    assert.notEqual(result.status, 0);
    assert.equal(result.calls.length, 1);
  }
});
