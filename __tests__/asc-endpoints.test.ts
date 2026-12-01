import { readFileSync, readdirSync } from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'

// Paths App Store Connect no longer serves (checked live 2026-10-07): they
// return 404/403, and several callers treat 404 as "nothing there".
const DEAD_PATHS = [
  /\/v1\/inAppPurchasesV2\/\$\{/, // item routes moved to /v2/inAppPurchases/{id}
  /['`"]https:\/\/api\.appstoreconnect\.apple\.com\/v1\/inAppPurchasesV2['`"]/, // create moved to POST /v2/inAppPurchases
  /\/v1\/inAppPurchasePricePoints\?/, // global list is 403; use /v2/inAppPurchases/{id}/pricePoints
]

// Include every runtime caller, including routes, MCP tools and the worker.
function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`
    return entry.isDirectory() ? sourceFiles(file) : /\.tsx?$/.test(file) ? [file] : []
  })
}
const FILES = ['app', 'lib', 'functions/src'].flatMap(sourceFiles)

// Apple migration guide, checked 2026-11-13. Review screenshots and product,
// pricing and offer APIs are deliberately excluded: those v1 APIs are current.
const DEPRECATED_METADATA_PATHS = [
  /\/v1\/(?:inAppPurchase|subscription|subscriptionGroup)(?:Localizations|Images|Submissions)(?:[/'"`?]|$)/,
  /\/v2\/inAppPurchases\/[^`'"\s]+\/(?:inAppPurchaseLocalizations|images)(?:[?'"`/]|$)/,
  /\/v1\/subscriptions\/[^`'"\s]+\/(?:subscriptionLocalizations|images)(?:[?'"`/]|$)/,
  /\/v1\/subscriptionGroups\/[^`'"\s]+\/subscriptionGroupLocalizations(?:[?'"`/]|$)/,
  /include=inAppPurchaseLocalizations/,
]

describe('App Store Connect endpoints', () => {
  for (const file of FILES) {
    it(`${file} calls no dead endpoints`, () => {
      const source = readFileSync(path.join(__dirname, '..', file), 'utf8')
      for (const dead of [...DEAD_PATHS, ...DEPRECATED_METADATA_PATHS]) expect(source, String(dead)).not.toMatch(dead)
    })
  }
})
