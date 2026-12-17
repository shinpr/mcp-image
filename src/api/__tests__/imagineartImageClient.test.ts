import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '../../utils/config'
import {
  createImagineArtImageClient,
  validateImagineArtCapabilities,
} from '../imagineartImageClient'
import type { ImageClient } from '../imageClient'

const testConfig: Config = {
  imageProvider: 'imagineart',
  geminiApiKey: '',
  openaiApiKey: '',
  arkApiKey: '',
  imagineApiKey: 'test-imagine-api-key',
  imageOutputDir: './output',
  skipPromptEnhancement: false,
  imageQuality: 'fast',
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createClient(config: Config = testConfig): ImageClient {
  const result = createImagineArtImageClient(config)
  if (!result.success) {
    throw result.error
  }
  return result.data
}

describe('imagineartImageClient', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rejects an empty API key', () => {
    const result = createImagineArtImageClient({ ...testConfig, imagineApiKey: '  ' })
    expect(result.success).toBe(false)
  })

  it('submits, polls, and downloads a generated image', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'gen-1', status: 'pending' } }, 202)
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'success',
          data: {
            id: 'gen-1',
            status: 'completed',
            images: [{ url: 'https://cdn.example/img.png' }],
          },
        })
      )
      .mockResolvedValueOnce(new Response(PNG_BYTES, { status: 200 }))

    const result = await createClient().generateImage({ prompt: 'a red car', aspectRatio: '16:9' })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.imageData.equals(PNG_BYTES)).toBe(true)
      expect(result.data.metadata).toMatchObject({
        model: 'imagineart-2.0',
        provider: 'imagineart',
        mimeType: 'image/png',
        responseId: 'gen-1',
        inputImageProvided: false,
      })
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const [submitUrl, submitInit] = fetchMock.mock.calls[0] ?? []
    expect(submitUrl).toBe('https://api.imagine.art/v1/image/generate')
    expect(submitInit?.method).toBe('POST')
    expect(submitInit?.headers).toMatchObject({ Authorization: 'Bearer test-imagine-api-key' })
    expect(JSON.parse(String(submitInit?.body))).toEqual({
      model: 'imagineart-2.0',
      input: { prompt: 'a red car', aspect_ratio: '16:9' },
    })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://api.imagine.art/v1/generations/gen-1/status'
    )
  })

  it('uploads input images and uses the edit model', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'success',
          data: { id: 'asset-1', upload_url: 'https://storage.example/upload' },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'asset-1', status: 'finished' } })
      )
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'gen-2', status: 'pending' } }, 202)
      )
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'success',
          data: {
            id: 'gen-2',
            status: 'completed',
            images: [{ url: 'https://cdn.example/edit.webp' }],
          },
        })
      )
      .mockResolvedValueOnce(new Response(Buffer.from('RIFF0000WEBP', 'ascii'), { status: 200 }))

    const result = await createClient().generateImage({
      prompt: 'make it blue',
      inputImages: [{ data: PNG_BYTES.toString('base64'), mimeType: 'image/png' }],
    })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.metadata).toMatchObject({
        model: 'imagineart-2.0-edit',
        mimeType: 'image/webp',
        inputImageProvided: true,
      })
    }
    const submitCall = fetchMock.mock.calls[3]
    expect(JSON.parse(String(submitCall?.[1]?.body))).toEqual({
      model: 'imagineart-2.0-edit',
      input: {
        prompt: 'make it blue',
        image_urls: ['https://asset.imagine.art/processed/asset-1'],
      },
    })
    // The signed upload URL must not receive the API key.
    expect(fetchMock.mock.calls[1]?.[1]?.headers).not.toHaveProperty('Authorization')
  })

  it('keeps polling through a transient status error', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'gen-4', status: 'pending' } }, 202)
      )
      .mockResolvedValueOnce(jsonResponse({ status: 'error' }, 500))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'success',
          data: {
            id: 'gen-4',
            status: 'completed',
            images: [{ url: 'https://cdn.example/img.png' }],
          },
        })
      )
      .mockResolvedValueOnce(new Response(PNG_BYTES, { status: 200 }))

    const result = await createClient().generateImage({ prompt: 'a red car' })
    expect(result.success).toBe(true)
  })

  it('reports a failed generation', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'gen-3', status: 'pending' } }, 202)
      )
      .mockResolvedValueOnce(
        jsonResponse({ status: 'success', data: { id: 'gen-3', status: 'failed' } })
      )

    const result = await createClient().generateImage({ prompt: 'a red car' })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.message).toContain('generation failed')
    }
  })

  it('maps an unauthorized submit to a key suggestion', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'error', code: 1001 }, 401))
    const result = await createClient().generateImage({ prompt: 'a red car' })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.suggestion).toContain('IMAGINE_API_KEY')
    }
  })

  it('rejects unsupported options before any request', () => {
    expect(validateImagineArtCapabilities({ aspectRatio: '1:4' }).success).toBe(false)
    expect(validateImagineArtCapabilities({ imageSize: '2K' }).success).toBe(false)
    expect(validateImagineArtCapabilities({ transparentBackground: true }).success).toBe(false)
    expect(validateImagineArtCapabilities({ useGoogleSearch: true }).success).toBe(false)
    expect(validateImagineArtCapabilities({ aspectRatio: '4:5' }).success).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects prompts over the model limit', async () => {
    const result = await createClient().generateImage({ prompt: 'x'.repeat(2001) })
    expect(result.success).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
