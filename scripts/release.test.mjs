import assert from 'node:assert/strict';
import {readFileSync, statSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const json = path => JSON.parse(read(path));
const manifest = json('package.json');
const tag = `v${manifest.version}`;

test('release, workspace and Heart versions agree', () => {
  if (process.env.RELEASE_TAG !== undefined) {
    assert.equal(process.env.RELEASE_TAG, tag, 'The Git tag must match package.json.');
  }

  const lock = json('package-lock.json');
  assert.equal(lock.version, manifest.version, 'The lockfile version must match package.json.');
  for (const path of ['', ...manifest.workspaces]) {
    const packagePath = path ? `${path}/package.json` : 'package.json';
    assert.equal(json(packagePath).version, manifest.version, `${packagePath} reports the wrong version.`);
    assert.equal(lock.packages[path]?.version, manifest.version, `The lockfile entry for ${packagePath} is out of date.`);
  }

  for (const [path, version] of [
    ['core/pyproject.toml', /^version\s*=\s*"([^"]+)"/m],
    ['core/mymio_heart/app.py', /^APP_VERSION\s*=\s*"([^"]+)"/m],
  ]) {
    assert.equal(read(path).match(version)?.[1], manifest.version, `${path} reports the wrong version.`);
  }
});

test('the source release has notes, tagged download links and setup entry points', () => {
  const notes = read('CHANGELOG.md').split(/^##[ \t]+/m).slice(1)
    .map(section => section.split(/\r?\n/))
    .find(([heading]) => heading.trim() === manifest.version);
  assert.ok(notes?.slice(1).some(line => line.trim()), `Write release notes for ${tag} in CHANGELOG.md.`);

  const readme = read('README.md');
  for (const link of [
    `https://github.com/getmymio/mymio-app/releases/tag/${tag}`,
    `https://github.com/getmymio/mymio-app/releases/download/${tag}/Mymio-${manifest.version}-source.zip`,
  ]) {
    assert.ok(readme.includes(`(${link})`), `README.md must link to ${link}.`);
  }
  for (const name of ['setup.bat', 'setup.command', 'setup.sh']) {
    const entry = statSync(new URL(name, root));
    assert.ok(entry.isFile() && entry.size > 0, `The source archive needs ${name}.`);
    if (name === 'setup.command' && process.platform !== 'win32') {
      assert.ok(entry.mode & 0o111, 'Make setup.command executable before tagging the release.');
    }
  }
});
