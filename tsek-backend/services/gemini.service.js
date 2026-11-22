const { GoogleGenerativeAI } = require("@google/generative-ai");

/**
 * Exact model fallback chain required:
 * Sequentially attempt gemini-4-hydrogen, gemini-3.8-flash, and gemini-3.5-flash.
 */
const MODEL_FALLBACK_CHAIN = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.5-flash"
];

const PRIMARY_MODEL = MODEL_FALLBACK_CHAIN[0];

/**
 * Checks whether an error is a permanent client error (e.g. 400 Bad Request or 401 Unauthorized).
 * Permanent client errors MUST immediately rethrow without retrying or falling back.
 */
function isPermanentClientError(error) {
  if (!error) return false;

  const status = Number(error.status || error.statusCode || error.response?.status);
  if (status === 400 || status === 401) {
    return true;
  }

  const msg = String(error.message || '').toLowerCase();
  if (
    msg.includes('400 bad request') ||
    msg.includes('invalid_argument') ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('401 unauthorized') ||
    msg.includes('unauthenticated')
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether an error is transient (HTTP 503, 429, or network timeouts)
 * suitable for retry and fallback.
 */
function isTransientError(error) {
  if (isPermanentClientError(error)) return false;
  if (!error) return true;

  const status = Number(error.status || error.statusCode || error.response?.status);
  if (status === 503 || status === 429 || status === 408 || status === 500 || status === 502 || status === 504) {
    return true;
  }

  const msg = String(error.message || '').toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('econnaborted') ||
    msg.includes('fetch failed') ||
    msg.includes('overloaded')
  );
}

/**
 * Promise-based delay helper
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a promise with a timeout limit
 */
function withTimeout(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.isTimeout = true;
      err.status = 504;
      setTimeout(() => reject(err), timeoutMs);
    })
  ]);
}

/**
 * Calculates exponential backoff with random jitter:
 * Primary model: (1000ms * 2^attempt) + jitter (0–500ms)
 * Fallback models: (500ms * 2^attempt) + jitter (0–300ms)
 */
function calculateBackoffMs(attempt, isPrimary) {
  const base = isPrimary ? 1000 : 500;
  const maxJitter = isPrimary ? 500 : 300;
  const backoff = base * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * (maxJitter + 1));
  return backoff + jitter;
}

/**
 * Executes content generation through the model fallback chain with retry loops.
 * 
 * @param {Object} options
 * @param {string} options.prompt - Prompt string
 * @param {Array} options.imageParts - Inline image parts
 * @param {number} [options.timeoutMs=45000] - Timeout per attempt
 * @param {Function} [options.onProgress] - Callback to report dynamic status
 * @returns {Promise<{ text: string, model: string, retries: number, totalRetries: number, durationMs: number }>}
 */
async function generateContentWithFallback({ prompt, imageParts, timeoutMs = 45000, onProgress }) {
  const startTime = Date.now();
  const apiKey = process.env.GEMINI_API_KEY;
  const backupKey = process.env.GEMINI_API_KEY_2;

  if (!apiKey && !backupKey) {
    const keyErr = new Error('GEMINI_API_KEY is not configured on the server');
    keyErr.status = 500;
    throw keyErr;
  }

  let totalRetries = 0;
  let lastError = null;

  for (let modelIndex = 0; modelIndex < MODEL_FALLBACK_CHAIN.length; modelIndex++) {
    const currentModelName = MODEL_FALLBACK_CHAIN[modelIndex];
    const isPrimary = (modelIndex === 0);
    // Primary model: up to 3 retries (1 initial + 3 retries = 4 attempts)
    // Backup models: 1-2 quick retries each
    const maxRetries = isPrimary ? 3 : 2;

    if (modelIndex > 0) {
      console.warn(`[Gemini] Switching to backup model: ${currentModelName}`);
      if (typeof onProgress === 'function') {
        onProgress({
          type: 'fallback',
          model: currentModelName,
          message: 'Switching to backup model...',
          attempt: 0,
          maxRetries,
          totalRetries
        });
      }
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const isRetry = attempt > 0;
      // Alternate to backup API key on 429 quota retries if available
      const activeKey = (isRetry && backupKey && (attempt % 2 === 1)) ? backupKey : (apiKey || backupKey);
      const genAI = new GoogleGenerativeAI(activeKey);
      const model = genAI.getGenerativeModel({ model: currentModelName });

      try {
        if (isRetry && typeof onProgress === 'function') {
          onProgress({
            type: 'retrying',
            model: currentModelName,
            message: 'High server demand, retrying...',
            attempt,
            maxRetries,
            totalRetries
          });
        }

        const result = await withTimeout(
          model.generateContent([prompt, ...imageParts]),
          timeoutMs,
          `Gemini [${currentModelName}] request (attempt ${attempt + 1})`
        );

        const responseText = result.response.text();

        const durationMs = Date.now() - startTime;
        console.log(
          `[Gemini] Request succeeded using model '${currentModelName}' ` +
          `after ${attempt} retry(ies) on this model (${totalRetries} total retries in chain) ` +
          `in ${durationMs}ms.`
        );

        return {
          text: responseText,
          model: currentModelName,
          retries: attempt,
          totalRetries,
          durationMs
        };

      } catch (error) {
        // Requirement: Immediately rethrow permanent client errors like 400 or 401 without retrying or falling back
        if (isPermanentClientError(error)) {
          console.error(`[Gemini] Permanent client error (${error.status || '400/401'}). Immediately aborting without retrying or falling back:`, error.message);
          throw error;
        }

        lastError = error;

        // Check if we can retry on the current model
        const canRetryThisModel = attempt < maxRetries && isTransientError(error);

        if (canRetryThisModel) {
          totalRetries++;
          const waitMs = calculateBackoffMs(attempt, isPrimary);
          console.warn(
            `[Gemini] Transient error on '${currentModelName}' (${error.status || error.message || 'unknown'}). ` +
            `Retrying attempt ${attempt + 1}/${maxRetries} in ${waitMs}ms...`
          );

          if (typeof onProgress === 'function') {
            onProgress({
              type: 'retry_backoff',
              model: currentModelName,
              message: 'High server demand, retrying...',
              attempt: attempt + 1,
              maxRetries,
              delayMs: waitMs,
              totalRetries
            });
          }

          await delay(waitMs);
          continue; // Next attempt with same model
        }

        // Exhausted retries for this model or non-retryable model error -> fall over to next model
        console.warn(
          `[Gemini] Model '${currentModelName}' failed after ${attempt} retry(ies) ` +
          `(${error.status || error.message || 'error'}). Proceeding to fallback chain.`
        );
        break; // Break inner loop, move to next model in MODEL_FALLBACK_CHAIN
      }
    }
  }

  // If the entire fallback chain fails:
  console.error(
    `[Gemini] All models in fallback chain failed: [${MODEL_FALLBACK_CHAIN.join(', ')}]. ` +
    `Total retries across chain: ${totalRetries}. Last error:`,
    lastError?.message || lastError
  );

  const chainError = new Error('AI scanning service is currently unavailable due to high demand. Please try again in a few moments.');
  chainError.status = 503;
  chainError.isChainExhausted = true;
  chainError.totalRetries = totalRetries;
  chainError.lastError = lastError;
  throw chainError;
}

module.exports = {
  MODEL_FALLBACK_CHAIN,
  PRIMARY_MODEL,
  isPermanentClientError,
  isTransientError,
  calculateBackoffMs,
  generateContentWithFallback
};
