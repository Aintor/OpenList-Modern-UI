import { r } from '~/utils/request'
import { UploadOptions, HttpDirectUploadInfo, DirectUploadPart } from './types'

export class DirectUploadSlowError extends Error {
  constructor(message = 'Direct upload too slow') {
    super(message)
    this.name = 'DirectUploadSlowError'
  }
}

export const directUpload = async (options: UploadOptions): Promise<void> => {
  const {
    targetPath,
    file,
    password = '',
    overwrite = true,
    signal,
    onProgress,
    chunkThreads = 5,
    directFallbackMinSizeMB = 5,
    directFallbackMinSpeedKB = 100,
    directFallbackDurationSec = 5,
  } = options

  if (signal?.aborted) throw new Error('Upload canceled')

  // 1. Get direct upload info from backend
  const lastSlash = targetPath.lastIndexOf('/')
  const dirPath = lastSlash > 0 ? targetPath.slice(0, lastSlash) : '/'
  const fileName = targetPath.slice(lastSlash + 1) || file.name
  const controlHeaders = {
    'File-Path': encodeURIComponent(targetPath),
    Password: password,
    Overwrite: overwrite.toString(),
  }

  const resp = await r.post<HttpDirectUploadInfo>(
    '/fs/get_direct_upload_info',
    {
      path: dirPath,
      file_name: fileName,
      file_size: file.size,
      tool: 'HttpDirect',
    },
    {
      headers: controlHeaders,
      signal,
    }
  )

  if (resp?.code !== 200) {
    throw new Error(resp?.message || 'Failed to get direct upload information')
  }

  const uploadInfo = resp.data
  if (!uploadInfo?.upload_url) {
    throw new Error('Direct upload URL is missing')
  }

  if (signal?.aborted) {
    if (uploadInfo.upload_id) {
      await abortMultipartUploadOnServer(dirPath, fileName, uploadInfo.upload_id, controlHeaders)
    }
    throw new Error('Upload canceled')
  }

  onProgress?.({ status: 'uploading', engine: 'direct', progress: 0, loaded: 0, speed: 0 })

  const chunkSize = uploadInfo.chunk_size || 0
  const uploadURL = uploadInfo.upload_url
  const method = uploadInfo.method || 'PUT'
  const fallbackURL = uploadInfo.fallback_url
  const fallbackMethod = uploadInfo.fallback_method || method

  // Only monitor low speed when the backend supplied another upload channel.
  const shouldEnableFallback = Boolean(fallbackURL)

  // Case 1: OSS Native Multipart Direct Upload (presigned parts array provided)
  if (uploadInfo.upload_id && uploadInfo.parts && uploadInfo.parts.length > 0) {
    await uploadMultipartDirect({
      file,
      dirPath,
      fileName,
      controlHeaders,
      uploadInfo,
      chunkThreads,
      signal,
      onProgress,
      directFallbackMinSizeMB,
      directFallbackMinSpeedKB,
      directFallbackDurationSec,
      enableCdnFallback: shouldEnableFallback,
    })
    if (signal?.aborted) throw new Error('Upload canceled')
    onProgress?.({ progress: 100, loaded: file.size, speed: 0, status: 'success' })
    return
  }

  try {
    if (chunkSize > 0 && file.size > chunkSize) {
      await uploadChunked({
        file,
        uploadURL,
        chunkSize,
        method,
        headers: uploadInfo.headers,
        signal,
        onProgress,
        directFallbackMinSizeMB,
        directFallbackMinSpeedKB,
        directFallbackDurationSec,
        enableCdnFallback: shouldEnableFallback,
      })
    } else {
      await uploadSingle({
        file,
        uploadURL,
        method,
        headers: uploadInfo.headers,
        signal,
        onProgress,
        directFallbackMinSizeMB,
        directFallbackMinSpeedKB,
        directFallbackDurationSec,
        enableCdnFallback: shouldEnableFallback,
      })
    }
  } catch (err: any) {
    if (signal?.aborted) throw err

    // If direct upload to source station was slow or failed for any reason, and an ESA/accelerated fallback URL exists:
    if (fallbackURL) {
      console.info(`[DirectUpload] Source direct upload encountered issue (${err.message}). Seamlessly switching to ESA edge upload`)
      onProgress?.({
        status: 'uploading',
        engine: 'direct',
        progress: 0,
        loaded: 0,
        speed: 0,
      })

      if (chunkSize > 0 && file.size > chunkSize) {
        await uploadChunked({
          file,
          uploadURL: fallbackURL,
          chunkSize,
          method: fallbackMethod,
          headers: uploadInfo.headers,
          signal,
          onProgress,
          directFallbackMinSizeMB,
          directFallbackMinSpeedKB,
          directFallbackDurationSec,
          enableCdnFallback: false, // Don't fallback again from fallback
        })
      } else {
        await uploadSingle({
          file,
          uploadURL: fallbackURL,
          method: fallbackMethod,
          headers: uploadInfo.headers,
          signal,
          onProgress,
          directFallbackMinSizeMB,
          directFallbackMinSpeedKB,
          directFallbackDurationSec,
          enableCdnFallback: false, // Don't fallback again from fallback
        })
      }
    } else {
      throw err
    }
  }

  if (signal?.aborted) throw new Error('Upload canceled')
  onProgress?.({ progress: 100, loaded: file.size, speed: 0, status: 'success' })
}

class TemporaryUploadError extends Error {}

// Fast retries for brief interruptions, then give the gateway time to recover.
const retryDelaysSec = [1, 2, 4, 10, 20, 40, 60]

function waitForRetry(retry: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer)
      reject(new Error('Upload canceled'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, 1000 * retryDelaysSec[retry] * (1 + Math.random() * 0.15))
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
}

interface UploadRequestParams {
  body: Blob
  uploadURL: string
  method: string
  headers?: Record<string, string>
  signal?: AbortSignal
  activeRequests?: Set<XMLHttpRequest>
  handshakeTimeoutMs?: number
  onProgress?: (loaded: number) => void
}

function sendUploadRequest(params: UploadRequestParams): Promise<XMLHttpRequest> {
  const {
    body, uploadURL, method, headers, signal, activeRequests,
    handshakeTimeoutMs = 15000, onProgress,
  } = params

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      clearTimeout(watchdogTimer)
      signal?.removeEventListener('abort', onSignalAbort)
      xhr.upload.removeEventListener('progress', onUploadProgress)
      xhr.removeEventListener('load', onLoad)
      xhr.removeEventListener('error', onError)
      xhr.removeEventListener('abort', onXhrAbort)
      xhr.removeEventListener('timeout', onTimeout)
      xhr.removeEventListener('loadend', onLoadEnd)
      activeRequests?.delete(xhr)
    }

    const fail = (error: Error, abortRequest = true) => {
      if (settled) return
      settled = true
      cleanup()
      if (abortRequest) {
        try { xhr.abort() } catch (_) {}
      }
      reject(error)
    }

    const onSignalAbort = () => fail(new Error('Upload canceled'))
    const onXhrAbort = () => fail(new Error('Upload canceled'), false)
    const onError = () => fail(new TemporaryUploadError('Upload network or CORS error'), false)
    const onTimeout = () => fail(new TemporaryUploadError('Upload timed out'), false)
    const onLoadEnd = () => fail(new TemporaryUploadError('Upload ended without a response'), false)
    const onUploadProgress = (event: ProgressEvent) => {
      if (settled || signal?.aborted) return
      if (event.loaded > 0) {
        clearTimeout(watchdogTimer)
        // A slow but advancing part should not hit a fixed total request timeout.
        if (activeRequests) {
          watchdogTimer = setTimeout(() => {
            fail(new TemporaryUploadError('No upload progress or response for 120s'))
          }, 120000)
        }
      }
      try {
        onProgress?.(Math.min(body.size, event.loaded))
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    }
    const onLoad = () => {
      if (settled) return
      if (signal?.aborted) {
        fail(new Error('Upload canceled'))
      } else if (xhr.status >= 200 && xhr.status < 300) {
        settled = true
        cleanup()
        resolve(xhr)
      } else {
        const requestId = xhr.getResponseHeader('x-oss-request-id')
        const message = 'HTTP ' + xhr.status + (requestId ? ' (OSS request ID: ' + requestId + ')' : '')
        const temporary = [0, 408, 429, 500, 502, 503, 504].includes(xhr.status)
        fail(temporary ? new TemporaryUploadError(message) : new Error(message), false)
      }
    }

    signal?.addEventListener('abort', onSignalAbort, { once: true })
    xhr.upload.addEventListener('progress', onUploadProgress)
    xhr.addEventListener('load', onLoad)
    xhr.addEventListener('error', onError)
    xhr.addEventListener('abort', onXhrAbort)
    xhr.addEventListener('timeout', onTimeout)
    xhr.addEventListener('loadend', onLoadEnd)
    activeRequests?.add(xhr)

    if (signal?.aborted) {
      onSignalAbort()
      return
    }

    try {
      xhr.open(method, uploadURL)
      if (headers) {
        Object.entries(headers).forEach(([name, value]) => xhr.setRequestHeader(name, value))
      }
      watchdogTimer = setTimeout(() => {
        fail(new TemporaryUploadError('Upload handshake timeout'))
      }, handshakeTimeoutMs)
      xhr.send(body)
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

async function abortMultipartUploadOnServer(
  dirPath: string,
  fileName: string,
  uploadId: string,
  controlHeaders: Record<string, string>
): Promise<void> {
  try {
    const resp = await r.post(
      '/fs/abort_direct_upload',
      { path: dirPath, file_name: fileName, upload_id: uploadId },
      { headers: controlHeaders, timeout: 10000 }
    )
    if (resp?.code !== 200) {
      throw new Error(resp?.message || 'Failed to abort multipart upload')
    }
  } catch (error) {
    console.warn('[DirectUpload] Failed to abort multipart upload on server:', error)
  }
}

interface SingleUploadParams {
  file: File
  uploadURL: string
  method: string
  headers?: Record<string, string>
  signal?: AbortSignal
  onProgress?: UploadOptions['onProgress']
  directFallbackMinSizeMB: number
  directFallbackMinSpeedKB: number
  directFallbackDurationSec: number
  enableCdnFallback: boolean
}

async function uploadSingle(params: SingleUploadParams): Promise<void> {
  const {
    file, uploadURL, method, headers, signal, onProgress,
    directFallbackMinSizeMB, directFallbackMinSpeedKB,
    directFallbackDurationSec, enableCdnFallback,
  } = params
  let lastLoaded = 0
  let lastTime = Date.now()
  const startTime = lastTime
  let slowDuration = 0
  let smoothedSpeed = 0

  await sendUploadRequest({
    body: file, uploadURL, method, headers, signal, handshakeTimeoutMs: 10000,
    onProgress: (loaded) => {
      const now = Date.now()
      const duration = (now - lastTime) / 1000
      let speed = 0
      if (duration >= 0.5) {
        speed = Math.max(0, (loaded - lastLoaded) / duration)
        smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + speed * 0.3 : speed
        lastLoaded = loaded
        lastTime = now
        if (enableCdnFallback && now - startTime >= 4000 &&
            file.size >= directFallbackMinSizeMB * 1024 * 1024) {
          slowDuration = smoothedSpeed < directFallbackMinSpeedKB * 1024
            ? slowDuration + duration : Math.max(0, slowDuration - duration * 0.5)
          if (slowDuration >= directFallbackDurationSec) {
            throw new DirectUploadSlowError('Direct upload speed is below the fallback threshold')
          }
        }
      }
      onProgress?.({
        progress: file.size > 0 ? Math.min(99, Math.round(loaded / file.size * 100)) : 0,
        loaded, speed: speed > 0 ? speed : undefined,
        status: loaded >= file.size ? 'backending' : 'uploading',
        engine: 'direct',
      })
    },
  })
}

interface ChunkedUploadParams {
  file: File
  uploadURL: string
  chunkSize: number
  method: string
  headers?: Record<string, string>
  signal?: AbortSignal
  onProgress?: UploadOptions['onProgress']
  directFallbackMinSizeMB: number
  directFallbackMinSpeedKB: number
  directFallbackDurationSec: number
  enableCdnFallback: boolean
}

async function uploadChunked(params: ChunkedUploadParams): Promise<void> {
  const {
    file, uploadURL, chunkSize, method, headers, signal, onProgress,
    directFallbackMinSizeMB, directFallbackMinSpeedKB,
    directFallbackDurationSec, enableCdnFallback,
  } = params
  let uploadedBytes = 0
  let lastLoaded = 0
  let lastTime = Date.now()
  const startTime = lastTime
  let slowDuration = 0
  let smoothedSpeed = 0

  // Content-Range resumable endpoints may require offsets to arrive in order.
  for (let start = 0; start < file.size; start += chunkSize) {
    if (signal?.aborted) throw new Error('Upload canceled')
    const end = Math.min(start + chunkSize, file.size)
    const chunk = file.slice(start, end)
    await sendUploadRequest({
      body: chunk, uploadURL, method, signal,
      headers: { ...headers, 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + file.size },
      onProgress: (loaded) => {
        const totalLoaded = uploadedBytes + loaded
        const now = Date.now()
        const duration = (now - lastTime) / 1000
        let speed = 0
        if (duration >= 0.5) {
          speed = Math.max(0, (totalLoaded - lastLoaded) / duration)
          smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + speed * 0.3 : speed
          lastLoaded = totalLoaded
          lastTime = now
          if (enableCdnFallback && now - startTime >= 4000 &&
              file.size >= directFallbackMinSizeMB * 1024 * 1024) {
            slowDuration = smoothedSpeed < directFallbackMinSpeedKB * 1024
              ? slowDuration + duration : Math.max(0, slowDuration - duration * 0.5)
            if (slowDuration >= directFallbackDurationSec) {
              throw new DirectUploadSlowError('Direct upload speed is below the fallback threshold')
            }
          }
        }
        onProgress?.({
          progress: Math.min(99, Math.round(totalLoaded / file.size * 100)),
          loaded: totalLoaded, speed: speed > 0 ? speed : undefined,
          status: totalLoaded >= file.size ? 'backending' : 'uploading',
          engine: 'direct',
        })
      },
    })
    uploadedBytes += chunk.size
  }
}

interface MultipartDirectUploadParams {
  file: File
  dirPath: string
  fileName: string
  controlHeaders: Record<string, string>
  uploadInfo: HttpDirectUploadInfo
  chunkThreads: number
  signal?: AbortSignal
  onProgress?: UploadOptions['onProgress']
  directFallbackMinSizeMB: number
  directFallbackMinSpeedKB: number
  directFallbackDurationSec: number
  enableCdnFallback: boolean
}

async function uploadMultipartDirect(params: MultipartDirectUploadParams): Promise<void> {
  const {
    file, dirPath, fileName, controlHeaders, uploadInfo, chunkThreads, signal, onProgress,
    directFallbackMinSizeMB, directFallbackMinSpeedKB,
    directFallbackDurationSec, enableCdnFallback,
  } = params
  const parts = uploadInfo.parts || []
  const uploadId = uploadInfo.upload_id || ''
  const chunkSize = uploadInfo.chunk_size || 10 * 1024 * 1024
  const controller = new AbortController()
  const activeRequests = new Set<XMLHttpRequest>()
  const completedParts = new Map<number, DirectUploadPart>()
  const retryingParts = new Set<number>()
  const loadedByPart = new Map<number, number>()
  const requestedThreads = Number.isFinite(chunkThreads) ? Math.floor(chunkThreads) : 5
  const concurrency = Math.min(parts.length, Math.max(1, requestedThreads))
  let nextPart = 0
  let failure: Error | undefined
  let useFallbackChannel = false
  let lastTime = Date.now()
  let lastLoaded = 0
  let speed = 0

  const stop = (error: unknown) => {
    if (!failure) failure = error instanceof Error ? error : new Error(String(error))
    if (!controller.signal.aborted) controller.abort()
    for (const xhr of Array.from(activeRequests)) xhr.abort()
  }
  const onAbort = () => stop(new Error('Upload canceled'))
  const throwIfStopped = () => {
    if (signal?.aborted) throw new Error('Upload canceled')
    if (controller.signal.aborted) throw failure || new Error('Upload canceled')
  }
  const reportProgress = () => {
    if (controller.signal.aborted || signal?.aborted) return
    const loaded = Math.min(file.size, Array.from(loadedByPart.values()).reduce((sum, value) => sum + value, 0))
    const now = Date.now()
    const duration = (now - lastTime) / 1000
    if (duration >= 0.4) {
      speed = Math.max(0, (loaded - lastLoaded) / duration)
      lastLoaded = loaded
      lastTime = now
    }
    onProgress?.({
      progress: file.size > 0 ? Math.min(99, Math.round(loaded / file.size * 100)) : 0,
      loaded, speed, status: 'uploading', engine: 'direct', retryingParts: retryingParts.size,
    })
  }

  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()

  const uploadPart = async (part: NonNullable<HttpDirectUploadInfo['parts']>[number]) => {
    const start = (part.part_number - 1) * chunkSize
    const chunk = file.slice(start, Math.min(start + chunkSize, file.size))
    const attempt = async (uploadURL: string, allowFallback: boolean) => {
      throwIfStopped()
      loadedByPart.set(part.part_number, 0)
      reportProgress()
      let lastPartLoaded = 0
      let lastPartTime = Date.now()
      const startedAt = lastPartTime
      let slowDuration = 0
      let smoothedSpeed = 0
      const xhr = await sendUploadRequest({
        body: chunk, uploadURL, method: 'PUT', headers: uploadInfo.headers,
        signal: controller.signal, activeRequests,
        onProgress: (loaded) => {
          if (controller.signal.aborted || signal?.aborted) return
          loadedByPart.set(part.part_number, loaded)
          const now = Date.now()
          const duration = (now - lastPartTime) / 1000
          if (duration >= 0.5) {
            const partSpeed = Math.max(0, (loaded - lastPartLoaded) / duration)
            smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + partSpeed * 0.3 : partSpeed
            lastPartLoaded = loaded
            lastPartTime = now
            if (allowFallback && now - startedAt >= 4000 &&
                file.size >= directFallbackMinSizeMB * 1024 * 1024) {
              slowDuration = smoothedSpeed < directFallbackMinSpeedKB * 1024
                ? slowDuration + duration : Math.max(0, slowDuration - duration * 0.5)
              if (slowDuration >= directFallbackDurationSec) {
                throw new DirectUploadSlowError('Direct part upload speed is below the fallback threshold')
              }
            }
          }
          reportProgress()
        },
      })
      throwIfStopped()
      const etag = (xhr.getResponseHeader('ETag') || '').replace(/"/g, '')
      if (!etag) {
        throw new Error('Direct chunk ' + part.part_number +
          ' succeeded but ETag response header is missing. Please ensure Bucket CORS exposes ETag header.')
      }
      retryingParts.delete(part.part_number)
      loadedByPart.set(part.part_number, chunk.size)
      reportProgress()
      return etag
    }

    // Keep the same upload ID and part number so a retry replaces only this part.
    let url = useFallbackChannel && part.fallback_url ? part.fallback_url : part.upload_url
    let retries = 0
    let attempts = 0
    let etag: string
    while (true) {
      throwIfStopped()
      attempts++
      const canSwitch = Boolean(part.fallback_url && url !== part.fallback_url)
      try {
        etag = await attempt(url, enableCdnFallback && canSwitch)
        break
      } catch (error) {
        throwIfStopped()
        loadedByPart.delete(part.part_number)
        reportProgress()
        if (canSwitch && part.fallback_url) {
          useFallbackChannel = true
          url = part.fallback_url
          continue
        }
        if (error instanceof TemporaryUploadError && retries < retryDelaysSec.length) {
          retryingParts.add(part.part_number)
          if (activeRequests.size === 0) speed = 0
          reportProgress()
          await waitForRetry(retries++, controller.signal)
          continue
        }
        const host = new URL(url, window.location.href).host
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`${reason} · Part ${part.part_number}/${parts.length} · ${host} · ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`)
      }
    }
    throwIfStopped()
    completedParts.set(part.part_number, { part_number: part.part_number, etag })
  }

  const worker = async () => {
    try {
      while (nextPart < parts.length) {
        throwIfStopped()
        const part = parts[nextPart++]
        await uploadPart(part)
      }
    } catch (error) {
      stop(error)
      throw error
    }
  }

  try {
    const results = await Promise.allSettled(Array.from({ length: concurrency }, () => worker()))
    throwIfStopped()
    const rejected = results.find((result) => result.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
    if (completedParts.size !== parts.length) throw new Error('Multipart upload did not finish all parts')

    onProgress?.({ status: 'backending', engine: 'direct', progress: 99, loaded: file.size, speed: 0 })
    throwIfStopped()
    const resp = await r.post(
      '/fs/complete_direct_upload',
      {
        path: dirPath, file_name: fileName, upload_id: uploadId,
        parts: Array.from(completedParts.values()).sort((a, b) => a.part_number - b.part_number),
      },
      { headers: controlHeaders, signal: controller.signal }
    )
    throwIfStopped()
    if (resp?.code !== 200) throw new Error(resp?.message || 'Failed to complete multipart upload')
  } catch (error) {
    // Stop PUT traffic before asking the backend to remove the upload session.
    stop(error)
    await abortMultipartUploadOnServer(dirPath, fileName, uploadId, controlHeaders)
    if (signal?.aborted) throw new Error('Upload canceled')
    throw failure || error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
