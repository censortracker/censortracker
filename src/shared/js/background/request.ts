import { withDataConsent } from './data-consent'
import { watchRequest } from './request-diagnostics'
import { requestError } from './value'

export interface RequestOptions extends RequestInit {
  timeout?: number
  maxBytes?: number
  metadata?: boolean
}
export interface RegistryResponse<T = string> {
  data?: T
  etag?: string
  finalUrl?: string
}

const tooLarge = () =>
  requestError('Response is too large', { code: 'invalid-response' })

// Read the body in chunks, so an oversized response stops at the limit
// instead of filling memory. The limit applies to decoded bytes.
export const readBody = async (
  response: Response, maxBytes: number, onChunk?: () => void,
) => {
  if (Number(response.headers?.get('content-length')) > maxBytes) {
    throw tooLarge()
  }
  if (!response.body) {
    throw requestError('Response has no body', { code: 'invalid-response' })
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''

  while (true) {
    const { done, value } = await reader.read()

    if (done) {
      return text + decoder.decode()
    }
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    onChunk?.()
    text += decoder.decode(value, { stream: true })
  }
}

// Keep the deadline active until the entire response has been read.
const readText = async (url: string, {
  timeout = 15000, signal, maxBytes = 32 * 1024 * 1024,
  metadata = false, ...options
}: RequestOptions = {}, controller: AbortController) => {
  const abort = () => controller.abort()
  let timedOut = false
  const stop = watchRequest(url, options.method)
  const timer = setTimeout(() => {
    timedOut = true
    abort()
  }, timeout)

  if (signal) {
    signal.addEventListener('abort', abort, { once: true })
  }
  if (signal?.aborted) {
    abort()
  }
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      ...options,
      signal: controller.signal,
    })

    if (!response.ok) {
      throw requestError(`HTTP ${response.status}`, {
        httpStatus: response.status,
      })
    }
    const headers = { etag: response.headers?.get('etag') || '', finalUrl: response.url || url }

    if (options.method === 'HEAD') {
      return headers
    }
    const text = await readBody(response, maxBytes)

    return metadata ? { data: text, ...headers } : text
  } catch (error) {
    clearTimeout(timer)
    await stop(error)
    if (timedOut) {
      throw requestError('Request aborted by timeout', { name: 'TimeoutError' })
    }
    throw error
  } finally {
    await stop()
    clearTimeout(timer)
    if (signal) {
      signal.removeEventListener('abort', abort)
    }
    abort()
  }
}

export function requestText (url: string,
  options: RequestOptions & { metadata: true }): Promise<RegistryResponse>
export function requestText (url: string,
  options?: RequestOptions & { metadata?: false }): Promise<string>
export function requestText (url: string,
  options?: RequestOptions): Promise<string | RegistryResponse> {
  const controller = new AbortController()

  return withDataConsent(() => readText(url, options, controller), controller)
}
