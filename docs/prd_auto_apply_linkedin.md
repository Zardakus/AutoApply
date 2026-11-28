# PRD — Auto Apply MVP (LinkedIn Easy Apply) — v1.1

## 1. Objetivo e Escopo

Automatizar a descoberta, triagem por aderência e candidatura 100% automática em vagas **LinkedIn Easy Apply** cuja nota de match com o perfil do candidato seja igual ou superior ao corte configurado (`MATCH_THRESHOLD`, padrão `80/100`), garantindo controle rígido contra duplicidade, alucinação de respostas, falsos positivos de envio e bloqueio de conta.

| Dimensão | Escopo do MVP (Fase 1) | Fora de Escopo (Fase 2+) |
| :--- | :--- | :--- |
| **Plataformas** | LinkedIn (somente filtro *Easy Apply*) | Indeed, Inhire, Gupy, Greenhouse, Lever, Workday |
| **Currículo** | PDF único (`data/resume.pdf`), reusando o já selecionado no LinkedIn quando disponível | Geração/compilação dinâmica de currículo por vaga |
| **Modos CLI** | `login`, `run:dry` (simulação sem envio), `run:auto` (envio real), `retry:review` | Painel web de aprovação em tempo real |
| **Execução** | CLI local com trava de instância única e encerramento gracioso | Worker em nuvem / fila distribuída |
| **Stack** | Node.js 22+, TypeScript, Playwright (`channel: 'chrome'`), SQLite (`better-sqlite3`), Zod | — |

---

## 2. Arquitetura de Pastas

```text
auto-apply-mvp/
├── data/
│   ├── profile.json              # Perfil base, anos por stack e respostas fixas
│   ├── resume.pdf                # Única fonte de verdade do currículo base
│   └── auto_apply.db             # Banco SQLite local (gerado automaticamente)
├── profiles/
│   └── linkedin-chromium/        # Sessão persistente do Chrome (gitignored)
├── logs/
│   └── screenshots/              # Evidências de applied, needs_review e failed
├── src/
│   ├── config/
│   │   ├── env.ts                # Validação de .env com Zod (limites, modelo LLM, thresholds)
│   │   └── searchQueries.ts      # Filtros de busca (cargo, remoto, idioma, período)
│   ├── cli/
│   │   └── login.ts              # Script npm run login para autenticar o perfil persistente
│   ├── browser/
│   │   ├── session.ts            # launchPersistentContext(channel: 'chrome') + lock + health check
│   │   └── humanize.ts           # Delays aleatórios, scroll e digitação gradual
│   ├── collector/
│   │   └── linkedinCollector.ts  # Paginação limitada (MAX_PAGES_PER_QUERY / MAX_JOBS_PER_RUN)
│   ├── matcher/
│   │   ├── prompt.ts             # Prompt de avaliação estruturada contra profile.json
│   │   └── matchService.ts       # Chamada à LLM (máx. 1 retry) + validação Zod
│   ├── applier/
│   │   ├── formMapper.ts         # Leitura dos campos do modal + opções + flag isRequired
│   │   ├── answerResolver.ts     # Precedência: prefilled -> profile_rule -> llm_derived -> unmapped
│   │   └── easyApplyRunner.ts    # Loop do modal, checagem de cota por envio, dry-run e confirmação
│   ├── db/
│   │   ├── schema.sql            # DDL das tabelas, triggers e índices SQLite
│   │   ├── client.ts             # Conexão singleton e bootstrap do schema
│   │   └── jobRepository.ts      # Deduplicação, transições de status e cota móvel 24h
│   └── index.ts                  # Orquestrador CLI (run:auto, run:dry, retry:review) + SIGINT/SIGTERM
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 3. Fluxo dos Módulos (Pipeline)

### Setup único (`npm run login`)
Abre o Chrome real via `launchPersistentContext` em `profiles/linkedin-chromium/` na página de login do LinkedIn para autenticação manual única (incluindo 2FA). Ao detectar sessão ativa, fecha o navegador de forma limpa preservando cookies e armazenamento local.

### Execução principal (`npm run run:auto`, `npm run run:dry`, `npm run retry:review`)

1. **Bootstrap, Lock e Encerramento Gracioso (`index.ts`):** valida `.env` e `data/profile.json`, verifica se já existe uma execução ativa (evitando conflito de lock no perfil), cria registro em `runs` e registra handlers de `SIGINT`/`SIGTERM` + bloco `try/finally` para fechar o navegador e atualizar `runs.status` (`completed`, `interrupted` ou `failed`) em qualquer cenário.
2. **Sessão Persistente (`browser/session.ts`):** inicia o Chrome instalado (`channel: 'chrome'`) apontando para `profiles/linkedin-chromium/`. Valida sessão autenticada e ausência de CAPTCHA, checkpoint 2FA ou bloqueio HTTP 429; se detectar bloqueio, aborta imediatamente (`aborted_captcha` ou `aborted_rate_limit`).
3. **Coleta Limitada e Deduplicação (`collector/linkedinCollector.ts`):** no modo padrão, percorre `searchQueries` com filtro *Easy Apply* respeitando os tetos `MAX_PAGES_PER_QUERY` e `MAX_JOBS_PER_RUN`. Ignora `linkedin_job_id` já existentes, marca vagas encerradas ou já aplicadas manualmente como `expired` / `already_applied` e grava novas vagas como `discovered` (`discovered_run_id`). *(No modo `retry:review`, pula a coleta e carrega vagas `needs_review` ainda abertas.)*
4. **Triagem por Match (`matcher/matchService.ts`):** avalia vagas `discovered` contra `profile.json` com saída validada por Zod (máximo de 1 retry em falha de rede ou parse). Grava `match_score`, `matched_skills_json`, `missing_skills_json` e `match_reason`; vagas abaixo de `MATCH_THRESHOLD` viram `skipped_low_match`, as aprovadas viram `queued`.
5. **Envio com Cota por Vaga, Dry-Run e Confirmação (`applier/easyApplyRunner.ts`):** para cada vaga `queued`:
   - **Checagem de cota antes de cada envio:** consulta no SQLite quantas vagas têm `status = 'applied'` nas últimas 24 horas (`applied_at >= datetime('now', '-24 hours')`). Se atingir `MAX_DAILY_APPLIES`, encerra o lote imediatamente.
   - **Currículo inteligente:** se o modal já trouxer o currículo desejado pré-selecionado, mantém a seleção em vez de subir `data/resume.pdf` novamente (evitando estourar o limite de arquivos salvos do LinkedIn).
   - **Preenchimento seguro:** resolve cada campo via `answerResolver.ts`. Se houver campo obrigatório `unmapped`, fecha o modal sem enviar, tira screenshot, salva a pergunta + `options_json` em `application_answers` e marca a vaga como `needs_review`.
   - **Modo `--dry-run`:** percorre e preenche o modal até a etapa final sem clicar em *Submit*, registra log no terminal e mantém a vaga como `queued` (sem consumir cota).
   - **Confirmação pós-envio (`run:auto`):** após clicar em *Submit*, aguarda confirmação explícita (modal/toast de candidatura enviada ou badge *Applied* na página). Só então salva screenshot, `applied_at`, `applied_run_id` e muda status para `applied`. Em erro de validação ou timeout, salva screenshot + `last_error` e marca `failed`.

| Módulo | Entrada | Saída / Efeito |
| :--- | :--- | :--- |
| `cli/login` | `PROFILE_DIR` | Sessão autenticada salva em `profiles/linkedin-chromium/` |
| `browser/session` | `PROFILE_DIR` | `BrowserContext` (`channel: 'chrome'`) ou erro de bloqueio/auth |
| `collector` | `searchQueries[]`, limites do `.env` | Vagas novas (`discovered`), `already_applied` ou `expired` |
| `matcher` | `job.description`, `profile.json` | `score`, `matchedSkills`, `missingSkills`, `reason` -> `queued` ou `skipped_low_match` |
| `answerResolver` | `FormField[]`, `profile.json` | Resposta validada por precedência ou `UNMAPPED_REQUIRED_FIELD` |
| `easyApplyRunner` | `job`, `mode` (`auto` \| `dry`) | Confirmação de envio (`applied`), `needs_review` ou `failed` + screenshot |

---

## 4. Schema do SQLite (`src/db/schema.sql`)

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'dry', 'retry_review')),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('running', 'completed', 'aborted_captcha', 'aborted_rate_limit', 'aborted_selector_error', 'interrupted', 'failed')
  ),
  discovered_count INTEGER NOT NULL DEFAULT 0,
  applied_count INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  linkedin_job_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT,
  url TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'discovered' CHECK (
    status IN ('discovered', 'queued', 'skipped_low_match', 'applied', 'already_applied', 'expired', 'needs_review', 'failed')
  ),
  match_score INTEGER CHECK (match_score BETWEEN 0 AND 100),
  match_reason TEXT,
  matched_skills_json TEXT,
  missing_skills_json TEXT,
  screenshot_path TEXT,
  last_error TEXT,
  discovered_run_id INTEGER REFERENCES runs(id),
  applied_run_id INTEGER REFERENCES runs(id),
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS application_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  question_label TEXT NOT NULL,
  field_type TEXT NOT NULL,
  is_required INTEGER NOT NULL DEFAULT 1 CHECK (is_required IN (0, 1)),
  options_json TEXT,
  answer_value TEXT,
  source TEXT NOT NULL CHECK (source IN ('prefilled', 'profile_rule', 'llm_derived', 'unmapped')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (job_id, question_label)
);

CREATE TRIGGER IF NOT EXISTS trg_jobs_updated_at
AFTER UPDATE ON jobs
FOR EACH ROW
BEGIN
  UPDATE jobs SET updated_at = datetime('now') WHERE id = OLD.id;
END;

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_applied_at ON jobs(applied_at);
CREATE INDEX IF NOT EXISTS idx_answers_job_id ON application_answers(job_id);
CREATE INDEX IF NOT EXISTS idx_answers_unmapped ON application_answers(source) WHERE source = 'unmapped';
```

---

## 5. Contratos de Dados e Precedência do `answerResolver`

### Variáveis de Ambiente (`.env.example`)

```env
LLM_API_KEY=
LLM_MODEL=gemini-2.5-flash
MATCH_THRESHOLD=80
MAX_DAILY_APPLIES=20
MAX_JOBS_PER_RUN=40
MAX_PAGES_PER_QUERY=3
MAX_CONSECUTIVE_SELECTOR_ERRORS=3
```

### Perfil Base (`data/profile.json`)

```json
{
  "fullName": "Seu Nome",
  "email": "seu@email.com",
  "phoneCountryCode": "+55",
  "phoneNumber": "62999999999",
  "city": "Trindade",
  "state": "Goiás",
  "country": "Brasil",
  "linkedinUrl": "https://www.linkedin.com/in/seu-perfil",
  "githubUrl": "https://github.com/seu-usuario",
  "targetRoles": ["Backend Developer", "Full-Stack Developer", ".NET Developer"],
  "totalExperienceYears": 4,
  "educationLevel": "Ensino Superior Completo",
  "experienceYearsBySkill": {
    "C#": 4,
    ".NET": 4,
    "SQL Server": 5,
    "Node.js": 3,
    "TypeScript": 2,
    "React": 3,
    "Playwright": 3
  },
  "compensation": {
    "monthlyBRL": 12000,
    "contractTypes": ["CLT", "PJ"]
  },
  "noticePeriodDays": 0,
  "workAuthorization": {
    "brazil": true,
    "requiresSponsorship": false
  },
  "englishLevel": "Intermediate",
  "fixedAnswers": {
    "availability": "Imediata",
    "remotePreference": "Sim"
  }
}
```

### Precedência do `answerResolver.ts` (Política Zero-Alucinação)

1. **`prefilled`:** se o LinkedIn já preencheu o campo com valor válido (ex.: e-mail, telefone ou currículo padrão), mantém sem sobrescrever.
2. **`profile_rule`:** mapeamento determinístico a partir de `profile.json` (anos por skill, pretensão numérica pura, cidade/estado, links, autorização de trabalho, `fixedAnswers`).
3. **`llm_derived` (estritamente restrito):** acionado apenas para escolher entre opções fechadas existentes no DOM (`options_json` de `<select>`/`radio`) ou converter/formatar um fato já presente em `profile.json` (ex.: salário mensal para anual). A saída deve respeitar o schema Zod abaixo e corresponder exatamente a uma opção válida quando o campo for fechado.
4. **`unmapped` (fallback seguro):** se `answer === null` ou `confidence === 'low'`, o campo **nunca** é preenchido com dados inventados. Se `isRequired === true`, aborta o envio e marca a vaga como `needs_review`; se opcional, apenas pula o campo.

### Schemas Zod (`matcher` e `answerResolver`)

```ts
export const MatchResultSchema = z.object({
  score: z.number().int().min(0).max(100),
  matchedSkills: z.array(z.string()),
  missingSkills: z.array(z.string()),
  reason: z.string().max(300),
});

export const AnswerResultSchema = z.object({
  answer: z.string().nullable(),
  confidence: z.enum(['high', 'low']),
  reason: z.string().max(200),
});
```

---

## 6. Segurança, Circuit Breakers e Limites

- **Cota móvel de 24h checada por envio:** `MAX_DAILY_APPLIES` (padrão `20`) é verificado antes de cada vaga no loop de envio via `applied_at >= datetime('now', '-24 hours')`, eliminando estouro de lote e distorção de fuso UTC/BRT.
- **Cadência humana:** pausa aleatória de `1.5s` a `4.5s` entre campos e de `15s` a `45s` entre vagas consecutivas.
- **Circuit breakers automáticos:** encerra o run imediatamente em caso de login expirado, 2FA/CAPTCHA (`aborted_captcha`), HTTP 429 ou bloqueio de candidaturas (`aborted_rate_limit`), ou `MAX_CONSECUTIVE_SELECTOR_ERRORS` falhas seguidas de seletor DOM (`aborted_selector_error`).
- **Aviso de plataforma:** automação de conta viola os Termos de Uso do LinkedIn e pode resultar em restrição temporária; o uso de `channel: 'chrome'`, sessão persistente, modo *headed* e volume baixo reduz sinais anômalos, mas não elimina o risco.

---

## 7. Critérios de Aceite do MVP

- [ ] `npm run login` abre o Chrome persistente, permite login manual único e mantém a sessão válida nas execuções seguintes.
- [ ] `npm run run:dry` coleta vagas respeitando `MAX_JOBS_PER_RUN`/`MAX_PAGES_PER_QUERY`, calcula score, preenche o modal e encerra sem clicar em *Submit* nem consumir cota.
- [ ] `npm run run:auto` só grava `applied` após detectar confirmação explícita pós-envio, respeita `MAX_DAILY_APPLIES` na janela móvel de 24h e reaproveita o currículo já selecionado no modal quando aplicável.
- [ ] Perguntas obrigatórias fora de `profile.json` ou com `confidence: 'low'` abortam o envio sem submeter dados inventados, salvam screenshot + `options_json` em `application_answers` e marcam `needs_review`; `npm run retry:review` reavalia essas vagas após atualizar `profile.json`.
- [ ] Interromper o processo com `Ctrl+C` fecha o navegador sem corromper o perfil persistente e atualiza `runs.status` para `interrupted`.
