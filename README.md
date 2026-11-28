# Auto Apply MVP (LinkedIn Easy Apply) — v1.1

Automação local em Node.js + TypeScript + Playwright + SQLite seguindo o PRD v1.1.

## Setup rápido

1. Instale as dependências (Node.js 22+):
   ```bash
   npm install
   ```
2. Copie `.env.example` para `.env` e preencha `LLM_API_KEY` (chave do Google AI Studio / Gemini).
   Opcionais: `LLM_MODEL` (padrão `gemini-3.8-flash`), `LLM_FALLBACK_MODELS` (lista separada por vírgula, usada quando o principal dá 503/timeout; padrão `gemini-3.5-flash,gemini-3.5-flash-lite`) e `LLM_TIMEOUT_MS` (padrão 45000).
3. Copie `data/profile.example.json` para `data/profile.json`, preencha com seus dados reais e coloque seu currículo em `data/resume.pdf` (ambos ficam fora do git).
4. Ajuste suas buscas em `src/config/searchQueries.ts`.

## Comandos

- `npm run login` — abre o Chrome persistente para login manual único no LinkedIn.
- `npm run run:dry` — coleta vagas, calcula match e preenche o modal **sem clicar em Enviar** (ideal para validar seletores e perfil).
- `npm run run:auto` — executa o envio real respeitando cota móvel de 24h (`MAX_DAILY_APPLIES`), confirmação pós-envio e fallback `needs_review`.
- `npm run retry:review` — reavalia vagas marcadas como `needs_review` depois de atualizar `data/profile.json`.
- `npm run typecheck` — valida a tipagem TypeScript.
