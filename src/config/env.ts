import 'dotenv/config';
import { z } from 'zod';

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((v) => {
    const trimmed = v?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

const EnvSchema = z.object({
  LLM_API_KEY: z.string().min(1, 'LLM_API_KEY é obrigatória no .env'),
  LLM_MODEL: z.string().default('gemini-3.8-flash'),
  /** Modelos usados, em ordem, quando o principal está sobrecarregado (503), lento ou indisponível. */
  LLM_FALLBACK_MODELS: z
    .string()
    .default('gemini-3.5-flash,gemini-3.5-flash-lite')
    .transform((v) => v.split(',').map((m) => m.trim()).filter(Boolean)),
  /** Provedores reserva OpenAI-compatible em cascata (ex.: Mistral, OpenRouter, Groq, Ollama). */
  FALLBACK_LLM_BASE_URL: optionalNonEmptyString,
  FALLBACK_LLM_API_KEY: optionalNonEmptyString,
  FALLBACK_LLM_MODEL: optionalNonEmptyString,
  FALLBACK_LLM_2_BASE_URL: optionalNonEmptyString,
  FALLBACK_LLM_2_API_KEY: optionalNonEmptyString,
  FALLBACK_LLM_2_MODEL: optionalNonEmptyString,
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(300_000).default(45_000),
  /** Quantidade máxima de vagas avaliadas por chamada de LLM (Batch Matching). */
  MATCH_BATCH_SIZE: z.coerce.number().int().min(1).max(15).default(8),
  MATCH_THRESHOLD: z.coerce.number().int().min(0).max(100).default(75),
  MAX_DAILY_APPLIES: z.coerce.number().int().min(1).max(100).default(20),
  MAX_DAILY_EXTERNAL_APPLIES: z.coerce.number().int().min(1).max(100).default(15),
  MAX_JOBS_PER_RUN: z.coerce.number().int().min(1).max(200).default(40),
  MAX_PAGES_PER_QUERY: z.coerce.number().int().min(1).max(20).default(3),
  MAX_CONSECUTIVE_SELECTOR_ERRORS: z.coerce.number().int().min(1).max(10).default(3),
  HEADLESS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type EnvConfig = z.infer<typeof EnvSchema>;

let cachedEnv: EnvConfig | null = null;

export function getEnv(): EnvConfig {
  if (!cachedEnv) {
    cachedEnv = EnvSchema.parse(process.env);
  }
  return cachedEnv;
}
