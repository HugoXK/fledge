import http from 'node:http'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import { resolveSafeModelUrl, type PinnedModelDestination } from '../gateway/modelUrl.js'

// #1970: the settings routes (discover, model add, bulk add and provider
// update) send the provider key out of Fledge just like a model call does. They
// must use the same use-time guard as the gateway: resolve once, refuse an
// address the save-time guard would have refused, pin the approved addresses
// into the connection and never follow a redirect.
export class ModelDestinationRefusedError extends Error {
  readonly code = 'FLEDGE_MODEL_DESTINATION_REFUSED'

  constructor(message: string) {
    super(message)
    this.name = 'ModelDestinationRefusedError'
  }
}

export class ModelRedirectRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelRedirectRefusedError'
  }
}

export interface PinnedLookupAddress {
  address: string
  family: number
}

// Same contract as the gateway's pinned lookup: the connection may only ask
// for the addresses the guard approved for this request, never DNS again.
export function pinnedModelLookup(addresses: ReadonlyArray<PinnedLookupAddress>): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })))
      return
    }
    const first = addresses[0]
    if (first === undefined) {
      callback(Object.assign(new Error('no validated address'), { code: 'ENOTFOUND' }), '', 0)
      return
    }
    callback(null, first.address, first.family)
  }
}

export interface GuardedModelRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: string | null
  timeoutMs: number
  lookup: LookupFunction
}

export interface GuardedModelResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

export type GuardedModelTransport = (request: GuardedModelRequest) => Promise<GuardedModelResponse>

export interface GuardedModelOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  transport?: GuardedModelTransport
}

const MAX_RESPONSE_BYTES = 1_048_576

function defaultTransport(input: GuardedModelRequest): Promise<GuardedModelResponse> {
  return new Promise((resolve, reject) => {
    const mod = input.url.protocol === 'https:' ? https : http
    const request = mod.request(input.url, { method: input.method, headers: input.headers, lookup: input.lookup }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          res.destroy(new Error('模型服务响应过大'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    request.on('error', reject)
    request.setTimeout(input.timeoutMs, () => request.destroy(new Error('请求超时')))
    if (input.body !== null) request.write(input.body)
    request.end()
  })
}

export async function guardedModelRequest(
  baseUrl: string,
  allowPrivate: boolean,
  path: string,
  options: GuardedModelOptions = {},
): Promise<GuardedModelResponse> {
  let destination: PinnedModelDestination
  try {
    destination = await resolveSafeModelUrl(baseUrl, allowPrivate)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ModelDestinationRefusedError(`模型服务目标地址被拒绝（destination refused）：${reason}`)
  }
  if (!path.startsWith('/')) throw new Error('模型服务路径必须以 / 开头')
  const url = new URL(destination.url)
  url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`
  let response: GuardedModelResponse
  try {
    response = await (options.transport ?? defaultTransport)({
      url,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      body: options.body ?? null,
      timeoutMs: options.timeoutMs ?? 20_000,
      lookup: pinnedModelLookup(destination.addresses),
    })
  } catch (error) {
    if (error instanceof ModelDestinationRefusedError || error instanceof ModelRedirectRefusedError) throw error
    throw new Error(`连接失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ModelRedirectRefusedError(`模型服务返回 HTTP ${response.status}：重定向被拒绝，未跟随 Location`)
  }
  return response
}

// #2088: a connection test accepts only a 2xx JSON object carrying a non-empty
// choices array, so HTML, scalars, arrays or a missing choices list save
// nothing.
export function assertModelCompletion(status: number, body: string): void {
  if (status < 200 || status >= 300) {
    throw new Error(`模型服务返回 HTTP ${status}：${body.slice(0, 200)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('模型服务返回不可解析的响应')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('模型服务返回不可解析的响应')
  }
  const choices = (parsed as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('模型服务返回不可解析的响应：choices 必须是非空数组')
  }
}
