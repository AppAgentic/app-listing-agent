/** Read-only live verification. ASC_TOKEN is injected by the caller, never logged.
 * Usage: npx tsx scripts/asc-iap-v2-readback.ts subscription:<id> inAppPurchase:<id> subscriptionGroup:<id>
 */
import { listVersions, listLatestLocalizations, listLatestImages, type VersionedKind } from '../lib/services/asc-iap-versions'

async function main() {
  const token = process.env.ASC_TOKEN
  if (!token || !process.argv[2]) throw new Error('Provide ASC_TOKEN and kind:id targets')
  let reads = 0
  const request = async (method: string, url: string) => {
    if (method !== 'GET' || new URL(url).origin !== 'https://api.appstoreconnect.apple.com') throw new Error('Read-only ASC request required')
    if (reads++) await new Promise(resolve => setTimeout(resolve, 350))
    return fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  }
  for (const target of process.argv.slice(2)) {
    const [kind, id] = target.split(':') as [VersionedKind, string]
    if (!['inAppPurchase', 'subscription', 'subscriptionGroup'].includes(kind) || !id) throw new Error('Invalid target')
    const versions = await listVersions(request, kind, id)
    const localizations = await listLatestLocalizations(request, kind, id)
    const images = kind === 'subscriptionGroup' ? [] : await listLatestImages(request, kind, id)
    console.log(JSON.stringify({ kind, id, versions: versions.map(v => ({ number: v.version, state: v.state })), localizations: localizations.length, images: images.length }))
  }
  console.log(JSON.stringify({ reads, writes: 0 }))
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Readback failed'); process.exitCode = 1 })
