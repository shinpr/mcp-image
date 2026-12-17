import type { Result } from '../types/result.js'
import { Err, Ok } from '../types/result.js'
import type { Config } from '../utils/config.js'
import { ImageAPIError } from '../utils/errors.js'
import type { TextClient } from './textClient.js'

/**
 * ImagineArt has no text model, so prompt enhancement cannot run for this
 * provider. Returning an error makes the server fall back to the caller's
 * original prompt, the same path it takes when enhancement fails elsewhere.
 */
class ImagineArtTextClientImpl implements TextClient {
  async generateText(): Promise<Result<string, ImageAPIError>> {
    return Err(
      new ImageAPIError('Prompt enhancement is not available for the ImagineArt provider', {
        provider: 'imagineart',
        stage: 'prompt_enhancement',
        suggestion: 'The original prompt is used unchanged for ImagineArt',
      })
    )
  }
}

export function createImagineArtTextClient(config: Config): Result<TextClient, ImageAPIError> {
  if (config.imagineApiKey.trim().length === 0) {
    return Err(
      new ImageAPIError(
        'Failed to initialize ImagineArt text client',
        'Set IMAGINE_API_KEY to a non-empty ImagineArt API key'
      )
    )
  }
  return Ok(new ImagineArtTextClientImpl())
}
