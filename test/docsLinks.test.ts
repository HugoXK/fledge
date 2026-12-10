import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// #1826: two relative links under docs/ pointed at files that are not in the
// tree, and nothing failed when they 404'd. The whole tree is scanned, not a
// fixed pair, so the next dead relative link fails the suite where it is
// written instead of being found by a reader.

const docsDir = fileURLToPath(new URL('../docs', import.meta.url))

function markdownFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...markdownFiles(path))
    else if (entry.name.endsWith('.md')) files.push(path)
  }
  return files
}

// A link inside a fenced block is an example, not a link; the fence markers
// stay out of the scan so no markdown file has to be dropped from it.
function linesOutsideFences(text: string): string[] {
  const lines: string[] = []
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const ch = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.charAt(0)
    if (ch) {
      if (fence === null) fence = ch
      else if (ch === fence) fence = null
      continue
    }
    if (fence === null) lines.push(line)
  }
  return lines
}

function linkTargets(line: string): string[] {
  const targets: string[] = []
  for (const match of line.matchAll(/\[[^\]]*\]\(\s*(<[^>]*>|[^()\s]+)/g)) {
    const raw = match[1]
    if (raw) targets.push(raw.replace(/^<|>$/g, ''))
  }
  return targets
}

function brokenLinks(): string[] {
  const broken: string[] = []
  for (const file of markdownFiles(docsDir)) {
    const shown = file.slice(docsDir.length + 1)
    for (const line of linesOutsideFences(readFileSync(file, 'utf8'))) {
      for (const target of linkTargets(line)) {
        // e.g. https://..., mailto:..., or a link within the page itself.
        if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue
        const path = target.split('#')[0] ?? ''
        if (path === '') continue
        if (!existsSync(resolve(dirname(file), path))) broken.push(`docs/${shown}: ${target}`)
      }
    }
  }
  return broken
}

test('#1826: every relative link under docs/ points at a file in the tree', () => {
  assert.deepEqual(brokenLinks(), [])
})
