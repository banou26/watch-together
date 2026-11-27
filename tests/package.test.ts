// What a consumer of the published package depends on and no unit of the library shows: declarations that
// resolve under node's own module resolution, entries that stay light, and a manifest that publishes cleanly.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, test } from 'vite-plus/test'

const root = join(import.meta.dirname, '..')
const sources = readdirSync(join(root, 'src')).filter(file => file.endsWith('.ts'))
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const specifiers = (file: string) => Array.from(read(join('src', file)).matchAll(/^(import|export)\s(type\s)?[^'"]*?from\s+['"]([^'"]+)['"]/gms), match => ({ typeOnly: Boolean(match[2]), specifier: match[3]! }))

describe('the sources', () => {
  // tsc copies a specifier into the .d.ts as written, and nodenext resolves no relative import without its extension:
  // every type of the package read as missing for such a consumer until these carried one
  test('every relative import names its .js file', () => {
    expect(sources.length).toBeGreaterThan(8)
    for (const file of sources) {
      for (const { specifier } of specifiers(file)) {
        if (specifier.startsWith('.')) expect(specifier, `${file} imports ${specifier}`).toMatch(/^\.\/[a-z-]+\.js$/)
      }
    }
  })

  test('@fkn/lib is never imported, and osra is only by the rpc module', () => {
    const external = sources.flatMap(file => specifiers(file).filter(({ specifier }) => !specifier.startsWith('.')).map(found => ({ file, ...found })))
    expect(external).toEqual([
      { file: 'rpc.ts', typeOnly: true, specifier: 'osra' },
      { file: 'rpc.ts', typeOnly: false, specifier: 'osra' },
    ])
    // and not through a dynamic import either, which the scan above does not see
    const code = (file: string) => read(join('src', file)).split('\n').filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n')
    for (const file of sources) expect(code(file), file).not.toMatch(/import\s*\(/)
  })

  // an entry that reads an invite or runs the chat must not pull the party, and osra with it, into its chunk
  test('the sub entries reach neither the party nor osra', () => {
    const reach = (file: string, seen = new Set<string>()): Set<string> => {
      if (seen.has(file)) return seen
      seen.add(file)
      for (const { typeOnly, specifier } of specifiers(file)) {
        if (!typeOnly && specifier.startsWith('.')) reach(specifier.slice(2).replace(/\.js$/, '.ts'), seen)
      }
      return seen
    }
    expect(Array.from(reach('invite.ts'))).toEqual(['invite.ts'])
    expect(Array.from(reach('clock.ts'))).toEqual(['clock.ts'])
    expect(Array.from(reach('playback.ts'))).toEqual(['playback.ts'])
    expect(Array.from(reach('chat.ts'))).toEqual(['chat.ts', 'feature.ts'])
    expect(Array.from(reach('index.ts'))).toContain('rpc.ts')
  })
})

describe('the manifest', () => {
  const manifest = JSON.parse(read('package.json')) as Record<string, any>

  test('names five entries, each with its types', () => {
    expect(manifest.exports).toEqual(Object.fromEntries(['index', 'invite', 'clock', 'playback', 'chat'].map(entry => [
      entry === 'index' ? '.' : `./${entry}`,
      { types: `./build/${entry}.d.ts`, import: `./build/${entry}.js` },
    ])))
    expect(manifest.files).toEqual(['build', 'README.md', 'LICENSE'])
  })

  test('osra is a dependency, @fkn/lib an optional peer, and no toolchain pin is published', () => {
    expect(Object.keys(manifest.dependencies)).toEqual(['osra'])
    expect(manifest.peerDependencies).toEqual({ '@fkn/lib': '>=0.9.82' })
    expect(manifest.peerDependenciesMeta).toEqual({ '@fkn/lib': { optional: true } })
    expect(manifest).not.toHaveProperty('devEngines')
    expect(read('vite.config.ts')).toContain("const EXTERNAL = ['@fkn/lib', 'osra']")
  })
})
