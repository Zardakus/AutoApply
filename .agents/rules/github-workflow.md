---
trigger: always_on
description: Política obrigatória de validação, commit e push no GitHub para toda alteração no projeto AutoApply
---

# Padrão Obrigatório de Validação e Git (GitHub: Zardakus/AutoApply)

Sempre que qualquer alteração for realizada no projeto `auto-apply-mvp`:

1. **Validação Obrigatória antes do Commit:**
   - Execute `npm run typecheck` (`tsc --noEmit`) e garanta que não há nenhum erro de compilação ou tipagem.
   - Verifique se nenhum dado sensível (`.env`, chaves de API em `.env.example`, `data/profile.json`, `data/*.pdf`, `profiles/`, `data/auto_apply.db`) está sendo incluído no stage do Git (`git status` / `git diff --staged`).

2. **Sincronização com Outros Agentes / Commits:**
   - Antes de commitar, verifique `git status` e `git log -n 3` (e `git pull --rebase origin main` se necessário) pois outro agente/LLM pode estar atuando simultaneamente no mesmo repositório.

3. **Commit e Push Automáticos:**
   - Após validar com sucesso, faça `git add` nos arquivos alterados, crie um commit descritivo em português e envie imediatamente para o repositório remoto (`git push origin main` em `https://github.com/Zardakus/AutoApply.git`).
