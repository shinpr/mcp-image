import { beforeEach, describe, expect, it, vi } from 'vitest'
import { asUntypedCaller, errorWithCode, expectDefined } from '../../tests/helpers/inspect'
import type { Config } from '../../utils/config'
import { ImageAPIError, NetworkError } from '../../utils/errors'
import { createOpenAIImageClient } from '../openaiImageClient'

const mockGenerate = vi.fn()
const mockEdit = vi.fn()
const mockOpenAI = vi.fn()
const mockToFile = vi.fn()
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01])

vi.mock('openai', () => ({
  default: class {
    images = {
      generate: mockGenerate,
      edit: mockEdit,
    }

    constructor(...args: unknown[]) {
      mockOpenAI(...args)
    }
  },
  toFile: (...args: unknown[]) => mockToFile(...args),
}))

describe('openaiImageClient', () => {
  const testConfig: Config = {
    imageProvider: 'openai',
    geminiApiKey: '',
    openaiApiKey: 'test-openai-api-key-12345',
    imageOutputDir: './output',
    skipPromptEnhancement: false,
    imageQuality: 'fast',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockToFile.mockResolvedValue({ name: 'input.png', type: 'image/png' })
  })

  describe('createOpenAIImageClient', () => {
    it('should create client with OpenAI API key', () => {
      const result = createOpenAIImageClient(testConfig)

      expect(result.success).toBe(true)
      expect(mockOpenAI).toHaveBeenCalledWith({ apiKey: testConfig.openaiApiKey })
    })

    it('should return error when SDK initialization fails', () => {
      mockOpenAI.mockImplementationOnce(() => {
        throw new Error('Invalid API key')
      })

      const result = createOpenAIImageClient(testConfig)

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ImageAPIError)
        expect(result.error.message).toContain('Failed to initialize OpenAI image client')
      }
    })
  })

  describe('OpenAIImageClient.generateImage', () => {
    it('should generate image successfully with gpt-image-2.6-flare', async () => {
      mockGenerate.mockResolvedValue({
        data: [
          {
            b64_json: PNG_BYTES.toString('base64'),
          },
        ],
      })

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate a beautiful landscape',
      })

      expect(result.success).toBe(true)
      expect(expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]).toEqual({
        model: 'gpt-image-2.6-flare',
        prompt: 'Generate a beautiful landscape',
        n: 1,
        output_format: 'png',
        quality: 'low',
        size: '1024x1024',
      })
      if (result.success) {
        expect(result.data.imageData).toEqual(PNG_BYTES)
        expect(result.data.metadata.model).toBe('gpt-image-2.6-flare')
        expect(result.data.metadata.provider).toBe('openai')
        expect(result.data.metadata.prompt).toBe('Generate a beautiful landscape')
        expect(result.data.metadata.mimeType).toBe('image/png')
      }
    })

    it('names each multipart input file by its order and MIME extension', async () => {
      mockEdit.mockResolvedValue({ data: [{ b64_json: PNG_BYTES.toString('base64') }] })
      mockToFile.mockImplementation(
        async (_data: Buffer, name: string, options: { type: string }) => ({
          name,
          type: options.type,
        })
      )
      const clientResult = createOpenAIImageClient(testConfig)
      if (!clientResult.success) {
        throw clientResult.error
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Combine these images',
        inputImages: [
          { data: PNG_BYTES.toString('base64'), mimeType: 'image/png' },
          { data: JPEG_BYTES.toString('base64'), mimeType: 'image/jpeg' },
          { data: Buffer.from('webp-bytes').toString('base64'), mimeType: 'image/webp' },
        ],
      })

      expect(result.success).toBe(true)
      expect(mockToFile.mock.calls).toEqual([
        [PNG_BYTES, 'input-1.png', { type: 'image/png' }],
        [JPEG_BYTES, 'input-2.jpg', { type: 'image/jpeg' }],
        [Buffer.from('webp-bytes'), 'input-3.webp', { type: 'image/webp' }],
      ])
      expect(expectDefined(mockEdit.mock.calls[0], 'images.edit call')[0]).toEqual(
        expect.objectContaining({
          prompt: 'Combine these images',
          image: [
            { name: 'input-1.png', type: 'image/png' },
            { name: 'input-2.jpg', type: 'image/jpeg' },
            { name: 'input-3.webp', type: 'image/webp' },
          ],
        })
      )
    })

    // `configured` is a different preset from the row, so a request override is
    // distinguishable from the client's configured default.
    describe.each([
      {
        preset: 'fast',
        model: 'gpt-image-2.6-flare',
        quality: 'low',
        configured: { preset: 'quality', model: 'gpt-image-2.6-sunburst', quality: 'max' },
      },
      {
        preset: 'balanced',
        model: 'gpt-image-2.6-flare',
        quality: 'high',
        configured: { preset: 'quality', model: 'gpt-image-2.6-sunburst', quality: 'max' },
      },
      {
        preset: 'quality',
        model: 'gpt-image-2.6-sunburst',
        quality: 'max',
        configured: { preset: 'fast', model: 'gpt-image-2.6-flare', quality: 'low' },
      },
    ] as const)('$preset preset', ({ preset, model, quality, configured }) => {
      it.each([
        ['generate', mockGenerate, mockEdit, undefined],
        ['edit', mockEdit, mockGenerate, PNG_BYTES.toString('base64')],
      ] as const)(
        'routes %s requests and reports the selected model',
        async (_operation, mock, unusedMock, inputImage) => {
          mock.mockResolvedValue({ data: [{ b64_json: PNG_BYTES.toString('base64') }] })
          const client = createOpenAIImageClient({ ...testConfig, imageQuality: preset })
          if (!client.success) {
            throw client.error
          }

          const result = await client.data.generateImage({
            prompt: 'Generate an image',
            ...(inputImage && { inputImages: [{ data: inputImage, mimeType: 'image/png' }] }),
          })

          expect(result.success).toBe(true)
          expect(mock).toHaveBeenCalledWith(
            expect.objectContaining({ model, quality }),
            expect.anything()
          )
          if (result.success) {
            expect(result.data.metadata.model).toBe(model)
          }
          expect(unusedMock).not.toHaveBeenCalled()
        }
      )

      it('lets the request override the configured preset without changing the next request', async () => {
        mockGenerate.mockResolvedValue({ data: [{ b64_json: PNG_BYTES.toString('base64') }] })
        const client = createOpenAIImageClient({ ...testConfig, imageQuality: configured.preset })
        if (!client.success) {
          throw client.error
        }

        const result = await client.data.generateImage({ prompt: 'Override', quality: preset })
        expect(mockGenerate).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ model, quality }),
          expect.anything()
        )
        expect(result.success).toBe(true)
        if (result.success) {
          expect(result.data.metadata.model).toBe(model)
        }

        await client.data.generateImage({ prompt: 'Default again' })
        expect(mockGenerate).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ model: configured.model, quality: configured.quality }),
          expect.anything()
        )
      })
    })

    it('should preserve a 16:9 aspect ratio at the default size', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: PNG_BYTES.toString('base64') }],
      })

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      await clientResult.data.generateImage({
        prompt: 'Generate a landscape image',
        aspectRatio: '16:9',
      })

      expect(expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]).toEqual(
        expect.objectContaining({
          size: '1536x864',
        })
      )
    })

    it('should reject a malformed aspect ratio before calling OpenAI', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: PNG_BYTES.toString('base64') }],
      })

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await asUntypedCaller(clientResult.data).generateImage({
        prompt: 'Generate an image',
        aspectRatio: 'abc:1',
      })

      expect(result.success).toBe(false)
      expect(mockGenerate).not.toHaveBeenCalled()
    })

    it.each([
      ['4:5', '1K'],
      ['3:4', '2K'],
      ['16:9', '2K'],
      ['21:9', '4K'],
      ['4:5', '4K'],
      ['1:1', '4K'],
    ] as const)(
      'preserves %s at %s within provider dimension limits',
      async (aspectRatio, imageSize) => {
        mockGenerate.mockResolvedValue({ data: [{ b64_json: PNG_BYTES.toString('base64') }] })
        const clientResult = createOpenAIImageClient(testConfig)
        if (!clientResult.success) {
          throw clientResult.error
        }
        const result = await clientResult.data.generateImage({
          prompt: 'test',
          aspectRatio,
          imageSize,
        })
        expect(result.success).toBe(true)
        const [width, height] = expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]
          .size.split('x')
          .map(Number)
        const [ratioWidth = 1, ratioHeight = 1] = aspectRatio.split(':').map(Number)
        expect(Math.abs(width / height - ratioWidth / ratioHeight)).toBeLessThan(0.025)
        expect(width % 16).toBe(0)
        expect(height % 16).toBe(0)
        expect(Math.max(width, height)).toBeLessThanOrEqual(3840)
        expect(width * height).toBeGreaterThanOrEqual(655360)
        expect(width * height).toBeLessThanOrEqual(8294400)
      }
    )

    it.each([
      ['an empty data array', { data: [] }],
      ['an entry without b64_json', { data: [{}] }],
    ])('should return ImageAPIError when the response has %s', async (_case, response) => {
      mockGenerate.mockResolvedValue(response)

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate image',
      })

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ImageAPIError)
        expect(result.error.message).toContain('No image data returned')
      }
    })

    it('should reject useGoogleSearch because OpenAI image generation does not support Google Search grounding', async () => {
      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate a current event image',
        useGoogleSearch: true,
      })

      expect(result.success).toBe(false)
      expect(mockGenerate).not.toHaveBeenCalled()
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ImageAPIError)
        expect(result.error.message).toContain('useGoogleSearch')
        expect(result.error.message).toContain('OpenAI')
      }
    })

    it('should reject a transparent background with JPEG output before calling OpenAI', async () => {
      const clientResult = createOpenAIImageClient(testConfig)
      if (!clientResult.success) {
        throw clientResult.error
      }

      const result = await clientResult.data.generateImage({
        prompt: 'an apple icon',
        transparentBackground: true,
        preferredOutputFormat: 'jpeg',
      })

      expect(result.success).toBe(false)
      expect(mockGenerate).not.toHaveBeenCalled()
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ImageAPIError)
        expect(result.error.message).toContain('Transparent background')
      }
    })

    it('should request and validate JPEG output for generation', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: JPEG_BYTES.toString('base64') }],
      })
      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate a JPEG image',
        preferredOutputFormat: 'jpeg',
      })

      expect(result.success).toBe(true)
      expect(expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]).toEqual(
        expect.objectContaining({ output_format: 'jpeg' })
      )
      if (result.success) {
        expect(result.data.imageData).toEqual(JPEG_BYTES)
        expect(result.data.metadata.mimeType).toBe('image/jpeg')
      }
    })

    it('should request JPEG output for editing', async () => {
      mockEdit.mockResolvedValue({
        data: [{ b64_json: JPEG_BYTES.toString('base64') }],
      })
      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Edit as JPEG',
        inputImages: [
          { data: Buffer.from('input-image-data').toString('base64'), mimeType: 'image/png' },
        ],
        preferredOutputFormat: 'jpeg',
      })

      expect(result.success).toBe(true)
      expect(expectDefined(mockEdit.mock.calls[0], 'images.edit call')[0]).toEqual(
        expect.objectContaining({ output_format: 'jpeg' })
      )
    })

    it('should reject bytes that contradict the requested format', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: JPEG_BYTES.toString('base64') }],
      })
      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({ prompt: 'Generate PNG' })

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ImageAPIError)
        expect(result.error.context).toMatchObject({ stage: 'image_response' })
      }
    })

    it('should map 2K imageSize with landscape aspect ratio to a GPT Image 2 size', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: PNG_BYTES.toString('base64') }],
      })

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate a 2K product photo',
        aspectRatio: '16:9',
        imageSize: '2K',
      })

      expect(result.success).toBe(true)
      expect(expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]).toEqual(
        expect.objectContaining({
          size: '2048x1152',
        })
      )
    })

    it('should map 4K imageSize with portrait aspect ratio to a GPT Image 2 size', async () => {
      mockGenerate.mockResolvedValue({
        data: [{ b64_json: PNG_BYTES.toString('base64') }],
      })

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate a 4K portrait poster',
        aspectRatio: '9:16',
        imageSize: '4K',
      })

      expect(result.success).toBe(true)
      expect(expectDefined(mockGenerate.mock.calls[0], 'images.generate call')[0]).toEqual(
        expect.objectContaining({
          size: '2160x3840',
        })
      )
    })

    it('should return NetworkError for network failures', async () => {
      const networkError = errorWithCode('ECONNRESET', 'ECONNRESET')
      mockGenerate.mockRejectedValue(networkError)

      const clientResult = createOpenAIImageClient(testConfig)
      expect(clientResult.success).toBe(true)
      if (!clientResult.success) {
        return
      }

      const result = await clientResult.data.generateImage({
        prompt: 'Generate image',
      })

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(NetworkError)
      }
    })
  })
})
