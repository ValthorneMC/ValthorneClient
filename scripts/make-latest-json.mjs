// Writes the updater manifest for a release from its uploaded bundles and signatures.
// Usage: node scripts/make-latest-json.mjs <release-id> > latest.json   (needs the gh CLI)
import { execFileSync } from 'node:child_process';

const repo = process.env.GITHUB_REPOSITORY ?? 'ValthorneMC/ValthorneClient';
const releaseId = process.argv[2];
if (!releaseId) throw new Error('Missing release id');

const gh = (...args) => execFileSync('gh', ['api', ...args], { encoding: 'utf8' });

// Bundle suffix -> updater keys it serves. The plain `os-arch` key is the default installer.
const BUNDLES = {
  '_aarch64.app.tar.gz': ['darwin-aarch64', 'darwin-aarch64-app'],
  '_x64.app.tar.gz': ['darwin-x86_64', 'darwin-x86_64-app'],
  '_amd64.AppImage': ['linux-x86_64', 'linux-x86_64-appimage'],
  '_amd64.deb': ['linux-x86_64-deb'],
  '.x86_64.rpm': ['linux-x86_64-rpm'],
  '_x64_en-US.msi': ['windows-x86_64', 'windows-x86_64-msi'],
  '_x64-setup.exe': ['windows-x86_64-nsis'],
};

const release = JSON.parse(gh(`repos/${repo}/releases/${releaseId}`));
const platforms = {};

for (const [suffix, keys] of Object.entries(BUNDLES)) {
  const bundle = release.assets.find((asset) => asset.name.endsWith(suffix));
  const signature = bundle && release.assets.find((asset) => asset.name === `${bundle.name}.sig`);
  if (!signature) throw new Error(`Release is missing the ${suffix} bundle or its signature`);

  const content = gh('-H', 'Accept: application/octet-stream', signature.url).trim();
  for (const key of keys) platforms[key] = { signature: content, url: bundle.url };
}

const manifest = {
  version: release.tag_name.replace(/^v/, ''),
  notes: release.body,
  pub_date: new Date().toISOString(),
  platforms,
};
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
