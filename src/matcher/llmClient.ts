import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { sleep } from '../browser/humanize.js';

/** Tentativas extras reservadas para limite de taxa (429) e indisponibilidade (5xx). */
const MAX_THROTTLE_RETRIES = 3;
const MAX_BACKOFF_MS = 90_000;

export class LlmHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`Gemini API HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = 'LlmHttpError';
  }

  get isThrottle(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

/**
 * Chama o Gemini pedindo JSON e valida com Zod.
 * `maxRetries` vale para falhas de rede/parse (PRD: máx. 1 retry).
 * Erros 429/5xx têm orçamento próprio, com espera crescente ou o `retryDelay` indicado pela API.
 */
export async function callGeminiJson<T>(
  prompt: string,
  schema: z.ZodType<T>,
  maxRetries = 1
): Promise<T> {
  const { LLM_API_KEY, LLM_MODEL } = getEnv();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(LLM_MODEL)}:generateContent`;

  let normalRetries = 0;
  let throttleRetries = 0;

  for (;;) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': LLM_API_KEY,
        },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!response.ok) {
        throw new LlmHttpError(response.status, await response.text());
      }

      const payload = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        throw new Error('Resposta vazia da LLM.');
      }

      return schema.parse(JSON.parse(rawText));
    } catch (error) {
      if (error instanceof LlmHttpError && error.isThrottle) {
        if (throttleRetries >= MAX_THROTTLE_RETRIES) throw error;
        throttleRetries++;
        const waitMs = Math.min(parseRetryDelayMs(error.body) ?? 10_000 * 2 ** (throttleRetries - 1), MAX_BACKOFF_MS);
        console.warn(`[llm] HTTP ${error.status}; nova tentativa em ${Math.round(waitMs / 1000)}s (${throttleRetries}/${MAX_THROTTLE_RETRIES}).`);
        await sleep(waitMs);
        continue;
      }

      if (normalRetries >= maxRetries) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      normalRetries++;
      await sleep(2_000);
    }
  }
}

/** Lê o `retryDelay` (ex.: "34s") que o Gemini devolve no corpo de um 429. */
function parseRetryDelayMs(body: string): number | null {
  const match = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  return match ? Math.ceil(Number(match[1]) * 1000) + 1_000 : null;
}
