import { describe, it, expect } from 'vitest';
import { isModelNotFoundError, isProviderBadRequestError } from '../../lib/error-classify.js';

// Issue #1239: NavyAI's "The model 'x' does not exist or is not supported for chat completions"
// was misclassified as provider_bad_request instead of model_not_found because the regex
// MODEL_ID_DOES_NOT_EXIST required the message to end with "does not exist" but NavyAI
// continues with "or is not supported for chat completions".

describe('NavyAI model-not-found classification (#1239)', () => {
  it('classifies NavyAI "model does not exist or is not supported" as model_not_found', () => {
    // The exact reported NavyAI error message
    const navyError = Object.assign(
      new Error("NavyAI API error 400: The model 'o3-mini' does not exist or is not supported for chat completions."),
      { status: 400 },
    );

    // This should be true - it's a stale model, not a bad request
    expect(isModelNotFoundError(navyError)).toBe(true);
    expect(isProviderBadRequestError(navyError)).toBe(false);
  });

  it('classifies NavyAI model-not-found with double quotes', () => {
    const navyError = Object.assign(
      new Error('NavyAI API error 400: The model "o3-mini" does not exist or is not supported for chat completions.'),
      { status: 400 },
    );

    expect(isModelNotFoundError(navyError)).toBe(true);
  });

  it('classifies NavyAI model-not-found without quotes', () => {
    const navyError = Object.assign(
      new Error('NavyAI API error 400: The model o3-mini does not exist or is not supported for chat completions.'),
      { status: 400 },
    );

    expect(isModelNotFoundError(navyError)).toBe(true);
  });

  it('classifies NavyAI model-not-found with backticks', () => {
    const navyError = Object.assign(
      new Error('NavyAI API error 400: The model `o3-mini` does not exist or is not supported for chat completions.'),
      { status: 400 },
    );

    expect(isModelNotFoundError(navyError)).toBe(true);
  });

  it('classifies NavyAI model-not-found with different model ids', () => {
    const modelIds = ['gpt-5.4-mini', 'gpt-5-search-api', 'o4-mini', 'o3', 'gpt-5'];

    for (const id of modelIds) {
      const navyError = Object.assign(
        new Error(`NavyAI API error 400: The model '${id}' does not exist or is not supported for chat completions.`),
        { status: 400 },
      );

      expect(isModelNotFoundError(navyError), `Failed for model id: ${id}`).toBe(true);
    }
  });

  it('still classifies genuine bad requests as provider_bad_request', () => {
    // A real request-shape rejection should NOT be classified as model_not_found
    const badRequest = Object.assign(
      new Error('Google API error 400: Invalid JSON payload received. Unknown name "x-google-enum-descriptions"'),
      { status: 400 },
    );

    expect(isModelNotFoundError(badRequest)).toBe(false);
    expect(isProviderBadRequestError(badRequest)).toBe(true);
  });

  it('classifies "model does not exist" without "or is not supported" as model_not_found', () => {
    // The simpler case should still work
    const simpleError = Object.assign(
      new Error("NavyAI API error 400: The model 'o3-mini' does not exist"),
      { status: 400 },
    );

    expect(isModelNotFoundError(simpleError)).toBe(true);
  });
});
