import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '../../utils/config'
import { GeminiAPIError, NetworkError } from '../../utils/errors'
import type { GeminiTextClient } from '../geminiTextClient'
import { createGeminiTextClient } from '../geminiTextClient'

const mockGenerateContent = vi.fn()

vi.mock('@google/genai', async (importActual) => {
  const actual = await importActual<typeof import('@google/genai')>()
  return {
    ...actual,
    GoogleGenAI: class {
      models = {
        generateContent: mockGenerateContent,
      }
    },
  }
})

mockGenerateContent.mockImplementation((params: { contents: string }) => {
  const prompt = typeof params.contents === 'string' ? params.contents : ''

  if (prompt.includes('network error')) {
    throw new Error('ECONNRESET Network error')
  }
  if (prompt.includes('rate limit')) {
    throw new Error('Rate limit exceeded')
  }
  if (prompt.includes('quota')) {
    throw new Error('Quota exceeded')
  }
  if (prompt.includes('degradation')) {
    throw new Error('Service temporarily unavailable')
  }

  return Promise.resolve({
    text: 'Enhanced: test prompt with professional lighting, 85mm lens, dramatic composition',
  })
})

describe('GeminiTextClient', () => {
  let config: Config
  let client: GeminiTextClient

  beforeEach(() => {
    vi.clearAllMocks()

    config = {
      imageProvider: 'gemini',
      geminiApiKey: 'test-api-key',
      openaiApiKey: '',
      imageOutputDir: './test-output',
      skipPromptEnhancement: false,
      imageQuality: 'fast',
    }

    const clientResult = createGeminiTextClient(config)
    if (clientResult.success) {
      client = clientResult.data
    } else {
      throw new Error('Failed to create test client')
    }
  })

  describe('Public API Contract', () => {
    it('returns the generated text with surrounding whitespace trimmed', async () => {
      mockGenerateContent.mockResolvedValueOnce({ text: '  Enhanced logo prompt\n' })

      const result = await client.generateText('create a logo')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toBe('Enhanced logo prompt')
      }
    })

    it('rejects combined image payloads over 20 MB before calling the SDK', async () => {
      const data = Buffer.alloc(8 * 1024 * 1024).toString('base64')
      const result = await client.generateText('use both references', {
        inputImages: [
          { data, mimeType: 'image/png' },
          { data, mimeType: 'image/png' },
        ],
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.message).toContain('20 MB')
      }
      expect(mockGenerateContent).not.toHaveBeenCalled()
    })

    it('passes generation configuration to the Gemini SDK', async () => {
      const result = await client.generateText('test prompt', {
        maxTokens: 384,
        systemInstruction: 'Write an image prompt.',
      })

      expect(result.success).toBe(true)
      expect(mockGenerateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-helium',
          contents: 'test prompt',
          config: expect.objectContaining({
            maxOutputTokens: 384,
            systemInstruction: expect.stringMatching(
              /^Write an image prompt\.\n.*90–120 words.*keeping every requested detail/
            ),
            thinkingConfig: { thinkingLevel: 'MINIMAL' },
          }),
        })
      )
    })

    it('does not send sampling parameters to Gemini Helium', async () => {
      const result = await client.generateText('test prompt', {
        temperature: 0.1,
        topP: 0.8,
        topK: 20,
      })

      expect(result.success).toBe(true)
      const requestConfig = mockGenerateContent.mock.calls[0]?.[0]?.config
      expect(requestConfig).toBeDefined()
      expect(requestConfig).not.toHaveProperty('temperature')
      expect(requestConfig).not.toHaveProperty('topP')
      expect(requestConfig).not.toHaveProperty('topK')
      expect(requestConfig).not.toHaveProperty('thinkingConfig.thinkingBudget')
    })
  })

  describe('Error Handling', () => {
    it('should handle network errors gracefully', async () => {
      const result = await client.generateText('network error')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(NetworkError)
        expect(result.error.message).toContain('Network error')
      }
    })

    it.each(['rate limit', 'quota'])(
      'should suggest waiting or upgrading when the API reports a %s error',
      async (prompt) => {
        const result = await client.generateText(prompt)

        expect(result.success).toBe(false)
        if (!result.success) {
          expect(result.error).toBeInstanceOf(GeminiAPIError)
          expect(result.error.suggestion).toBe(
            'You have exceeded your API quota or rate limit. Wait before making more requests or upgrade your plan'
          )
        }
      }
    )

    it('should fall back to the generic suggestion for unclassified failures', async () => {
      const result = await client.generateText('degradation')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toBeInstanceOf(GeminiAPIError)
        expect(result.error.suggestion).toBe('Check your API configuration and try again')
      }
    })
  })
})
