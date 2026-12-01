import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppStoreHelper } from '@/lib/services/appstore'
import { ensureEditableVersion, listVersions, type VersionedKind } from '@/lib/services/asc-iap-versions'

const ASC = 'https://api.appstoreconnect.apple.com'
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const kinds = [
  { kind: 'inAppPurchase', parent: '/v2/inAppPurchases', type: 'inAppPurchaseVersions', loc: 'inAppPurchaseLocalizations', images: 'inAppPurchaseImages' },
  { kind: 'subscription', parent: '/v1/subscriptions', type: 'subscriptionVersions', loc: 'subscriptionLocalizations', images: 'subscriptionImages' },
  { kind: 'subscriptionGroup', parent: '/v1/subscriptionGroups', type: 'subscriptionGroupVersions', loc: 'subscriptionGroupLocalizations', images: null },
] as const

// Drive the actual shared client used by dashboard push/pull, sync and MCP.
// Approved metadata is immutable; creating a draft copies it under new IDs.
function fixture(spec: typeof kinds[number], state = 'APPROVED') {
  const helper = new AppStoreHelper({ keyId: 'test', issuerId: 'test', privateKey: 'test', appId: 'app' })
  const calls: { method: string; path: string; body: any }[] = []
  let draft = state !== 'APPROVED'
  let draftName = 'Original'
  let deleteStatus = 204
  const version = () => ({ id: draft ? 'draft' : 'approved', attributes: { version: draft ? 2 : 1, state: draft ? state === 'APPROVED' ? 'PREPARE_FOR_SUBMISSION' : state : 'APPROVED' } })
  const request = vi.spyOn(helper as any, 'makeApiRequest').mockImplementation(async (...args: unknown[]) => {
    const [method, url, body] = args as [string, string, any]
    const path = new URL(url).pathname
    calls.push({ method, path, body })
    if (method === 'GET' && path === `${spec.parent}/product/versions`) return json({ data: [version()] })
    if (method === 'POST' && path === `/v1/${spec.type}`) {
      expect(body.data.relationships[spec.kind].data.id).toBe('product')
      draft = true
      return json({ data: version() }, 201)
    }
    if (method === 'GET' && path.endsWith('/localizations')) return json({ data: [{ id: draft ? 'loc-draft' : 'loc-approved', attributes: { locale: 'en-US', name: draft ? draftName : 'Original', description: 'Description', customAppName: null } }] })
    if (method === 'PATCH' && path === `/v2/${spec.loc}/loc-draft`) {
      draftName = body.data.attributes.name
      return json({ data: { id: 'loc-draft', attributes: { locale: 'en-US', ...body.data.attributes } } })
    }
    if (method === 'GET' && path.endsWith('/images')) return json({ data: [{ id: draft ? 'image-draft' : 'image-approved', attributes: { fileName: 'old.png', fileSize: 4 } }, { id: 'unrelated-image', attributes: { fileName: 'keep.png', fileSize: 4 } }] })
    if (method === 'DELETE' && path === `/v2/${spec.images}/image-draft`) return new Response(null, { status: deleteStatus })
    if (method === 'POST' && path === `/v2/${spec.images}`) {
      expect(body.data.relationships).toEqual({ version: { data: { type: spec.type, id: 'draft' } } })
      return json({ data: { id: 'new-image', attributes: { uploadOperations: [
        { method: 'PUT', url: 'https://upload.example/part1', offset: 0, length: 2, requestHeaders: [{ name: 'x-part', value: '1' }] },
        { method: 'PUT', url: 'https://upload.example/part2', offset: 2, length: 2, requestHeaders: [] },
      ] } } }, 201)
    }
    if (method === 'PATCH' && path === `/v2/${spec.images}/new-image`) {
      expect(body.data.attributes).toEqual({ uploaded: true })
      return json({ data: { id: 'new-image' } })
    }
    throw new Error(`Unexpected API call: ${method} ${path}`)
  })
  return { helper, calls, request, setDeleteStatus: (status: number) => { deleteStatus = status } }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

for (const spec of kinds) {
  describe(`${spec.kind} versioned client`, () => {
    it('reads version localizations without the deprecated parent relationship', async () => {
      const f = fixture(spec)
      const result = spec.kind === 'inAppPurchase' ? await f.helper.listIAPLocalizations('product')
        : spec.kind === 'subscription' ? await f.helper.listSubscriptionLocalizations('product')
          : await f.helper.listSubscriptionGroupLocalizations('product')
      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({ id: 'loc-approved', state: 'APPROVED' })
      expect(f.calls.map(c => c.path)).toEqual([`${spec.parent}/product/versions`, `/v1/${spec.type}/approved/localizations`])
    })

    it('changes the draft copy and returns the version state', async () => {
      const f = fixture(spec)
      const result = spec.kind === 'inAppPurchase' ? await f.helper.upsertIAPLocalization('product', 'en-US', { displayName: 'New', description: 'Description' })
        : spec.kind === 'subscription' ? await f.helper.upsertSubscriptionLocalization('product', 'en-US', { displayName: 'New', description: 'Description' })
          : await f.helper.setSubscriptionGroupLocalization('product', 'en-US', { name: 'New' })
      expect(result).toMatchObject({ id: 'loc-draft', state: 'PREPARE_FOR_SUBMISSION' })
      expect(f.calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`)).toEqual([`POST /v1/${spec.type}`, `PATCH /v2/${spec.loc}/loc-draft`])
    })

    it('propagates failures without a legacy retry', async () => {
      const f = fixture(spec)
      f.request.mockResolvedValue(json({ errors: [{ detail: 'unavailable' }] }, 503))
      const op = spec.kind === 'inAppPurchase' ? f.helper.upsertIAPLocalization('product', 'en-US', { displayName: 'New', description: '' })
        : spec.kind === 'subscription' ? f.helper.upsertSubscriptionLocalization('product', 'en-US', { displayName: 'New', description: '' })
          : f.helper.setSubscriptionGroupLocalization('product', 'en-US', { name: 'New' })
      await expect(op).rejects.toThrow('503')
      expect(f.request).toHaveBeenCalledTimes(1)
    })

    if (spec.images) {
      it('reads images from the version', async () => {
        const f = fixture(spec)
        const images = spec.kind === 'inAppPurchase' ? await f.helper.listIAPImages('product') : await f.helper.listSubscriptionImages('product')
        expect(images[0].id).toBe('image-approved')
        expect(f.calls.at(-1)?.path).toBe(`/v1/${spec.type}/approved/images`)
      })

      it('replaces only the first draft image, preserves other images, and uploads every chunk before committing', async () => {
        const f = fixture(spec)
        const upload = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
        vi.stubGlobal('fetch', upload)
        const image = { fileName: 'new.png', data: Buffer.from([1, 2, 3, 4]) }
        const result = spec.kind === 'inAppPurchase' ? await f.helper.uploadIAPImage('product', image) : await f.helper.uploadSubscriptionImage('product', image)
        expect(result).toEqual({ success: true, imageId: 'new-image' })
        expect(f.calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual([`/v2/${spec.images}/image-draft`])
        expect(upload).toHaveBeenCalledTimes(2)
        expect([...upload.mock.calls[0][1].body]).toEqual([1, 2])
        expect([...upload.mock.calls[1][1].body]).toEqual([3, 4])
        expect(upload.mock.calls[0][1].headers).toEqual({ 'x-part': '1' })
        expect(f.calls.at(-1)?.method).toBe('PATCH')
      })

      it('does not reserve another image if removing the old draft image fails', async () => {
        const f = fixture(spec)
        f.setDeleteStatus(409)
        const result = spec.kind === 'inAppPurchase' ? await f.helper.uploadIAPImage('product', { fileName: 'new.png', data: Buffer.alloc(4) }) : await f.helper.uploadSubscriptionImage('product', { fileName: 'new.png', data: Buffer.alloc(4) })
        expect(result.success).toBe(false)
        expect(f.calls.some(c => c.method === 'POST' && c.path === `/v2/${spec.images}`)).toBe(false)
      })

      it('never commits a partially uploaded image', async () => {
        const f = fixture(spec)
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 })).mockResolvedValueOnce(new Response(null, { status: 500 })))
        const result = spec.kind === 'inAppPurchase' ? await f.helper.uploadIAPImage('product', { fileName: 'new.png', data: Buffer.alloc(4) }) : await f.helper.uploadSubscriptionImage('product', { fileName: 'new.png', data: Buffer.alloc(4) })
        expect(result.success).toBe(false)
        expect(f.calls.some(c => c.method === 'PATCH')).toBe(false)
      })
    }
  })
}

describe('version selection', () => {
  it('follows pagination before selecting the newest version', async () => {
    const request = vi.fn().mockResolvedValueOnce(json({ data: [{ id: 'old', attributes: { version: 1, state: 'APPROVED' } }], links: { next: `${ASC}/v1/subscriptions/product/versions?cursor=next` } }))
      .mockResolvedValueOnce(json({ data: [{ id: 'draft', attributes: { version: 2, state: 'PREPARE_FOR_SUBMISSION' } }] }))
    expect((await listVersions(request, 'subscription', 'product'))[0].id).toBe('draft')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each(['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNKNOWN'])('does not mutate %s', async state => {
    const request = vi.fn()
    await expect(ensureEditableVersion(request, 'subscription', 'product', { id: 'v1', version: 1, state })).rejects.toThrow(state)
    expect(request).not.toHaveBeenCalled()
  })

  it('reuses a draft created by a concurrent request after a 409', async () => {
    const request = vi.fn().mockResolvedValueOnce(json({}, 409)).mockResolvedValueOnce(json({ data: [{ id: 'draft', attributes: { version: 2, state: 'PREPARE_FOR_SUBMISSION' } }] }))
    const version = await ensureEditableVersion(request, 'subscription', 'product', { id: 'approved', version: 1, state: 'APPROVED' })
    expect(version.id).toBe('draft')
    expect(request.mock.calls.filter(c => c[0] === 'POST')).toHaveLength(1)
  })

  it.each(kinds.map(s => s.kind))('does not turn a %s 404 into an empty product', async kind => {
    await expect(listVersions(async () => json({}, 404), kind as VersionedKind, 'missing')).rejects.toThrow('404')
  })
})
