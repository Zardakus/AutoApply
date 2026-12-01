import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { sleep } from '../browser/humanize.js';

/** Tentativas extras reservadas para limite de taxa temporário (RPM/TPM) e indisponibilidade (5xx). */
const MAX_THROTTLE_RETRIES = 3;
const MAX_BACKOFF_MS = 90_000;
/** Se a própria API sugerir esperar mais que 2 minutos, tratamos como cota diária esgotada. */
const DAILY_QUOTA_RETRY_THRESHOLD_MS = 120_000;

export class LlmHttpError extends Error {
  public readonly isDailyQuota: boolean;

  constructor(
    public readonly status: number,
    public readonly body: string,
    isDailyQuota?: boolean
  ) {
    super(`Gemini API HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = 'LlmHttpError';
    this.isDailyQuota = isDailyQuota ?? (status === 429 && isDailyQuotaExceededBody(body));
  }

  get isThrottle(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

/**
 * Erro lançado quando TODOS os modelos configurados atingiram o limite diário (RPD/cota zerada).
 * Não vale esperar 90s nem insistir em outras vagas no mesmo run.
 */
export class LlmDailyQuotaError extends LlmHttpError {
  constructor(body: string, modelSummary?: string) {
    super(429, body, true);
    this.name = 'LlmDailyQuotaError';
    if (modelSummary) {
      this.message = `Cota diária da API Gemini esgotada (${modelSummary}).`;
    }
  }
}

/**
 * Modelo em uso neste processo. Quando o principal cai (503, timeout, 404, 429), passa para o
 * próximo da lista e fica nele até o fim do run, para não pagar o timeout/espera em toda vaga.
 */
let activeModelIndex = 0;
let allModelsDailyQuotaExhausted = false;
let lastDailyQuotaBody = '';

export function isLlmQuotaExhausted(): boolean {
  return allModelsDailyQuotaExhausted;
}

function modelChain(): string[] {
  const { LLM_MODEL, LLM_FALLBACK_MODELS } = getEnv();
  return [...new Set([LLM_MODEL, ...LLM_FALLBACK_MODELS])];
}

/**
 * Inspeciona o corpo JSON/texto de um HTTP 429 do Gemini para distinguir:
 * - Cota DIÁRIA esgotada (PerDay, daily, limit: 0, retryDelay > 120s) -> retorna true (não esperar)
 * - Limite POR MINUTO (PerMinute, RPM/TPM com retryDelay curto) -> retorna false (vale retry)
 */
export function isDailyQuotaExceededBody(body: string): boolean {
  if (!body) return false;

  try {
    const parsed = JSON.parse(body) as {
      error?: {
        message?: string;
        details?: Array<{
          quotaId?: string;
          violations?: Array<{
            quotaId?: string;
            quotaMetric?: string;
            quotaValue?: string | number;
          }>;
        }>;
      };
    };

    const violations =
      parsed.error?.details?.flatMap((d) => d.violations ?? []) ?? [];

    if (violations.length > 0) {
      const hasDailyViolation = violations.some((v) => {
        const id = String(v.quotaId ?? '');
        const metric = String(v.quotaMetric ?? '');
        const val = String(v.quotaValue ?? '');
        return (
          /perday|per_day|daily/i.test(id) ||
          /perday|per_day|daily/i.test(metric) ||
          val === '0'
        );
      });
      if (hasDailyViolation) return true;

      const onlyMinuteViolations = violations.every((v) => {
        const id = String(v.quotaId ?? '');
        const metric = String(v.quotaMetric ?? '');
        return /perminute|per_minute|persecond|per_second|rpm|tpm/i.test(`${id} ${metric}`);
      });
      if (onlyMinuteViolations) return false;
    }
  } catch {
    // Corpo não é JSON completo/válido; cai no heurístico textual abaixo.
  }

  if (/\b(per\s*day|perday|per_day|daily\s+(?:quota|limit)|requests\s+per\s+day|rpd)\b/i.test(body)) {
    return true;
  }
  if (/\blimit\s*:\s*0\b/i.test(body)) {
    return true;
  }

  const retryMs = parseRetryDelayMs(body);
  if (retryMs !== null && retryMs > DAILY_QUOTA_RETRY_THRESHOLD_MS) {
    return true;
  }

  if (/\b(per\s*minute|perminute|per_minute|rpm|tpm)\b/i.test(body)) {
    return false;
  }

  // Se disse "exceeded your current quota" sem citar limite por minuto nem devolver retryDelay curto,
  // na API gratuita do Gemini trata-se de cota diária ou faturamento zerado.
  if (/exceeded your current quota/i.test(body) && retryMs === null) {
    return true;
  }

  return false;
}

/** Erro que indica o modelo fora do ar ou com cota esgotada (vale trocar de modelo em vez de esperar). */
function isModelUnavailable(error: unknown): boolean {
  if (error instanceof LlmHttpError) return error.status >= 500 || error.status === 404 || error.status === 429;
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * Chama o Gemini pedindo JSON e valida com Zod.
 * `maxRetries` vale para falhas de parse/rede (PRD: máx. 1 retry).
 * Modelo indisponível (5xx, timeout, 404, 429) → troca para o próximo de LLM_FALLBACK_MODELS na hora.
 * Sem modelo reserva sobrando:
 * - Se for cota DIÁRIA esgotada (HTTP 429 PerDay/limit:0): lança LlmDailyQuotaError imediatamente sem sleep.
 * - Se for limite temporário (RPM/TPM ou 5xx): usa orçamento de retries com backoff.
 */
export async function callGeminiJson<T>(
  prompt: string,
  schema: z.ZodType<T>,
  maxRetries = 1
): Promise<T> {
  const models = modelChain();

  if (allModelsDailyQuotaExhausted) {
    throw new LlmDailyQuotaError(lastDailyQuotaBody, models.join(', '));
  }

  const { LLM_API_KEY, LLM_TIMEOUT_MS } = getEnv();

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
        const reason =
          error instanceof LlmHttpError
            ? error.isDailyQuota
              ? 'cota diária esgotada (HTTP 429)'
              : `HTTP ${error.status}`
            : 'timeout';
        console.warn(`[llm] ${model} indisponível (${reason}); usando ${models[activeModelIndex]} no restante do run.`);
        continue;
      }

      if (error instanceof LlmHttpError && error.isDailyQuota) {
        allModelsDailyQuotaExhausted = true;
        lastDailyQuotaBody = error.body;
        console.warn(
          `[llm] ${model}: cota diária esgotada (HTTP 429) e sem modelos reserva disponíveis; pulando chamadas LLM pelo restante do run.`
        );
        throw new LlmDailyQuotaError(error.body, models.join(', '));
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
