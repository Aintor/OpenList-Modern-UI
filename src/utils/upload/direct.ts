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

  if (signal?.aborted) throw new Error('Upload canceled')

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
      signal,
      onProgress,
      directFallbackMinSizeMB,
      directFallbackMinSpeedKB,
      directFallbackDurationSec,
      enableCdnFallback: shouldEnableFallback,
    })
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

  onProgress?.({ progress: 100, loaded: file.size, speed: 0, status: 'success' })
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
    file,
    uploadURL,
    method,
    headers,
    signal,
    onProgress,
    directFallbackMinSizeMB,
    directFallbackMinSpeedKB,
    directFallbackDurationSec,
    enableCdnFallback,
  } = params

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Upload canceled'))
    }

    const xhr = new XMLHttpRequest()
    let lastLoaded = 0
    let lastTime = Date.now()
    const startTime = Date.now()
    let slowCount = 0
    let smoothedSpeed = 0

    const onAbort = () => {
      xhr.abort()
      reject(new Error('Upload canceled'))
    }

    if (signal) {
      signal.addEventListener('abort', onAbort)
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    // Connection watchdog: if 10s without any progress event
    const watchdogTimer = setTimeout(() => {
      if (lastLoaded === 0 && !signal?.aborted) {
        cleanup()
        xhr.abort()
        reject(new DirectUploadSlowError('Direct upload handshake timeout'))
      }
    }, 10000)

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onProgress) {
        clearTimeout(watchdogTimer)
        const percent = Math.min(99, Math.round((e.loaded / e.total) * 100))
        const now = Date.now()
        const duration = (now - lastTime) / 1000

        let currentSpeed = 0
        if (duration >= 0.5) {
          const instantSpeed = Math.max(0, (e.loaded - lastLoaded) / duration)
          smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + instantSpeed * 0.3 : instantSpeed
          currentSpeed = instantSpeed
          lastLoaded = e.loaded
          lastTime = now

          // Low-speed detection logic after 4s warmup
          const elapsed = (now - startTime) / 1000
          if (
            enableCdnFallback &&
            elapsed >= 4 &&
            file.size >= directFallbackMinSizeMB * 1024 * 1024
          ) {
            const minSpeedBps = directFallbackMinSpeedKB * 1024
            if (smoothedSpeed < minSpeedBps) {
              slowCount += duration
              if (slowCount >= directFallbackDurationSec) {
                cleanup()
                xhr.abort()
                return reject(
                  new DirectUploadSlowError(
                    `Direct speed ${(smoothedSpeed / 1024).toFixed(1)} KB/s below threshold`
                  )
                )
              }
            } else {
              slowCount = Math.max(0, slowCount - duration * 0.5)
            }
          }
        }

        const isBackending = e.loaded >= e.total
        onProgress({
          progress: percent,
          loaded: e.loaded,
          speed: currentSpeed > 0 ? currentSpeed : undefined,
          status: isBackending ? 'backending' : 'uploading',
        })
      }
    })

    xhr.addEventListener('load', () => {
      cleanup()
      clearTimeout(watchdogTimer)
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve()
      } else {
        reject(new Error(`Direct upload failed with status ${xhr.status}`))
      }
    })

    xhr.addEventListener('error', () => {
      cleanup()
      clearTimeout(watchdogTimer)
      reject(new Error('Direct upload network or CORS error'))
    })

    xhr.open(method, uploadURL)

    if (headers) {
      Object.entries(headers).forEach(([k, v]) => {
        xhr.setRequestHeader(k, v)
      })
    }

    xhr.send(file)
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
    file,
    uploadURL,
    chunkSize,
    method,
    headers,
    signal,
    onProgress,
    directFallbackMinSizeMB,
    directFallbackMinSpeedKB,
    directFallbackDurationSec,
    enableCdnFallback,
  } = params

  const totalChunks = Math.ceil(file.size / chunkSize)
  let uploadedBytes = 0
  let lastTime = Date.now()
  let lastLoadedSum = 0
  const startTime = Date.now()
  let slowCount = 0
  let smoothedSpeed = 0

  for (let i = 0; i < totalChunks; i++) {
    if (signal?.aborted) throw new Error('Upload canceled')

    const start = i * chunkSize
    const end = Math.min(start + chunkSize, file.size)
    const chunk = file.slice(start, end)

    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest()

      const onAbort = () => {
        xhr.abort()
        reject(new Error('Upload canceled'))
      }

      if (signal) {
        signal.addEventListener('abort', onAbort)
      }

      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable && onProgress) {
          const totalLoaded = uploadedBytes + e.loaded
          const percent = Math.min(99, Math.round((totalLoaded / file.size) * 100))
          const now = Date.now()
          const duration = (now - lastTime) / 1000

          let currentSpeed = 0
          if (duration >= 0.5) {
            const instantSpeed = Math.max(0, (totalLoaded - lastLoadedSum) / duration)
            smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + instantSpeed * 0.3 : instantSpeed
            currentSpeed = instantSpeed
            lastLoadedSum = totalLoaded
            lastTime = now

            // Low-speed detection
            const elapsed = (now - startTime) / 1000
            if (
              enableCdnFallback &&
              elapsed >= 4 &&
              file.size >= directFallbackMinSizeMB * 1024 * 1024
            ) {
              const minSpeedBps = directFallbackMinSpeedKB * 1024
              if (smoothedSpeed < minSpeedBps) {
                slowCount += duration
                if (slowCount >= directFallbackDurationSec) {
                  cleanup()
                  xhr.abort()
                  return reject(
                    new DirectUploadSlowError(
                      `Direct chunk speed ${(smoothedSpeed / 1024).toFixed(1)} KB/s below threshold`
                    )
                  )
                }
              } else {
                slowCount = Math.max(0, slowCount - duration * 0.5)
              }
            }
          }

          onProgress({
            progress: percent,
            loaded: totalLoaded,
            speed: currentSpeed > 0 ? currentSpeed : undefined,
            status: totalLoaded >= file.size ? 'backending' : 'uploading',
          })
        }
      })

      xhr.addEventListener('load', () => {
        cleanup()
        if (xhr.status >= 200 && xhr.status < 300) {
          uploadedBytes += chunk.size
          resolve()
        } else {
          reject(new Error(`Direct chunk ${i + 1} failed with status ${xhr.status}`))
        }
      })

      xhr.addEventListener('error', () => {
        cleanup()
        reject(new Error(`Direct chunk ${i + 1} network or CORS error`))
      })

      xhr.open(method, uploadURL)
      xhr.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${file.size}`)

      if (headers) {
        Object.entries(headers).forEach(([k, v]) => {
          xhr.setRequestHeader(k, v)
        })
      }

      xhr.send(chunk)
    })
  }
}

interface MultipartDirectUploadParams {
  file: File
  dirPath: string
  fileName: string
  controlHeaders: Record<string, string>
  uploadInfo: HttpDirectUploadInfo
  signal?: AbortSignal
  onProgress?: UploadOptions['onProgress']
  directFallbackMinSizeMB: number
  directFallbackMinSpeedKB: number
  directFallbackDurationSec: number
  enableCdnFallback: boolean
}

async function uploadMultipartDirect(params: MultipartDirectUploadParams): Promise<void> {
  const {
    file,
    dirPath,
    fileName,
    controlHeaders,
    uploadInfo,
    signal,
    onProgress,
    directFallbackMinSizeMB,
    directFallbackMinSpeedKB,
    directFallbackDurationSec,
    enableCdnFallback,
  } = params

  const parts = uploadInfo.parts || []
  const uploadId = uploadInfo.upload_id || ''
  const chunkSize = uploadInfo.chunk_size || 10 * 1024 * 1024
  const completedParts: DirectUploadPart[] = []

  let uploadedBytes = 0
  let lastTime = Date.now()
  let lastLoadedSum = 0
  const startTime = Date.now()
  let slowCount = 0
  let smoothedSpeed = 0
  let useFallbackChannel = false

  const abortUploadOnServer = async () => {
    try {
      const resp = await r.post(
        '/fs/abort_direct_upload',
        {
          path: dirPath,
          file_name: fileName,
          upload_id: uploadId,
        },
        { headers: controlHeaders }
      )
      if (resp?.code !== 200) {
        throw new Error(resp?.message || 'Failed to abort multipart upload')
      }
    } catch (e) {
      console.warn('[DirectUpload] Failed to abort multipart upload on server:', e)
    }
  }

  for (let i = 0; i < parts.length; i++) {
    if (signal?.aborted) {
      await abortUploadOnServer()
      throw new Error('Upload canceled')
    }

    const part = parts[i]
    const start = (part.part_number - 1) * chunkSize
    const end = Math.min(start + chunkSize, file.size)
    const chunk = file.slice(start, end)

    const uploadSingleChunk = (targetUrl: string, allowFallback: boolean): Promise<string> => {
      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('Upload canceled'))

        const xhr = new XMLHttpRequest()
        let partLastLoaded = 0

        const onAbort = () => {
          xhr.abort()
          reject(new Error('Upload canceled'))
        }

        if (signal) {
          signal.addEventListener('abort', onAbort)
        }

        const cleanup = () => {
          if (signal) signal.removeEventListener('abort', onAbort)
        }

        // Connection watchdog: if 15s without any progress event
        const watchdogTimer = setTimeout(() => {
          if (partLastLoaded === 0 && !signal?.aborted) {
            cleanup()
            xhr.abort()
            reject(new DirectUploadSlowError('Direct part upload handshake timeout'))
          }
        }, 15000)

        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable && onProgress) {
            clearTimeout(watchdogTimer)
            const totalLoaded = uploadedBytes + e.loaded
            const percent = Math.min(99, Math.round((totalLoaded / file.size) * 100))
            const now = Date.now()
            const duration = (now - lastTime) / 1000

            let currentSpeed = 0
            if (duration >= 0.5) {
              const instantSpeed = Math.max(0, (totalLoaded - lastLoadedSum) / duration)
              smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + instantSpeed * 0.3 : instantSpeed
              currentSpeed = instantSpeed
              lastLoadedSum = totalLoaded
              lastTime = now

              // Speed watchdog check
              const elapsed = (now - startTime) / 1000
              if (
                allowFallback &&
                elapsed >= 4 &&
                file.size >= directFallbackMinSizeMB * 1024 * 1024
              ) {
                const minSpeedBps = directFallbackMinSpeedKB * 1024
                if (smoothedSpeed < minSpeedBps) {
                  slowCount += duration
                  if (slowCount >= directFallbackDurationSec) {
                    cleanup()
                    xhr.abort()
                    return reject(
                      new DirectUploadSlowError(
                        `Direct part speed ${(smoothedSpeed / 1024).toFixed(1)} KB/s below threshold`
                      )
                    )
                  }
                } else {
                  slowCount = Math.max(0, slowCount - duration * 0.5)
                }
              }
            }

            onProgress({
              progress: percent,
              loaded: totalLoaded,
              speed: currentSpeed > 0 ? currentSpeed : undefined,
              status: totalLoaded >= file.size ? 'backending' : 'uploading',
              engine: 'direct',
            })
          }
        })

        xhr.addEventListener('load', () => {
          cleanup()
          clearTimeout(watchdogTimer)
          if (xhr.status >= 200 && xhr.status < 300) {
            const rawEtag =
              xhr.getResponseHeader('ETag') ||
              xhr.getResponseHeader('etag') ||
              xhr.getResponseHeader('Etag') ||
              ''
            const etag = rawEtag.replace(/"/g, '')
            if (!etag) {
              return reject(
                new Error(
                  `Direct chunk ${part.part_number} succeeded but ETag response header is missing. Please ensure Bucket CORS exposes ETag header.`
                )
              )
            }
            resolve(etag)
          } else {
            reject(new Error(`Direct chunk ${part.part_number} failed with status ${xhr.status}`))
          }
        })

        xhr.addEventListener('error', () => {
          cleanup()
          clearTimeout(watchdogTimer)
          reject(new Error(`Direct chunk ${part.part_number} network or CORS error`))
        })

        xhr.open('PUT', targetUrl)
        if (uploadInfo.headers) {
          Object.entries(uploadInfo.headers).forEach(([k, v]) => {
            xhr.setRequestHeader(k, v)
          })
        }
        xhr.send(chunk)
      })
    }

    const currentUploadUrl =
      useFallbackChannel && part.fallback_url ? part.fallback_url : part.upload_url

    try {
      const etag = await uploadSingleChunk(
        currentUploadUrl,
        enableCdnFallback && Boolean(part.fallback_url) && !useFallbackChannel
      )
      completedParts.push({ part_number: part.part_number, etag })
      uploadedBytes += chunk.size
    } catch (err: any) {
      if (signal?.aborted) {
        await abortUploadOnServer()
        throw err
      }

      // If failed or slow on primary channel, and fallback exists, switch to fallback URL (ESA edge)
      if (!useFallbackChannel && part.fallback_url) {
        console.info(
          `[DirectUpload] Part ${part.part_number} direct upload encountered issue (${err.message}). Seamlessly switching to ESA edge upload`
        )
        useFallbackChannel = true
        try {
          const etag = await uploadSingleChunk(part.fallback_url, false)
          completedParts.push({ part_number: part.part_number, etag })
          uploadedBytes += chunk.size
        } catch (fallbackErr: any) {
          await abortUploadOnServer()
          throw fallbackErr
        }
      } else {
        await abortUploadOnServer()
        throw err
      }
    }
  }

  // All parts successfully uploaded to storage/edge!
  onProgress?.({
    status: 'backending',
    engine: 'direct',
    progress: 99,
    loaded: file.size,
    speed: 0,
  })

  // Complete multipart upload on backend
  try {
    const resp = await r.post(
      '/fs/complete_direct_upload',
      {
        path: dirPath,
        file_name: fileName,
        upload_id: uploadId,
        parts: completedParts,
      },
      { headers: controlHeaders, signal }
    )
    if (resp?.code !== 200) {
      throw new Error(resp?.message || 'Failed to complete multipart upload')
    }
  } catch (completeErr: any) {
    if (signal?.aborted) {
      await abortUploadOnServer()
      throw new Error('Upload canceled')
    }
    await abortUploadOnServer()
    throw completeErr
  }
}
