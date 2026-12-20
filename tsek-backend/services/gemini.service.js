/**
 * Model fallback chain ordered by user preference & live reliability:
 * gemini-4-helium > gemini-4-hydrogen > fast reliable flash backups.
 */
const MODEL_CONFIGS = [
  { name: "gemini-4-helium",        thinkingBudget: 256, timeoutMs: 18000, maxRetries: 1 },
  { name: "gemini-4-hydrogen",      thinkingBudget: 256, timeoutMs: 10000, maxRetries: 0 },
  { name: "gemini-3-flash-preview", thinkingBudget: 256, timeoutMs: 18000, maxRetries: 1 },
  { name: "gemini-3.1-flash-lite",  thinkingBudget: 512, timeoutMs: 15000, maxRetries: 1 },
  { name: "gemini-3.5-flash-lite",  thinkingBudget: 0,   timeoutMs: 15000, maxRetries: 1 },
  { name: "gemini-2.5-flash",       thinkingBudget: 0,   timeoutMs: 15000, maxRetries: 0 }
];

const MODEL_FALLBACK_CHAIN = MODEL_CONFIGS.map((m) => m.name);
const PRIMARY_MODEL = MODEL_FALLBACK_CHAIN[0];

// Short in-memory circuit breaker so overloaded/unavailable models
// are skipped immediately on subsequent scans instead of repeatedly stalling.
const cooldownStore = new Map();
const TRANSIENT_COOLDOWN_MS = 90 * 1000;
const UNAVAILABLE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function isRateLimitError(error) {
  if (!error) return false;
  const status = Number(error.status || error.statusCode);
  if (status === 429) return true;
  const msg = String(error.message || '').toLowerCase();
  return msg.includes('429') || msg.includes('quota') || msg.includes('resource_exhausted') || msg.includes('rate limit');
}

function getCooldownKey(modelName, keyLabel) {
  return `${modelName}::${keyLabel}`;
}

function isInCooldown(modelName, keyLabel) {
  const key = getCooldownKey(modelName, keyLabel);
  const until = cooldownStore.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    cooldownStore.delete(key);
    return false;
  }
  return true;
}

function markCooldown(modelName, keyLabel, durationMs) {
  cooldownStore.set(getCooldownKey(modelName, keyLabel), Date.now() + durationMs);
}

/**
 * Checks whether an error is a permanent client error (e.g. 400 Bad Request or 401 Unauthorized).
 * Permanent client errors immediately rethrow without retrying or falling back.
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
 * Checks whether an error indicates a model is not available for a given key (HTTP 404).
 */
function isModelUnavailableForKey(error) {
  if (!error) return false;
  const status = Number(error.status || error.statusCode);
  if (status === 404) return true;
  const msg = String(error.message || '').toLowerCase();
  return msg.includes('404') || msg.includes('no longer available') || msg.includes('is not found');
}

/**
 * Checks whether an error is transient (HTTP 503, 429, or network timeouts)
 * suitable for quick retry / failover.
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
    msg.includes('aborted') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('econnaborted') ||
    msg.includes('fetch failed') ||
    msg.includes('overloaded')
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fast jittered backoff (350ms–750ms) so failovers stay snappy.
 */
function calculateBackoffMs(attempt, isPrimary) {
  const base = isPrimary ? 400 : 300;
  const maxJitter = 250;
  const backoff = base * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * (maxJitter + 1));
  return Math.min(1500, backoff + jitter);
}

/**
 * Calls the Gemini REST API with AbortController timeout and explicit generationConfig
 * (JSON mode, temperature 0, and capped thinkingBudget for fast, accurate OMR/OCR).
 */
async function callGeminiRest({ apiKey, modelName, prompt, imageParts, thinkingBudget, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const parts = [
    { text: prompt },
    ...imageParts.map((part) => ({
      inline_data: {
        mime_type: part.inlineData?.mimeType || part.mimeType || 'image/jpeg',
        data: part.inlineData?.data || part.data
      }
    }))
  ];

  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json'
  };

  if (typeof thinkingBudget === 'number' && thinkingBudget >= 0) {
    generationConfig.thinkingConfig = { thinkingBudget };
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig
      }),
      signal: controller.signal
    });

    const rawBody = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const apiMsg = parsed?.error?.message || rawBody.slice(0, 300) || `HTTP ${response.status}`;
      const err = new Error(`[${response.status}] ${apiMsg}`);
      err.status = response.status;
      throw err;
    }

    const candidateParts = parsed?.candidates?.[0]?.content?.parts || [];
    const textPart = candidateParts.find((p) => typeof p.text === 'string' && !p.thought) || candidateParts[0];
    const responseText = textPart?.text;

    if (!responseText) {
      const err = new Error(`Empty response returned by ${modelName}`);
      err.status = 502;
      throw err;
    }

    return responseText;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error(`Gemini [${modelName}] timed out after ${timeoutMs}ms`);
      timeoutErr.status = 504;
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Executes content generation through the fast model fallback chain with key rotation,
 * AbortController timeouts, and circuit-breaker cooldowns.
 */
async function generateContentWithFallback({ prompt, imageParts, timeoutMs, onProgress }) {
  const startTime = Date.now();
  const keys = [];
  if (process.env.GEMINI_API_KEY) keys.push({ label: 'GEMINI_API_KEY', value: process.env.GEMINI_API_KEY });
  if (process.env.GEMINI_API_KEY_2) keys.push({ label: 'GEMINI_API_KEY_2', value: process.env.GEMINI_API_KEY_2 });

  if (keys.length === 0) {
    const keyErr = new Error('GEMINI_API_KEY is not configured on the server');
    keyErr.status = 500;
    throw keyErr;
  }

  let totalRetries = 0;
  let lastError = null;
  let switchedModelOnce = false;

  // Two passes: Pass 0 skips cooled-down (model, key) pairs for instant speed;
  // Pass 1 retries cooled-down pairs only if every healthy option failed.
  for (let pass = 0; pass < 2; pass++) {
    const honorCooldown = pass === 0;

    for (let modelIndex = 0; modelIndex < MODEL_CONFIGS.length; modelIndex++) {
      const cfg = MODEL_CONFIGS[modelIndex];
      const currentModelName = cfg.name;
      const isPrimary = modelIndex === 0;
      const effectiveTimeoutMs = Number(timeoutMs || cfg.timeoutMs || 18000);
      const maxAttemptsForModel = Math.max(keys.length, cfg.maxRetries + 1);

      if ((modelIndex > 0 || switchedModelOnce) && typeof onProgress === 'function') {
        onProgress({
          type: 'fallback',
          model: currentModelName,
          message: 'Switching to backup model...',
          attempt: 0,
          maxRetries: cfg.maxRetries,
          totalRetries
        });
      }

      for (let attempt = 0; attempt < maxAttemptsForModel; attempt++) {
        const keyEntry = keys[attempt % keys.length];

        if (honorCooldown && (isInCooldown(currentModelName, keyEntry.label) || isInCooldown(currentModelName, 'ALL'))) {
          continue;
        }

        const isRetry = attempt > 0;
        if (isRetry && typeof onProgress === 'function') {
          onProgress({
            type: 'retrying',
            model: currentModelName,
            message: 'High server demand, retrying...',
            attempt,
            maxRetries: cfg.maxRetries,
            totalRetries
          });
        }

        try {
          const responseText = await callGeminiRest({
            apiKey: keyEntry.value,
            modelName: currentModelName,
            prompt,
            imageParts,
            thinkingBudget: cfg.thinkingBudget,
            timeoutMs: effectiveTimeoutMs
          });

          const durationMs = Date.now() - startTime;
          console.log(
            `[Gemini] Succeeded using '${currentModelName}' (${keyEntry.label}) ` +
            `after ${attempt} retry(ies) on this model (${totalRetries} total retries) in ${durationMs}ms.`
          );

          return {
            text: responseText,
            model: currentModelName,
            keyLabel: keyEntry.label,
            retries: attempt,
            totalRetries,
            durationMs
          };
        } catch (error) {
          // 404 model unavailable on this specific key -> permanently cool down this (model, key) pair and try next key/model
          if (isModelUnavailableForKey(error)) {
            console.warn(`[Gemini] '${currentModelName}' unavailable on ${keyEntry.label} (404). Skipping for this key.`);
            markCooldown(currentModelName, keyEntry.label, UNAVAILABLE_COOLDOWN_MS);
            lastError = error;
            continue;
          }

          // Immediately rethrow permanent 400/401 client errors
          if (isPermanentClientError(error)) {
            console.error(`[Gemini] Permanent client error (${error.status || '400/401'}). Aborting:`, error.message);
            throw error;
          }

          lastError = error;

          // 429 rate-limit is per-API-key -> rotate to backup key on the same model.
          // 503 / timeout is server-wide for the model -> cool down this model across keys and fail over fast!
          const isRateLimit = isRateLimitError(error);
          if (isRateLimit) {
            markCooldown(currentModelName, keyEntry.label, TRANSIENT_COOLDOWN_MS);
          } else {
            markCooldown(currentModelName, 'ALL', TRANSIENT_COOLDOWN_MS);
          }

          const canRotateKey = isRateLimit && keys.length > 1 && attempt + 1 < keys.length;
          const hasAnotherAttempt = (canRotateKey || (isRateLimit && attempt + 1 < maxAttemptsForModel)) && isTransientError(error);
          if (hasAnotherAttempt) {
            totalRetries++;
            const waitMs = calculateBackoffMs(attempt, isPrimary);
            console.warn(
              `[Gemini] Rate limit on '${currentModelName}' (${keyEntry.label}: ${error.status || error.message}). ` +
              `Rotating key / retrying in ${waitMs}ms...`
            );

            if (typeof onProgress === 'function') {
              onProgress({
                type: 'retry_backoff',
                model: currentModelName,
                message: 'High server demand, retrying...',
                attempt: attempt + 1,
                maxRetries: cfg.maxRetries,
                delayMs: waitMs,
                totalRetries
              });
            }

            await delay(waitMs);
            continue;
          }

          console.warn(
            `[Gemini] Model '${currentModelName}' unavailable/slow (${error.status || error.message}). Failing over to next model.`
          );
          switchedModelOnce = true;
          break;
        }
      }
    }

    // If pass 0 tried at least one request and none were skipped due to cooldown, no need for pass 1
    if (cooldownStore.size === 0) break;
  }

  console.error(
    `[Gemini] All models in fallback chain failed: [${MODEL_FALLBACK_CHAIN.join(', ')}]. ` +
    `Total retries: ${totalRetries}. Last error:`,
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
  MODEL_CONFIGS,
  MODEL_FALLBACK_CHAIN,
  PRIMARY_MODEL,
  isPermanentClientError,
  isTransientError,
  calculateBackoffMs,
  generateContentWithFallback
};
