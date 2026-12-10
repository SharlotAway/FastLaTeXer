const repository = 'SharlotAway/TeXLoom';

function compareVersions(left, right) {
  const stable = /^v?(\d+)\.(\d+)\.(\d+)$/;
  const a = stable.exec(left);
  const b = stable.exec(right);
  if (!a || !b) return 0;
  for (let i = 1; i <= 3; i++) {
    const difference = Number(a[i]) - Number(b[i]);
    if (difference) return difference;
  }
  return 0;
}

async function findUpdate(currentVersion, request = fetch) {
  const response = await request(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'TeXLoom' },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub update check returned HTTP ${response.status}`);
  const release = await response.json();
  const tag = release.tag_name;
  if (release.draft || release.prerelease || compareVersions(tag, currentVersion) <= 0) return null;
  const version = tag.replace(/^v/, '');
  const installers = [`TeXLoom-Setup-${version}-x64.exe`, `FastLaTeXer-Setup-${version}-x64.exe`];
  if (!release.assets?.some((asset) => installers.includes(asset.name) && asset.state === 'uploaded')) return null;
  return { version, url: `https://github.com/${repository}/releases/tag/${tag}` };
}

module.exports = { findUpdate };
