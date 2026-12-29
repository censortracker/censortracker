import browser from './browser-api'
import { withDataConsent } from './data-consent'
import { findHostMatch } from './host-match'
import { normalizeHostname } from './hostname'
import ProxyManager from './proxy'
import {
  acquireServiceRoute, getPacRevision, getServiceRoute, isAppliedProxyValue,
  mustUseDirect, proxyAllowed, releaseServiceRoute, setServiceRoute,
  withProxyLock,
} from './proxy-route'
import type { RegistryCache } from './registry-request'
import { isRegistryCancellation, requestRegistry } from './registry-request'
import type { RegistryResponse } from './request'
import { readBody } from './request'
import { requestFailure, watchRequest } from './request-diagnostics'
import type { StorageChanges, StorageState } from './storage'
import { errorMessage, isRecord, requestError } from './value'

export type Validator<T> = (data: unknown) => data is T
export interface ServiceOptions {
  allowProxyRetry?: boolean
  maxRedirects?: number
  requireEnabled?: boolean
  cache?: Partial<RegistryCache>
}
type AttemptResult<T> = RegistryResponse<T> & { redirectUrl?: string | null }
export interface ServiceData<T> {
  unchanged?: false
  data: T
  etag?: string
  finalUrl?: string
  viaProxy?: boolean
  cache?: RegistryCache
}
// Only a request with a cached validator can return «unchanged».
export type ServiceResponse<T> = { unchanged: true } | ServiceData<T>
const proxyRouteKeys: (keyof StorageState)[] = [
  'ignoredHosts', 'siteCountryRules', 'proxies', 'selectedProxyIds',
  'proxyChecks', 'proxyFailures', 'useLocalProxy', 'localProxyAlive',
  'localProxyURI', 'proxyServerURI', 'customProxyServerURI',
  'customProxyProtocol', 'useOwnProxy', 'antizapret',
]
const HEADERS_TIMEOUT = 5000
// A download may be slow, but not silent: it continues while data arrives.
const STALL_TIMEOUT = 15000
const REQUEST_TIMEOUT = 180000
const MAX_RESPONSE_BYTES = 100 * 1024 * 1024

const siteChoice = async (hostname: string) => {
  if (await mustUseDirect(hostname)) {
    return 'never'
  }
  const { customProxiedDomains } = await browser.storage.local.get({
    customProxiedDomains: [],
  })

  const names = new Set(customProxiedDomains.map(normalizeHostname))

  return findHostMatch(hostname, names) ? 'always' : 'auto'
}

const proxyRoute = async (hostname: string) => {
  if (!await proxyAllowed()) {
    throw new Error('Proxy use is disabled or unavailable')
  }
  if (await mustUseDirect(hostname)) {
    throw new Error('Proxy request blocked by an exclusion or a private host')
  }
  const decision = await ProxyManager.getServiceProxyRoute(hostname)

  if (decision.type !== 'proxy') {
    throw new Error('No eligible proxy: check selection, health, and country rules')
  }
  return decision.route.replace(/;.*/s, '').trim()
}

const attemptRequest = async <T>(
  url: string,
  validate: Validator<T>,
  viaProxy: boolean,
  allowRedirects: boolean,
  requireEnabled: boolean,
  method: string,
  metadata: boolean,

  controller: AbortController,
): Promise<AttemptResult<T>> => {
  const parsed = new URL(url)
  const { hostname } = parsed

  parsed.hash = ''
  let abortReason = ''
  let stage = 'route check'
  let redirectUrl: string | undefined
  let requestId: string | undefined
  let headersReceived!: () => void
  const headersReady = new Promise<void>((resolve) => {
    headersReceived = resolve
  })
  const onHeadersReceived = (
    details: browser.webRequest._OnHeadersReceivedDetails &
      { initiator?: string },
  ) => {
    const initiator = details.initiator ||
      details.originUrl || details.documentUrl || ''

    if (details.url !== parsed.href ||
      !`${initiator}/`.startsWith(browser.runtime.getURL('')) ||
      (requestId && details.requestId !== requestId)) {
      return
    }
    requestId = details.requestId
    if ([301, 302, 303, 307, 308].includes(details.statusCode)) {
      redirectUrl = details.responseHeaders?.find((header) =>
        header.name.toLowerCase() === 'location')?.value
    }
    headersReceived()
  }
  const timeout = setTimeout(() => {
    abortReason = `Timeout after ${REQUEST_TIMEOUT / 1000} seconds`
    controller.abort()
  }, REQUEST_TIMEOUT)
  let idleTimeout: ReturnType<typeof setTimeout> | undefined
  const waitFor = (what: string, limit: number) => {
    clearTimeout(idleTimeout)
    idleTimeout = setTimeout(() => {
      abortReason = `Timeout: no ${what} after ${limit / 1000} seconds`
      controller.abort()
    }, limit)
  }
  const onSettingsChanged = (changes: StorageChanges) => {
    if (changes.enableExtension?.newValue === false ||
      changes.useProxy?.newValue === false || changes.customProxiedDomains ||
      (viaProxy && proxyRouteKeys.some((key) => changes[key]))) {
      abortReason = 'Cancelled because routing settings changed'
      controller.abort()
    }
  }

  browser.storage.onChanged.addListener(onSettingsChanged)
  const stop = watchRequest(url, method)

  try {
    if (requireEnabled) {
      const { enableExtension } = await browser.storage.local.get('enableExtension')

      if (!enableExtension) {
        throw new Error('Extension is disabled')
      }
    }
    if (viaProxy) {
      if (await proxyRoute(hostname) !== getServiceRoute(hostname)?.route) {
        throw new Error('Proxy route changed before the request')
      }
    } else if (await siteChoice(hostname) === 'always') {
      throw new Error('Direct request blocked by the always-proxy rule')
    }
    if (controller.signal.aborted) {
      throw new Error(abortReason)
    }
    stage = 'fetch'
    if (allowRedirects) {
      controller.signal.addEventListener('abort', headersReceived, { once: true })
      browser.webRequest.onHeadersReceived.addListener(onHeadersReceived, {
        urls: [`${parsed.protocol}//${parsed.hostname}/*`],
        types: ['xmlhttprequest'],
      }, ['responseHeaders'])
    }
    waitFor('response', HEADERS_TIMEOUT)
    const response = await fetch(url, {
      method,
      signal: controller.signal,
      cache: 'no-store',
      redirect: allowRedirects ? 'manual' : 'error',
    })

    clearTimeout(idleTimeout)

    if (controller.signal.aborted) {
      throw new Error(abortReason)
    }
    if (allowRedirects && (response.type === 'opaqueredirect' ||
      [301, 302, 303, 307, 308].includes(response.status))) {
      await headersReady
      if (controller.signal.aborted) {
        throw new Error(abortReason)
      }
      return { redirectUrl: redirectUrl || response.headers?.get('location') }
    }
    if (!response.ok) {
      throw requestError(`HTTP ${response.status}`, {
        httpStatus: response.status,
      })
    }
    const headers = metadata || method === 'HEAD' ? {
      etag: response.headers?.get('etag') || '', finalUrl: url,
    } : {}

    if (method === 'HEAD') {
      return headers
    }
    stage = 'download'
    const waitForData = () => waitFor('data', STALL_TIMEOUT)

    waitForData()
    const text = await readBody(response, MAX_RESPONSE_BYTES, waitForData)

    clearTimeout(idleTimeout)
    stage = 'JSON parsing'
    const data: unknown = JSON.parse(text)

    stage = 'response validation'
    if (controller.signal.aborted) {
      throw new Error(abortReason)
    }
    if (!validate(data)) {
      throw new Error('Response does not match the expected service data')
    }
    return { data, ...headers }
  } catch (error) {
    clearTimeout(timeout)
    clearTimeout(idleTimeout)
    await stop(error)
    const netError = isRecord(error) && typeof error.netError === 'string'
      ? error.netError : ''
    const failure = new Error(`${stage}: ${abortReason || netError || errorMessage(error)}`, { cause: error })

    if (abortReason.startsWith('Timeout')) {
      failure.name = 'TimeoutError'
    }
    if (abortReason.startsWith('Cancelled')) {
      failure.name = 'AbortError'
    }
    throw failure
  } finally {
    await stop()
    clearTimeout(timeout)
    clearTimeout(idleTimeout)
    browser.storage.onChanged.removeListener(onSettingsChanged)
    if (allowRedirects) {
      controller.signal.removeEventListener('abort', headersReceived)
      browser.webRequest.onHeadersReceived.removeListener(onHeadersReceived)
    }
  }
}

const attempt = <T>(...args: [string,
  Validator<T>,
  boolean,
  boolean,
  boolean,
  string,
  boolean]) => {
  const controller = new AbortController()

  return withDataConsent(() => attemptRequest(...args, controller), controller)
}

// Route restoration failures are reported separately from service results.
const releaseRoute = async (url: string, hostname: string) => {
  try {
    await releaseServiceRoute(hostname)
  } catch (error) {
    const parsed = new URL(url)

    await browser.storage.local.set({
      serviceRouteError: `${parsed.origin}${parsed.pathname}: route restoration failed: ${errorMessage(error)}`,
    })
  }
}

const requestDirect = async <T>(
  url: string,
  validate: Validator<T>,
  allowRedirects: boolean,
  requireEnabled: boolean,
  method: string,
  metadata: boolean,

) => {
  const setting = browser.proxy.settings
  const { hostname } = new URL(url)
  const direct = await acquireServiceRoute(hostname, 'DIRECT')
  let routeChanged = false
  const onRouteChange = () => {
    routeChanged = true
  }

  setting.onChange?.addListener(onRouteChange)
  try {
    const before = await setting.get({})
    const revision = getPacRevision()
    const result = await attempt(
      url, validate, false, allowRedirects, requireEnabled, method, metadata,
    )
    const after = await setting.get({})
    const knownDirect = ['direct', 'none'].includes(
      before.value.mode || before.value.proxyType || '',
    ) || (direct && before.levelOfControl === 'controlled_by_this_extension')
    // Other service requests may rewrite the PAC while this one is active;
    // only changes made outside CT make the exit unknown.
    const ownChanges = getPacRevision() !== revision
    const valueChanged =
      JSON.stringify(before.value) !== JSON.stringify(after.value)

    return {
      ...result,
      viaProxy: !knownDirect ||
        before.levelOfControl !== after.levelOfControl ||
        (routeChanged && !ownChanges) ||
        (valueChanged && !isAppliedProxyValue(after.value)),
    }
  } finally {
    setting.onChange?.removeListener(onRouteChange)
    if (direct) {
      await releaseRoute(url, hostname)
    }
  }
}

const requestProxy = async <T>(
  url: string,
  validate: Validator<T>,
  allowRedirects: boolean,
  requireEnabled: boolean,
  method: string,
  metadata: boolean,

) => {
  const hostname = new URL(url).hostname

  // The knock and the route choice need exclusive access to proxy settings;
  // the request itself then runs alongside other service requests.
  await withProxyLock(async () => {
    await proxyRoute(hostname)
    await ProxyManager.pingInBackground()
    const route = await proxyRoute(hostname)

    if (!await setServiceRoute(hostname, route)) {
      throw new Error('Proxy request cannot preserve existing browser routes')
    }
  })
  try {
    return {
      ...await attempt(
        url, validate, true, allowRedirects, requireEnabled, method, metadata,
      ),
      viaProxy: true,
    }
  } finally {
    await releaseRoute(url, hostname)
  }
}

const requestHop = async <T>(
  url: string,
  validate: Validator<T>,
  allowProxyRetry: boolean,
  allowRedirects: boolean,
  requireEnabled: boolean,

  method: string, metadata: boolean,
) => {
  let directError
  const choice = await siteChoice(new URL(url).hostname)

  if (choice === 'always' && !allowProxyRetry) {
    throw new Error('DIRECT: blocked by the always-proxy rule')
  }
  if (choice !== 'always') {
    try {
      return await requestDirect(
        url, validate, allowRedirects, requireEnabled, method, metadata,
      )
    } catch (error) {
      if (isRegistryCancellation(error)) {
        throw error
      }
      directError = new Error(`DIRECT: ${errorMessage(error)}`, { cause: error })
      const { httpStatus } = requestFailure(error)

      if (httpStatus === 404 || httpStatus === 410) {
        throw directError
      }
    }
    if (!allowProxyRetry) {
      throw directError
    }
    if (choice === 'never') {
      throw new Error(`${directError.message}; proxy retry blocked by an exclusion or a private host`, {
        cause: directError,
      })
    }
  }
  try {
    return await requestProxy(
      url, validate, allowRedirects, requireEnabled, method, metadata,
    )
  } catch (error) {
    const errors = [directError?.message, `PROXY: ${errorMessage(error)}`]

    throw new Error(errors.filter(Boolean).join('; '), { cause: error })
  }
}

const requestRoute = <T>(
  url: string, validate: Validator<T>, {
    allowProxyRetry = true, maxRedirects = 0, requireEnabled = false,
  }: Omit<ServiceOptions, 'cache'>, method: string, metadata: boolean,
) => {
  const parsed = new URL(url)
  const endpoint = `${parsed.origin}${parsed.pathname}`
  const run = async () => {
    const visited = new Set()
    let viaProxy = false

    for (let hops = 0; ; hops++) {
      const current = new URL(url)

      current.hash = ''
      if (!['http:', 'https:'].includes(current.protocol)) {
        throw new Error('Service request requires HTTP or HTTPS')
      }
      if (visited.has(current.href)) {
        throw new Error('Redirect cycle')
      }
      visited.add(current.href)
      const result = await requestHop(
        url, validate, allowProxyRetry, maxRedirects > 0, requireEnabled,
        method, metadata,
      )

      viaProxy ||= result.viaProxy
      if (!('redirectUrl' in result)) {
        return { ...result, viaProxy }
      }
      if (hops >= maxRedirects) {
        throw new Error(`Redirect limit exceeded: maximum ${maxRedirects} hops`)
      }
      if (!result.redirectUrl) {
        throw new Error('Redirect has no Location header')
      }
      url = new URL(result.redirectUrl, current).href
    }
  }

  return run().catch((error: unknown) => {
    throw new Error(`${endpoint}: ${errorMessage(error)}`, { cause: error })
  })
}

export function requestService<T> (url: string, validate: Validator<T>,
  options?: ServiceOptions & { cache?: undefined }): Promise<ServiceData<T>>
export function requestService<T> (url: string, validate: Validator<T>,
  options?: ServiceOptions): Promise<ServiceResponse<T>>
export function requestService<T> (url: string, validate: Validator<T>,
  { cache, ...options }: ServiceOptions = {}): Promise<ServiceResponse<T>> {
  if (cache) {
    return requestRegistry(url, cache,
      (method) => requestRoute(url, validate, options, method, true))
  }
  return requestRoute(url, validate, options, 'GET', false).then((result) => {
    // A GET without a redirect always returns validated data.
    if (result.data === undefined) {
      throw new Error('Response does not match the expected service data')
    }
    return { ...result, data: result.data }
  })
}
