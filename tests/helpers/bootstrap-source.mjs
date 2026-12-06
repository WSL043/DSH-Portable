import { readFile } from 'node:fs/promises'

export const bootstrapSourceFiles = Object.freeze([
  'PortableSettingsStore.cs',
  'DSH-Bootstrap.cs',
  'DSH-Bootstrap.Mirrors.cs',
  'DSH-Bootstrap.Offline.cs',
  'DSH-Bootstrap.WebView.cs',
])

export async function readBootstrapSource() {
  const sources = await Promise.all(bootstrapSourceFiles.map(filename =>
    readFile(new URL(`../../launcher/windows/${filename}`, import.meta.url), 'utf8'),
  ))
  return sources.join('')
}
