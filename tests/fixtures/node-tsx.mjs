// Lets plain Node run a .tsx test: node --import ./tests/fixtures/node-tsx.mjs --experimental-transform-types --test <file>
// Vitest compiles TSX itself and never loads this.
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'

registerHooks({ load(url, context, next) {
  if (!url.startsWith('file:') || !url.endsWith('.tsx')) return next(url, context)
  const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', sourcemap: 'inline' })
  return { format: 'module', shortCircuit: true, source: code }
} })
