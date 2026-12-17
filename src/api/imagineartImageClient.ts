import type { AspectRatio } from '../types/mcp.js'
import type { Result } from '../types/result.js'
import { Err, Ok } from '../types/result.js'
import type { Config } from '../utils/config.js'
import { ImageAPIError, NetworkError } from '../utils/errors.js'
import { isNetworkError } from './errorClassification.js'
import type { GeneratedImageResult, ImageApiParams, ImageClient } from './imageClient.js'
import { validateInputImages } from './inputImages.js'

const API_BASE = 'https://api.imagine.art/v1'
const GENERATE_MODEL = 'imagineart-2.0'
const EDIT_MODEL = 'imagineart-2.0-edit'
const MAX_PROMPT_LENGTH = 2000
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
const POLL_INTERVAL_MS = 3000
const MAX_POLL_ATTEMPTS = 200
const ASSET_POLL_INTERVAL_MS = 2000
const MAX_ASSET_POLL_ATTEMPTS = 30

const ASPECT_RATIOS: readonly AspectRatio[] = [
  '1:1',
  '9:16',
  '16:9',
  '4:3',
  '3:4',
  '2:3',
  '3:2',
  '21:9',
  '4:5',
  '5:4',
]

type CapabilityInput = Pick<
  ImageApiParams,
  'inputImages' | 'aspectRatio' | 'imageSize' | 'useGoogleSearch' | 'transparentBackground'
>

function capabilityError(message: string): Result<never, ImageAPIError> {
  return Err(
    new ImageAPIError(message, {
      provider: 'imagineart',
      stage: 'capability_preflight',
      suggestion: 'Use a supported ImagineArt image option without changing provider',
    })
  )
}

function contractError(stage: string): ImageAPIError {
  return new ImageAPIError('Invalid response from ImagineArt image provider', {
    provider: 'imagineart',
    stage,
    suggestion: 'Retry the request; the provider response did not match its documented shape',
  })
}

export function validateImagineArtCapabilities(
  input: CapabilityInput
): Result<void, ImageAPIError> {
  if (input.useGoogleSearch === true) {
    return capabilityError('Google Search is not supported by the ImagineArt image provider')
  }
  if (input.transparentBackground === true) {
    return capabilityError(
      'Transparent background is not supported by the ImagineArt image provider'
    )
  }
  if (input.imageSize !== undefined) {
    return capabilityError('Image size selection is not supported by the ImagineArt image provider')
  }
  if (input.aspectRatio !== undefined && !ASPECT_RATIOS.includes(input.aspectRatio)) {
    return capabilityError(
      `Aspect ratio ${input.aspectRatio} is not supported by the ImagineArt image provider`
    )
  }
  const inputResult = validateInputImages('imagineart', input.inputImages)
  if (!inputResult.success) {
    return capabilityError(inputResult.error.message)
  }
  return Ok(undefined)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function dataOf(payload: unknown): Record<string, unknown> | undefined {
  if (!isRecord(payload) || !isRecord(payload['data'])) {
    return undefined
  }
  return payload['data']
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Request was aborted.'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function detectMimeType(data: Buffer): string | undefined {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (data.length >= 8 && data.subarray(0, 8).equals(pngSignature)) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

class ImagineArtImageClientImpl implements ImageClient {
  constructor(private readonly apiKey: string) {}

  async generateImage(
    params: ImageApiParams
  ): Promise<Result<GeneratedImageResult, ImageAPIError | NetworkError>> {
    const capabilityResult = validateImagineArtCapabilities(params)
    if (!capabilityResult.success) {
      return capabilityResult
    }
    if (params.prompt.length > MAX_PROMPT_LENGTH) {
      return capabilityError(
        `Prompt exceeds the ImagineArt limit of ${MAX_PROMPT_LENGTH} characters; set SKIP_PROMPT_ENHANCEMENT=true or shorten the prompt`
      )
    }

    try {
      const inputImages = params.inputImages ?? []
      const imageUrls: string[] = []
      for (const image of inputImages) {
        const uploaded = await this.uploadInputImage(image.data, image.mimeType, params.signal)
        if (!uploaded.success) {
          return uploaded
        }
        imageUrls.push(uploaded.data)
      }

      const model = imageUrls.length > 0 ? EDIT_MODEL : GENERATE_MODEL
      const submitted = await this.requestJson(
        'POST',
        '/image/generate',
        {
          model,
          input: {
            prompt: params.prompt,
            ...(params.aspectRatio !== undefined && { aspect_ratio: params.aspectRatio }),
            ...(imageUrls.length > 0 && { image_urls: imageUrls }),
          },
        },
        params.signal
      )
      if (!submitted.success) {
        return submitted
      }
      const generationId = submitted.data['id']
      if (typeof generationId !== 'string' || generationId.length === 0) {
        return Err(contractError('image_submit'))
      }

      const completed = await this.pollGeneration(generationId, params.signal)
      if (!completed.success) {
        return completed
      }
      const images = completed.data['images']
      const first = Array.isArray(images) ? images[0] : undefined
      const imageUrl = isRecord(first) ? first['url'] : undefined
      if (typeof imageUrl !== 'string' || !imageUrl.startsWith('https://')) {
        return Err(contractError('image_response'))
      }

      const downloaded = await this.downloadImage(imageUrl, params.signal)
      if (!downloaded.success) {
        return downloaded
      }
      const mimeType = detectMimeType(downloaded.data)
      if (!mimeType) {
        return Err(contractError('image_response'))
      }

      return Ok({
        imageData: downloaded.data,
        metadata: {
          model,
          provider: 'imagineart',
          prompt: params.prompt,
          mimeType,
          timestamp: new Date(),
          inputImageProvided: inputImages.length > 0,
          responseId: generationId,
        },
      })
    } catch (error) {
      return this.normalizeTransportError(error)
    }
  }

  private async uploadInputImage(
    base64Data: string,
    mimeType: string,
    signal?: AbortSignal
  ): Promise<Result<string, ImageAPIError | NetworkError>> {
    const bytes = Buffer.from(base64Data, 'base64')
    const created = await this.requestJson(
      'POST',
      '/assets/files/uploads',
      { content_type: mimeType, content_length: bytes.length },
      signal
    )
    if (!created.success) {
      return created
    }
    const id = created.data['id']
    const uploadUrl = created.data['upload_url']
    if (
      typeof id !== 'string' ||
      typeof uploadUrl !== 'string' ||
      !uploadUrl.startsWith('https://')
    ) {
      return Err(contractError('asset_upload'))
    }

    const putResponse = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: bytes,
      ...(signal && { signal }),
    })
    if (!putResponse.ok) {
      await putResponse.body?.cancel()
      return this.normalizeHttpError(putResponse.status, 'asset_upload')
    }
    await putResponse.body?.cancel()

    for (let attempt = 0; attempt < MAX_ASSET_POLL_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(ASSET_POLL_INTERVAL_MS, signal)
      }
      const statusResult = await this.requestJson(
        'GET',
        `/assets/files/${encodeURIComponent(id)}/status`,
        undefined,
        signal,
        true
      )
      if (!statusResult.success) {
        // The status endpoint can briefly answer 500 while processing.
        if (statusResult.error instanceof NetworkError) {
          continue
        }
        return statusResult
      }
      const status = statusResult.data['status']
      if (status === 'finished') {
        return Ok(`https://asset.imagine.art/processed/${id}`)
      }
      if (status === 'error') {
        return Err(
          new ImageAPIError('ImagineArt could not process an input image', {
            provider: 'imagineart',
            stage: 'asset_upload',
            suggestion: 'Retry with a PNG, JPEG, or WebP input image',
          })
        )
      }
    }
    return Err(
      new NetworkError('Timeout waiting for ImagineArt input image processing', {
        provider: 'imagineart',
        stage: 'asset_upload',
        failureType: 'timeout',
      })
    )
  }

  private async pollGeneration(
    generationId: string,
    signal?: AbortSignal
  ): Promise<Result<Record<string, unknown>, ImageAPIError | NetworkError>> {
    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(POLL_INTERVAL_MS, signal)
      }
      const result = await this.requestJson(
        'GET',
        `/generations/${encodeURIComponent(generationId)}/status`,
        undefined,
        signal,
        true
      )
      if (!result.success) {
        // 429 and 5xx while polling are transient; the generation is still
        // running upstream, so keep waiting instead of failing it here.
        if (result.error instanceof NetworkError) {
          continue
        }
        return result
      }
      const status = result.data['status']
      if (status === 'completed') {
        return Ok(result.data)
      }
      if (status === 'failed') {
        return Err(
          new ImageAPIError('ImagineArt image generation failed', {
            provider: 'imagineart',
            stage: 'image_generation',
            suggestion: 'Retry the request; failed generations are refunded',
          })
        )
      }
      if (status !== 'pending' && status !== 'processing') {
        return Err(contractError('image_status'))
      }
    }
    return Err(
      new NetworkError('Timeout during ImagineArt image generation', {
        provider: 'imagineart',
        stage: 'image_generation',
        failureType: 'timeout',
      })
    )
  }

  private async downloadImage(
    url: string,
    signal?: AbortSignal
  ): Promise<Result<Buffer, ImageAPIError | NetworkError>> {
    const response = await fetch(url, { ...(signal && { signal }) })
    if (!response.ok) {
      await response.body?.cancel()
      return this.normalizeHttpError(response.status, 'image_download')
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
      return Err(contractError('image_response'))
    }
    return Ok(buffer)
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    signal?: AbortSignal,
    retryableStatus = false
  ): Promise<Result<Record<string, unknown>, ImageAPIError | NetworkError>> {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal && { signal }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (retryableStatus && (response.status === 429 || response.status >= 500)) {
        return Err(
          new NetworkError('ImagineArt image provider unavailable', {
            provider: 'imagineart',
            stage: 'image_request',
            failureType: 'upstream',
            upstreamStatus: response.status,
          })
        )
      }
      return this.normalizeHttpError(response.status, 'image_request')
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      return Err(contractError('image_response'))
    }
    const data = dataOf(payload)
    if (!data) {
      return Err(contractError('image_response'))
    }
    return Ok(data)
  }

  private normalizeHttpError(
    statusCode: number,
    stage: string
  ): Result<never, ImageAPIError | NetworkError> {
    if (statusCode >= 500) {
      return Err(
        new NetworkError('ImagineArt image provider unavailable', {
          provider: 'imagineart',
          stage,
          failureType: 'upstream',
          upstreamStatus: statusCode,
        })
      )
    }
    return Err(
      new ImageAPIError(
        'ImagineArt image request was rejected',
        {
          provider: 'imagineart',
          stage,
          upstreamStatus: statusCode,
          suggestion:
            statusCode === 401 || statusCode === 403
              ? 'Check that IMAGINE_API_KEY is valid and can access ImagineArt image models'
              : statusCode === 402
                ? 'Check the ImagineArt account balance and the key credit limit'
                : 'Check the supported ImagineArt image request options and account quota',
        },
        statusCode
      )
    )
  }

  private normalizeTransportError(error: unknown): Result<never, ImageAPIError | NetworkError> {
    if (
      error instanceof Error &&
      (error.name === 'AbortError' ||
        error.name === 'TimeoutError' ||
        error.message === 'Request was aborted.')
    ) {
      return Err(
        new NetworkError('Timeout during ImagineArt image generation', {
          provider: 'imagineart',
          stage: 'image_request',
          failureType: 'timeout',
        })
      )
    }
    let current: unknown = error
    for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
      if (current instanceof TypeError || isNetworkError(current)) {
        return Err(
          new NetworkError('Network error during ImagineArt image generation', {
            provider: 'imagineart',
            stage: 'image_request',
            failureType: 'network',
          })
        )
      }
      current = Reflect.get(current, 'cause')
    }
    return Err(
      new ImageAPIError('Failed during ImagineArt image generation', {
        provider: 'imagineart',
        stage: 'image_request',
        suggestion: 'Retry the image request or check the ImagineArt service status',
      })
    )
  }
}

export function createImagineArtImageClient(config: Config): Result<ImageClient, ImageAPIError> {
  if (config.imagineApiKey.trim().length === 0) {
    return Err(
      new ImageAPIError(
        'Failed to initialize ImagineArt image client',
        'Set IMAGINE_API_KEY to a non-empty ImagineArt API key'
      )
    )
  }
  return Ok(new ImagineArtImageClientImpl(config.imagineApiKey))
}
