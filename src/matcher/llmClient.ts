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
 * Modelo em uso neste processo. Quando o principal cai (503, timeout, 404), passa para o
 * próximo da lista e fica nele até o fim do run, para não pagar o timeout em toda vaga.
 */
let activeModelIndex = 0;

function modelChain(): string[] {
  const { LLM_MODEL, LLM_FALLBACK_MODELS } = getEnv();
  return [...new Set([LLM_MODEL, ...LLM_FALLBACK_MODELS])];
}

/** Erro que indica o modelo fora do ar ou com cota esgotada (vale trocar de modelo em vez de esperar). */
function isModelUnavailable(error: unknown): boolean {
  if (error instanceof LlmHttpError) return error.status >= 500 || error.status === 404 || error.status === 429;
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * Chama o Gemini pedindo JSON e valida com Zod.
 * `maxRetries` vale para falhas de parse/rede (PRD: máx. 1 retry).
 * Modelo indisponível (5xx, timeout, 404) → troca para o próximo de LLM_FALLBACK_MODELS na hora.
 * Sem modelo reserva sobrando, 429/5xx têm orçamento próprio, com espera crescente ou o `retryDelay` da API.
 */
export async function callGeminiJson<T>(
  prompt: string,
  schema: z.ZodType<T>,
  maxRetries = 1
): Promise<T> {
  const { LLM_API_KEY, LLM_TIMEOUT_MS } = getEnv();
  const models = modelChain();

  let normalRetries = 0;
  let throttleRetries = 0;

  for (;;) {
    const model = models[Math.min(activeModelIndex, models.length - 1)]!;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': LLM_API_KEY,
        },
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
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
      if (isModelUnavailable(error) && activeModelIndex < models.length - 1) {
        activeModelIndex++;
        const reason = error instanceof LlmHttpError ? `HTTP ${error.status}` : 'timeout';
        console.warn(`[llm] ${model} indisponível (${reason}); usando ${models[activeModelIndex]} no restante do run.`);
        continue;
      }

      const throttled = (error instanceof LlmHttpError && error.isThrottle) || isModelUnavailable(error);
      if (throttled && !(error instanceof LlmHttpError && error.status === 404)) {
        if (throttleRetries >= MAX_THROTTLE_RETRIES) throw toError(error);
        throttleRetries++;
        const body = error instanceof LlmHttpError ? error.body : '';
        const waitMs = Math.min(parseRetryDelayMs(body) ?? 10_000 * 2 ** (throttleRetries - 1), MAX_BACKOFF_MS);
        const reason = error instanceof LlmHttpError ? `HTTP ${error.status}` : 'timeout';
        console.warn(`[llm] ${model}: ${reason}; nova tentativa em ${Math.round(waitMs / 1000)}s (${throttleRetries}/${MAX_THROTTLE_RETRIES}).`);
        await sleep(waitMs);
        continue;
      }

      if (normalRetries >= maxRetries) throw toError(error);
      normalRetries++;
      await sleep(2_000);
    }
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Lê o `retryDelay` (ex.: "34s") que o Gemini devolve no corpo de um 429. */
function parseRetryDelayMs(body: string): number | null {
  const match = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  return match ? Math.ceil(Number(match[1]) * 1000) + 1_000 : null;
}
