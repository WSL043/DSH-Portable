// Deliberately accept only the reviewed Electron update-feed subset. Unsupported
// YAML structures stop qualification; they never silently select another asset.
const NON_WHITESPACE_SCALAR = /^\S+$/
const FEED_FIELDS = [
  { key: 'version', prefix: 'version:', indent: 2, pad: '  ' },
  { key: 'url', prefix: '  - url:', indent: 6, pad: '      ' },
  { key: 'sha512', prefix: '    sha512:', indent: 6, pad: '      ' },
  { key: 'size', prefix: '    size:', indent: 6, pad: '      ' },
]

export function parseDesktopFeed(text) {
  if (typeof text !== 'string' || text.length > 32768) throw new Error('Unexpected feed size');
  const lines = text.split(/\r?\n/);
  const values = { version: null, url: null, sha512: null, size: null };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (let f = 0; f < FEED_FIELDS.length; f += 1) {
      const field = FEED_FIELDS[f];
      if (!line.startsWith(field.prefix)) continue;
      if (values[field.key] !== null) throw new Error('Official feed layout changed');
      const value = line.slice(field.prefix.length).trim();
      if (value !== '>-') {
        if (!NON_WHITESPACE_SCALAR.test(value)) throw new Error('Unsupported feed scalar');
        values[field.key] = value;
      } else {
        const next = lines[i + 1];
        if (!next?.startsWith(field.pad) || !NON_WHITESPACE_SCALAR.test(next.slice(field.indent))) {
          throw new Error('Unsupported folded feed scalar');
        }
        if (lines[i + 2]?.startsWith(field.pad)) throw new Error('Unexpected multiline feed scalar');
        values[field.key] = next.slice(field.indent);
      }
      break;
    }
  }
  if (values.version === null || values.url === null || values.sha512 === null || values.size === null) {
    throw new Error('Official feed layout changed');
  }
  return { version: values.version, url: values.url, sha512: values.sha512, size: Number(values.size) };
}

export async function fetchOfficialDesktopCandidate(channel = 'nightly', fetchImpl = fetch) {
  if (channel !== 'nightly' && channel !== 'stable') throw new Error('Unsupported official Desktop channel');
  const feedUrl = `https://download.deepseek.com/dsh-desk/feeds/win-x64/${channel}.yml`;
  const response = await fetchImpl(feedUrl, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (channel === 'stable' && response.status === 404) return null;
  if (!response.ok) throw new Error(`Official Desktop ${channel} feed: ${response.status}`);
  const { version, url, sha512, size } = parseDesktopFeed(await response.text());
  const uri = new URL(url);
  // Upstream promotes release candidates (e.g. 0.3.0-rc.2) onto stable.yml under /bin/win-x64/stable/
  // while keeping alpha/beta/nightly builds off stable.
  const versionPattern = channel === 'stable' ? /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/ : /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?$/;
  const digest = Buffer.from(sha512, 'base64');
  if (!versionPattern.test(version) || uri.origin !== 'https://download.deepseek.com'
    || !uri.pathname.startsWith('/dsh-desk/bin/win-x64/') || uri.username || uri.password
    || uri.search || uri.hash || /[?#]/.test(url) || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(url)
    || digest.length !== 64 || digest.toString('base64') !== sha512
    || !Number.isSafeInteger(size) || size < 1000000 || size > 2147483648) {
    throw new Error(`Invalid official Desktop ${channel} candidate identity`);
  }
  return { schemaVersion: 1, version, url, size, sha512, publisher: 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.', qualification: 'pending', launcherProtocol: 2 };
}
