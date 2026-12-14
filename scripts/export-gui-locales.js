'use strict'

// Export the existing renderer locale tables for the native GUI host.
//
// The Electron pages load shared/locales/*.js as classic scripts that register
// plain objects under globalThis.__LOCALES. The Rust GUI embeds the same table
// as JSON so a ported page can keep using its original key instead of growing a
// second copy of the copy deck. Regenerate with: npm run gui:locales

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const localeDirectory = path.join(root, 'shared', 'locales')
const output = path.join(root, 'native', 'gui', 'assets', 'locales.json')
const languages = ['zh-CN', 'zh-TW', 'en-US']

const context = { globalThis: {}, console }
context.globalThis.__LOCALES = {}
vm.createContext(context)

for (const file of fs.readdirSync(localeDirectory).filter((name) => name.endsWith('.js')).sort()) {
  const source = fs.readFileSync(path.join(localeDirectory, file), 'utf8')
  vm.runInContext(source, context, { filename: file })
}

const tables = context.globalThis.__LOCALES
const exported = {}
for (const language of languages) {
  const table = tables[language]
  if (!table || typeof table !== 'object') throw new Error(`locale ${language} is missing`)
  exported[language] = {}
  for (const key of Object.keys(table).sort()) {
    const value = table[key]
    if (typeof value === 'string') exported[language][key] = value
  }
}

fs.mkdirSync(path.dirname(output), { recursive: true })
fs.writeFileSync(output, JSON.stringify(exported, null, 0) + '\n')
const count = Object.keys(exported['zh-CN']).length
console.log(`exported ${count} keys x ${languages.length} locales -> ${path.relative(root, output)}`)
