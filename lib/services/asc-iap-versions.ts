// Versioned IAP / subscription / subscription group localizations (App Store
// Connect API 4.4.1).
//
// Apple now keeps this metadata in versions. Once a version is APPROVED its
// localizations are locked (PATCH returns 409 "Cannot edit ... ACTIVE"). To
// change text you create a draft version, which copies the current
// localizations under new ids, then edit those through the /v2 endpoints. Only
// one draft ("inflight") version can exist at a time. The draft goes to App
// Review with the next submission. Verified live on 2026-10-07; see
// docs/plans/asc-api/api-upgrade-2026-10.md.

const ASC_API = 'https://api.appstoreconnect.apple.com'

export type AscRequest = (method: string, url: string, body?: object) => Promise<Response>

export type VersionedKind = 'inAppPurchase' | 'subscription' | 'subscriptionGroup'

const KINDS: Record<VersionedKind, {
  versionsUrl: (parentId: string) => string
  versionType: string
  parentRelationship: string
  parentType: string
  localizationType: string
  localizationsUrl: string
  versionLocalizationsUrl: (versionId: string) => string
}> = {
  inAppPurchase: {
    versionsUrl: id => `${ASC_API}/v2/inAppPurchases/${id}/versions?limit=50`,
    versionType: 'inAppPurchaseVersions',
    parentRelationship: 'inAppPurchase',
    parentType: 'inAppPurchases',
    localizationType: 'inAppPurchaseLocalizations',
    localizationsUrl: `${ASC_API}/v2/inAppPurchaseLocalizations`,
    versionLocalizationsUrl: id => `${ASC_API}/v1/inAppPurchaseVersions/${id}/localizations?limit=200`,
  },
  subscription: {
    versionsUrl: id => `${ASC_API}/v1/subscriptions/${id}/versions?limit=50`,
    versionType: 'subscriptionVersions',
    parentRelationship: 'subscription',
    parentType: 'subscriptions',
    localizationType: 'subscriptionLocalizations',
    localizationsUrl: `${ASC_API}/v2/subscriptionLocalizations`,
    versionLocalizationsUrl: id => `${ASC_API}/v1/subscriptionVersions/${id}/localizations?limit=200`,
  },
  subscriptionGroup: {
    versionsUrl: id => `${ASC_API}/v1/subscriptionGroups/${id}/versions?limit=50`,
    versionType: 'subscriptionGroupVersions',
    parentRelationship: 'subscriptionGroup',
    parentType: 'subscriptionGroups',
    localizationType: 'subscriptionGroupLocalizations',
    localizationsUrl: `${ASC_API}/v2/subscriptionGroupLocalizations`,
    versionLocalizationsUrl: id => `${ASC_API}/v1/subscriptionGroupVersions/${id}/localizations?limit=200`,
  },
}

// Versions in these states can't take edits and a new draft can't be opened
// until review finishes.
const IN_REVIEW_STATES = new Set(['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW'])
const EDITABLE_STATES = new Set(['PREPARE_FOR_SUBMISSION', 'REJECTED', 'DEVELOPER_REJECTED'])
const FINISHED_STATES = new Set(['APPROVED', 'ACCEPTED', 'REPLACED_WITH_NEW_VERSION'])

export class VersionedMetadataError extends Error {
  constructor(message: string, readonly code: 'IN_REVIEW' | 'REQUEST_FAILED') {
    super(message)
    this.name = 'VersionedMetadataError'
  }
}

export interface MetadataVersion {
  id: string
  version: number
  state: string
}

export interface VersionedLocalization {
  id: string
  locale: string
  attributes: Record<string, string | null>
}

export interface UpsertResult {
  localization: VersionedLocalization
  version: MetadataVersion
  /** A draft version was opened because the latest one was approved. */
  createdDraft: boolean
  /** The approved text already matched, so nothing was written. */
  unchanged: boolean
}

async function readJson(response: Response, action: string): Promise<any> {
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new VersionedMetadataError(`${action} failed (${response.status}): ${text.slice(0, 500)}`, 'REQUEST_FAILED')
  }
  return response.json()
}

/** Follow every page: Apple does not guarantee that the newest version is on page one. */
async function listResources(request: AscRequest, url: string, action: string): Promise<any[]> {
  const items: any[] = []
  const seen = new Set<string>()
  while (url) {
    if (new URL(url).origin !== ASC_API || seen.has(url)) {
      throw new VersionedMetadataError(`Invalid pagination link for ${action}`, 'REQUEST_FAILED')
    }
    seen.add(url)
    const page = await readJson(await request('GET', url), action)
    items.push(...(page.data || []))
    url = page.links?.next ? new URL(page.links.next, url).href : ''
  }
  return items
}

export async function listVersions(request: AscRequest, kind: VersionedKind, parentId: string): Promise<MetadataVersion[]> {
  const items = await listResources(request, KINDS[kind].versionsUrl(parentId), `List ${kind} versions`)
  return items.map(v => ({ id: v.id, version: v.attributes?.version ?? 0, state: v.attributes?.state ?? 'UNKNOWN' }))
    .sort((a, b) => b.version - a.version)
}

function requireEditable(version: MetadataVersion, kind: VersionedKind): void {
  if (EDITABLE_STATES.has(version.state)) return
  throw new VersionedMetadataError(
    `${kind} version ${version.version} is ${version.state}; edits require an editable draft`,
    IN_REVIEW_STATES.has(version.state) ? 'IN_REVIEW' : 'REQUEST_FAILED',
  )
}

/** Opens the first version or a new draft; never falls back to deprecated writes. */
export async function ensureEditableVersion(
  request: AscRequest, kind: VersionedKind, parentId: string,
  current?: MetadataVersion,
): Promise<MetadataVersion> {
  const version = current ?? (await listVersions(request, kind, parentId))[0]
  if (version && !FINISHED_STATES.has(version.state)) {
    requireEditable(version, kind)
    return version
  }
  const spec = KINDS[kind]
  const response = await request('POST', `${ASC_API}/v1/${spec.versionType}`, {
    data: {
      type: spec.versionType,
      relationships: { [spec.parentRelationship]: { data: { type: spec.parentType, id: parentId } } },
    },
  })
  // A concurrent push may have opened the one allowed draft. Read it back
  // instead of replaying the write or editing the approved metadata.
  if (response.status === 409) {
    const latest = (await listVersions(request, kind, parentId))[0]
    if (latest && latest.id !== version?.id) {
      requireEditable(latest, kind)
      return latest
    }
  }
  const created = await readJson(response, `Create ${kind} draft version`)
  const draft = {
    id: created.data.id,
    version: created.data.attributes?.version ?? (version?.version ?? 0) + 1,
    state: created.data.attributes?.state ?? 'PREPARE_FOR_SUBMISSION',
  }
  requireEditable(draft, kind)
  return draft
}

export async function listLatestLocalizations(request: AscRequest, kind: VersionedKind, parentId: string) {
  const version = (await listVersions(request, kind, parentId))[0]
  if (!version) return []
  return (await listVersionLocalizations(request, kind, version.id)).map(l => ({ ...l, state: version.state }))
}

export async function listVersionLocalizations(
  request: AscRequest,
  kind: VersionedKind,
  versionId: string,
): Promise<VersionedLocalization[]> {
  const items = await listResources(request, KINDS[kind].versionLocalizationsUrl(versionId), `List ${kind} version localizations`)
  return items.map((l: { id: string; attributes?: Record<string, string | null> }) => {
    const { locale, ...attributes } = l.attributes ?? {}
    return { id: l.id, locale: locale ?? '', attributes }
  })
}

function matches(current: Record<string, string | null>, wanted: Record<string, string | null>): boolean {
  return Object.entries(wanted).every(([key, value]) => (current[key] ?? null) === (value ?? null))
}

/**
 * Sets one locale's text on the item's editable version, opening a draft when
 * the latest version is approved and the text actually changes.
 */
export async function upsertVersionedLocalization(
  request: AscRequest,
  kind: VersionedKind,
  parentId: string,
  locale: string,
  attributes: Record<string, string | null>,
): Promise<UpsertResult> {
  const spec = KINDS[kind]
  const latest = (await listVersions(request, kind, parentId))[0]
  let version = latest
  let localizations = version ? await listVersionLocalizations(request, kind, version.id) : []
  let existing = localizations.find(l => l.locale === locale)
  // Matching text is safe even while review is in progress; don't open a draft.
  if (existing && matches(existing.attributes, attributes)) {
    return { localization: existing, version, createdDraft: false, unchanged: true }
  }
  version = await ensureEditableVersion(request, kind, parentId, version)
  const createdDraft = version.id !== latest?.id
  if (createdDraft) {
    localizations = await listVersionLocalizations(request, kind, version.id)
    existing = localizations.find(l => l.locale === locale)
  }

  if (existing) {
    if (matches(existing.attributes, attributes)) {
      return { localization: existing, version, createdDraft, unchanged: !createdDraft }
    }
    const updated = await readJson(await request('PATCH', `${spec.localizationsUrl}/${existing.id}`, {
      data: { type: spec.localizationType, id: existing.id, attributes },
    }), `Update ${kind} localization`)
    const { locale: updatedLocale, ...updatedAttributes } = updated.data.attributes ?? {}
    return {
      localization: { id: updated.data.id, locale: updatedLocale ?? locale, attributes: updatedAttributes },
      version,
      createdDraft,
      unchanged: false,
    }
  }

  const created = await readJson(await request('POST', spec.localizationsUrl, {
    data: {
      type: spec.localizationType,
      attributes: { locale, ...attributes },
      relationships: { version: { data: { type: spec.versionType, id: version.id } } },
    },
  }), `Create ${kind} localization`)
  const { locale: createdLocale, ...createdAttributes } = created.data.attributes ?? {}
  return {
    localization: { id: created.data.id, locale: createdLocale ?? locale, attributes: createdAttributes },
    version,
    createdDraft,
    unchanged: false,
  }
}

export type ImageKind = Exclude<VersionedKind, 'subscriptionGroup'>

function imageType(kind: ImageKind): string {
  return kind === 'inAppPurchase' ? 'inAppPurchaseImages' : 'subscriptionImages'
}

export async function listVersionImages(request: AscRequest, kind: ImageKind, versionId: string) {
  return listResources(request, `${ASC_API}/v1/${KINDS[kind].versionType}/${versionId}/images?limit=200`, `List ${kind} version images`)
}

export async function listLatestImages(request: AscRequest, kind: ImageKind, parentId: string) {
  const version = (await listVersions(request, kind, parentId))[0]
  return version ? listVersionImages(request, kind, version.id) : []
}

export async function deleteVersionImage(request: AscRequest, kind: ImageKind, imageId: string): Promise<void> {
  const response = await request('DELETE', `${ASC_API}/v2/${imageType(kind)}/${imageId}`)
  if (!response.ok && response.status !== 404) await readJson(response, `Delete ${kind} image`)
}

/** Replace only the draft's image. Never delete an approved version's image. */
export async function uploadVersionImage(
  request: AscRequest, kind: ImageKind, parentId: string,
  image: { fileName: string; data: Buffer },
): Promise<string> {
  const version = await ensureEditableVersion(request, kind, parentId)
  const existing = await listVersionImages(request, kind, version.id)
  // Preserve the existing single-image replacement contract: extra images
  // on the draft are not part of this request.
  if (existing[0]) await deleteVersionImage(request, kind, existing[0].id)
  const type = imageType(kind)
  const created = await readJson(await request('POST', `${ASC_API}/v2/${type}`, {
    data: {
      type,
      attributes: { fileName: image.fileName, fileSize: image.data.length },
      relationships: { version: { data: { type: KINDS[kind].versionType, id: version.id } } },
    },
  }), `Reserve ${kind} image`)
  const operations = created.data.attributes?.uploadOperations
  if (!operations?.length) throw new VersionedMetadataError('No image upload operations returned', 'REQUEST_FAILED')
  // Operations are chunks, not alternative upload destinations: upload all of them.
  for (const op of operations) {
    const offset = op.offset ?? 0
    const length = op.length ?? image.data.length
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0 || offset + length > image.data.length) {
      throw new VersionedMetadataError('Invalid image upload range', 'REQUEST_FAILED')
    }
    const response = await fetch(op.url, {
      method: op.method,
      headers: Object.fromEntries((op.requestHeaders || []).map((h: { name: string; value: string }) => [h.name, h.value])),
      body: new Uint8Array(image.data.subarray(offset, offset + length)),
    })
    if (!response.ok) throw new VersionedMetadataError(`Image upload failed (${response.status})`, 'REQUEST_FAILED')
  }
  // v2 accepts only uploaded; sourceFileChecksum belonged to the old resource.
  await readJson(await request('PATCH', `${ASC_API}/v2/${type}/${created.data.id}`, {
    data: { type, id: created.data.id, attributes: { uploaded: true } },
  }), `Commit ${kind} image`)
  return created.data.id
}
