import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

import { aggregateRelease, validatePlatformDirectory } from './aggregate-release.mjs';

test('aggregation collects the platform outputs and merges macOS update metadata', () => {
  const fixture = createAggregateFixture();
  try {
    assert.deepEqual(aggregateRelease(fixture.options), [
      'Isagi-linux-x86_64.AppImage',
      'Isagi-mac-arm64.dmg',
      'Isagi-mac-arm64.zip',
      'Isagi-mac-x64.dmg',
      'Isagi-mac-x64.zip',
      'install-isagi-linux.sh',
      'latest-linux.yml',
      'latest-mac.yml',
    ]);
    const metadata = readFileSync(resolve(fixture.output, 'latest-mac.yml'), 'utf8');
    assert.match(metadata, /Isagi-mac-arm64/u);
    assert.match(metadata, /Isagi-mac-x64/u);
  } finally {
    fixture.cleanup();
  }
});

test('platform artifact validation rejects missing, unexpected, and symlinked handoffs', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'isagi-release-platform-'));
  try {
    for (const name of [
      'Isagi-linux-x86_64.AppImage',
      'install-isagi-linux.sh',
      'latest-linux.yml',
    ]) {
      writeFileSync(resolve(root, name), name);
    }
    assert.equal(validatePlatformDirectory(root, 'linux').length, 3);
    writeFileSync(resolve(root, 'unexpected'), 'no');
    assert.throws(() => validatePlatformDirectory(root, 'linux'), /unexpected entry/u);
    rmSync(resolve(root, 'unexpected'));
    rmSync(resolve(root, 'latest-linux.yml'));
    assert.throws(() => validatePlatformDirectory(root, 'linux'), /missing latest-linux/u);
    symlinkSync(resolve(root, 'install-isagi-linux.sh'), resolve(root, 'latest-linux.yml'));
    assert.throws(() => validatePlatformDirectory(root, 'linux'), /not a regular file/u);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('release workflow builds once after publication and attaches the collected assets', () => {
  const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /on:\n  release:\n    types: \[published\]/u);
  assert.doesNotMatch(workflow, /push:\n    tags:|prerelease|promote|reconcile|release-manifest/u);
  for (const use of workflow.matchAll(/uses:\s+([^\s#]+)/gu)) {
    assert.match(use[1], /^[\w-]+\/[\w-]+@[a-f0-9]{40}$/u);
  }
  assert.equal(workflow.match(/^    environment: Production$/gmu)?.length, 2);
  assert.equal(workflow.match(/contents: write/gu)?.length, 1);
  assert.equal(workflow.match(/ref: \$\{\{ github\.event\.release\.tag_name \}\}/gu)?.length, 5);
  assert.match(
    workflow,
    /attach_assets:\n    name: Attach release assets\n    needs: \[linux, mac_arm64, mac_x64\]\n/u,
  );
  assert.match(workflow, /run: gh release upload "\$RELEASE_TAG" release-assets\/\* --clobber/u);
  assert.doesNotMatch(workflow, /^  (?:classify|finalize|reconcile|publish|aggregate):$/gmu);
});

test('the npm job publishes, without an environment, the tarball it verified', () => {
  const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
  // The job's block: from its header to the next job header or the end of the file.
  const job = workflow.slice(workflow.indexOf('\n  npm:\n')).split(/(?<=.)\n  [\w-]+:\n/su)[0];
  assert.match(
    job,
    /^\n  npm:\n    name: Publish npm package\n    needs: \[linux, mac_arm64, mac_x64\]\n    runs-on: ubuntu-24\.04\n    permissions:\n      contents: read\n      id-token: write\n    steps:\n/u,
  );
  assert.doesNotMatch(job, /environment:|registry-url:|NODE_AUTH_TOKEN:/u);
  assert.equal(workflow.match(/id-token: write/gu)?.length, 1);
  assert.match(workflow, /^permissions:\n  contents: read\n\njobs:/mu);
  const skip = job.indexOf('name: Skip a version already on npm');
  const verify = job.indexOf('run: pnpm verify:npm "${{ steps.published.outputs.tarball }}"');
  const publish = job.indexOf(
    'run: npm publish "${{ steps.published.outputs.tarball }}" --access public',
  );
  assert.ok(skip > 0 && skip < verify && verify < publish, 'skip, then verify, then publish');
  assert.match(
    job,
    /VERSION="\$\(node -p "require\('\.\/apps\/cli\/package\.json'\)\.version"\)"/u,
  );
  assert.match(job, /npm view "@yourtechbudstudio\/isagi@\$\{VERSION\}" version/u);
  assert.match(
    job,
    /tarball=\.generated\/npm-package\/yourtechbudstudio-isagi-\$\{VERSION\}\.tgz/u,
  );
});

for (const spec of [
  {
    workflowPath: '.github/workflows/publish-workflow-sdk.yml',
    tagPrefix: 'workflow-sdk/v',
    packageDir: 'packages/workflow-sdk',
    packageName: '@yourtechbudstudio/isagi-workflow-sdk',
    tarballPrefix: 'yourtechbudstudio-isagi-workflow-sdk',
    buildsWorkspaceDeps: false,
  },
  {
    workflowPath: '.github/workflows/publish-workflow-verifier.yml',
    tagPrefix: 'workflow-verifier/v',
    packageDir: 'packages/workflow-verifier',
    packageName: '@yourtechbudstudio/isagi-workflow-verifier',
    tarballPrefix: 'yourtechbudstudio-isagi-workflow-verifier',
    buildsWorkspaceDeps: true,
  },
]) {
  test(`${spec.workflowPath} publishes ${spec.packageName} on ${spec.tagPrefix}* tags via trusted publishing`, () => {
    const workflow = readFileSync(resolve(spec.workflowPath), 'utf8');
    assert.match(
      workflow,
      new RegExp(`on:\\n  push:\\n    tags:\\n      - '${spec.tagPrefix}\\*'`, 'u'),
    );
    for (const use of workflow.matchAll(/uses:\s+([^\s#]+)/gu)) {
      assert.match(use[1], /^[\w-]+\/[\w-]+@[a-f0-9]{40}$/u);
    }
    assert.match(workflow, /^permissions:\n  contents: read\n\njobs:/mu);
    assert.equal(workflow.match(/id-token: write/gu)?.length, 1);
    assert.doesNotMatch(workflow, /environment:|registry-url:|NODE_AUTH_TOKEN:/u);
    assert.ok(workflow.includes(`TAG_VERSION="\${TAG_NAME#${spec.tagPrefix}}"`));
    assert.ok(workflow.includes(`require('./${spec.packageDir}/package.json').version`));
    assert.ok(workflow.includes(`npm view "${spec.packageName}@\${VERSION}" version`));
    assert.ok(
      workflow.includes(`tarball=.generated/npm-package/${spec.tarballPrefix}-\${VERSION}.tgz`),
    );
    const verifyTag = workflow.indexOf('if [ "$TAG_VERSION" != "$VERSION" ]; then');
    const skip = workflow.indexOf(`npm view "${spec.packageName}@\${VERSION}" version`);
    const check = workflow.indexOf(`run: pnpm --filter ${spec.packageName} check`);
    const pack = workflow.indexOf(
      `run: pnpm -C ${spec.packageDir} pack --pack-destination "$PWD/.generated/npm-package"`,
    );
    const publish = workflow.indexOf(
      'run: npm publish "${{ steps.published.outputs.tarball }}" --access public',
    );
    assert.ok(
      verifyTag > 0 && verifyTag < skip && skip < check && check < pack && pack < publish,
      'verify tag, then skip check, then check package, then pack, then publish',
    );
    if (spec.buildsWorkspaceDeps) {
      const buildDeps = workflow.indexOf(`run: pnpm --filter ${spec.packageName}... build`);
      assert.ok(
        buildDeps > skip && buildDeps < check,
        'builds workspace dependencies before check',
      );
    }
  });
}

function createAggregateFixture() {
  const root = mkdtempSync(resolve(tmpdir(), 'isagi-release-aggregate-'));
  const linux = resolve(root, 'linux');
  const x64 = resolve(root, 'mac-x64');
  const arm64 = resolve(root, 'mac-arm64');
  const output = resolve(root, 'output');
  for (const directory of [linux, x64, arm64]) mkdirSync(directory, { recursive: true });
  for (const name of [
    'Isagi-linux-x86_64.AppImage',
    'install-isagi-linux.sh',
    'latest-linux.yml',
  ]) {
    writeFileSync(resolve(linux, name), name);
  }
  createMacInput(x64, 'x64');
  createMacInput(arm64, 'arm64');
  return {
    cleanup: () => rmSync(root, { force: true, recursive: true }),
    options: {
      linuxDirectory: linux,
      macArm64Directory: arm64,
      macX64Directory: x64,
      outputDirectory: output,
      version: '1.2.3',
    },
    output,
  };
}

function createMacInput(directory, architecture) {
  const records = [];
  for (const extension of ['zip', 'dmg']) {
    const name = `Isagi-mac-${architecture}.${extension}`;
    const contents = Buffer.from(`${architecture}-${extension}`);
    writeFileSync(resolve(directory, name), contents);
    records.push({
      name,
      sha512: createHash('sha512').update(contents).digest('base64'),
      size: contents.length,
    });
  }
  writeFileSync(
    resolve(directory, 'latest-mac.yml'),
    `version: 1.2.3\nfiles:\n${records.map((record) => `  - url: ${record.name}\n    sha512: ${record.sha512}\n    size: ${record.size}`).join('\n')}\npath: ${records[0].name}\nsha512: ${records[0].sha512}\nreleaseDate: '2026-07-30T00:00:00.000Z'\n`,
  );
}
