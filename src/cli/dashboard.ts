import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { exec } from 'node:child_process';
import {
  FollowUpStatus,
  JobRepository
} from '../db/jobRepository.js';

const PORT = Number(process.env.DASHBOARD_PORT || 3333);
const VALID_FOLLOW_UP: Set<FollowUpStatus> = new Set([
  'watching',
  'email_received',
  'interview',
  'offer',
  'rejected',
  'archived'
]);

const repo = new JobRepository();

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function renderHtml(): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AutoApply — Painel de Vagas em Observação</title>
  <style>
    :root {
      --bg: #0f172a;
      --surface: #1e293b;
      --surface-hover: #263449;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --green: #22c55e;
      --amber: #f59e0b;
      --purple: #a855f7;
      --red: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      background: #0b1120;
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      position: sticky;
      top: 0;
      z-index: 20;
    }
    header h1 {
      margin: 0;
      font-size: 1.25rem;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .subtitle {
      color: var(--muted);
      font-size: 0.85rem;
    }
    .container {
      max-width: 1400px;
      margin: 0 auto;
      padding: 20px 24px;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      cursor: pointer;
      transition: border-color 0.15s, transform 0.15s;
    }
    .stat-card:hover {
      border-color: var(--accent);
      transform: translateY(-1px);
    }
    .stat-label {
      color: var(--muted);
      font-size: 0.8rem;
      margin-bottom: 4px;
    }
    .stat-value {
      font-size: 1.6rem;
      font-weight: 700;
    }
    .filters-bar {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      margin-bottom: 20px;
    }
    .search-input {
      flex: 1 1 300px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 0.92rem;
    }
    .select-input {
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 0.9rem;
    }
    .btn {
      background: var(--accent);
      color: #082f49;
      border: none;
      padding: 9px 14px;
      border-radius: 8px;
      font-weight: 600;
      font-size: 0.88rem;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .btn:hover { opacity: 0.92; }
    .btn-secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .btn-secondary:hover { background: var(--surface-hover); }
    .layout {
      display: grid;
      grid-template-columns: 440px 1fr;
      gap: 20px;
      align-items: start;
    }
    @media (max-width: 980px) {
      .layout { grid-template-columns: 1fr; }
    }
    .job-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-height: calc(100vh - 250px);
      overflow-y: auto;
      padding-right: 4px;
    }
    .job-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .job-card:hover { background: var(--surface-hover); }
    .job-card.active {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px var(--accent);
    }
    .job-card-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
      margin-bottom: 6px;
    }
    .job-title {
      font-weight: 600;
      font-size: 0.98rem;
      margin: 0;
      color: var(--text);
    }
    .job-company {
      color: var(--accent);
      font-weight: 500;
      font-size: 0.88rem;
      margin-bottom: 6px;
    }
    .job-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      font-size: 0.78rem;
      color: var(--muted);
    }
    .badge {
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .badge-score { background: rgba(34, 197, 94, 0.15); color: #4ade80; }
    .badge-watching { background: rgba(56, 189, 248, 0.15); color: #38bdf8; }
    .badge-email_received { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
    .badge-interview { background: rgba(168, 85, 247, 0.2); color: #c084fc; }
    .badge-offer { background: rgba(34, 197, 94, 0.25); color: #4ade80; }
    .badge-rejected { background: rgba(239, 68, 68, 0.2); color: #f87171; }
    .badge-archived { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
    .badge-ats-greenhouse { background: rgba(34, 197, 94, 0.18); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.35); }
    .badge-ats-lever { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }
    .badge-ats-inhire { background: rgba(217, 70, 239, 0.2); color: #f0abfc; border: 1px solid rgba(217, 70, 239, 0.4); }
    .badge-ats-gupy { background: rgba(99, 102, 241, 0.22); color: #a5b4fc; border: 1px solid rgba(99, 102, 241, 0.4); }
    .badge-ats-ashby { background: rgba(168, 85, 247, 0.2); color: #d8b4fe; border: 1px solid rgba(168, 85, 247, 0.35); }
    .badge-ats-workday { background: rgba(245, 158, 11, 0.18); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.35); }
    .badge-ats-smartrecruiters { background: rgba(20, 184, 166, 0.18); color: #5eead4; border: 1px solid rgba(20, 184, 166, 0.35); }
    .badge-ats-other { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.3); }
    .badge-source { background: rgba(14, 165, 233, 0.14); color: #bae6fd; border: 1px solid rgba(14, 165, 233, 0.3); }
    .error-banner {
      background: rgba(245, 158, 11, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.4);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 16px;
      font-size: 0.86rem;
      color: #fde68a;
    }
    .external-banner {
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.12), rgba(168, 85, 247, 0.12));
      border: 1px solid rgba(56, 189, 248, 0.35);
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 18px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .btn-green {
      background: var(--green);
      color: #052e16;
    }
    .btn-danger {
      background: rgba(239, 68, 68, 0.18);
      color: #fca5a5;
      border: 1px solid rgba(239, 68, 68, 0.35);
    }
    .btn-danger:hover { background: rgba(239, 68, 68, 0.28); }
    .detail-pane {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 22px;
      position: sticky;
      top: 84px;
      max-height: calc(100vh - 104px);
      overflow-y: auto;
    }
    .detail-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 18px;
    }
    .detail-title {
      margin: 0 0 6px 0;
      font-size: 1.35rem;
    }
    .detail-company {
      font-size: 1rem;
      color: var(--accent);
      font-weight: 600;
    }
    .followup-box {
      background: #131c31;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 20px;
    }
    .followup-box h3 {
      margin: 0 0 12px 0;
      font-size: 0.95rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .followup-controls {
      display: grid;
      grid-template-columns: 240px 1fr auto;
      gap: 10px;
      align-items: start;
    }
    @media (max-width: 720px) {
      .followup-controls { grid-template-columns: 1fr; }
    }
    textarea.notes-input {
      width: 100%;
      min-height: 64px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px;
      border-radius: 8px;
      font-family: inherit;
      font-size: 0.88rem;
      resize: vertical;
    }
    .section-title {
      font-size: 0.95rem;
      font-weight: 600;
      margin: 20px 0 10px 0;
      color: var(--text);
      border-bottom: 1px solid var(--border);
      padding-bottom: 6px;
    }
    .skills-wrap {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .skill-pill {
      padding: 3px 10px;
      border-radius: 6px;
      font-size: 0.78rem;
      font-weight: 500;
    }
    .skill-match { background: rgba(34, 197, 94, 0.15); color: #86efac; }
    .skill-missing { background: rgba(245, 158, 11, 0.15); color: #fcd34d; }
    table.answers-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.86rem;
    }
    table.answers-table th, table.answers-table td {
      border-bottom: 1px solid var(--border);
      padding: 8px 10px;
      text-align: left;
      vertical-align: top;
    }
    table.answers-table th {
      color: var(--muted);
      font-weight: 600;
      background: rgba(15, 23, 42, 0.5);
    }
    .description-box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
      white-space: pre-wrap;
      font-size: 0.88rem;
      color: #cbd5e1;
      max-height: 360px;
      overflow-y: auto;
    }
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: var(--green);
      color: #052e16;
      padding: 10px 16px;
      border-radius: 8px;
      font-weight: 600;
      font-size: 0.88rem;
      display: none;
      z-index: 100;
    }
    .empty-state {
      color: var(--muted);
      text-align: center;
      padding: 40px 20px;
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>📋 AutoApply — Vagas em Observação</h1>
      <div class="subtitle">Consulte rapidamente vagas enviadas, respostas de formulário e registre retornos recebidos por e-mail</div>
    </div>
    <div style="display:flex; gap:10px; align-items:center;">
      <button class="btn btn-secondary" onclick="loadJobs()">🔄 Atualizar Dados</button>
    </div>
  </header>

  <div class="container">
    <div class="stats-grid" id="statsGrid"></div>

    <div class="filters-bar">
      <input
        type="text"
        id="searchInput"
        class="search-input"
        placeholder="🔎 Buscar por empresa (ex: Jobgether, CI&T, TCS), cargo, tecnologia ou palavra do e-mail..."
        oninput="renderList()"
      />
      <select id="statusFilter" class="select-input" onchange="renderList()">
        <option value="applied" selected>✅ Somente Enviadas (applied)</option>
        <option value="RADAR_EXTERNAL">🌐 Radar Externas (Prontas p/ Aplicar)</option>
        <option value="needs_review">⚠️ Precisa de Revisão (needs_review)</option>
        <option value="queued">⏳ Na Fila (queued)</option>
        <option value="skipped_low_match">⏭️ Ignoradas Score Baixo</option>
        <option value="ALL">📂 Todos os Status da Automação</option>
      </select>
      <select id="applyTypeFilter" class="select-input" onchange="renderList()">
        <option value="ALL" selected>🔀 Tipo: Todos</option>
        <option value="easy_apply">⚡ LinkedIn Easy Apply</option>
        <option value="external">🌐 Candidatura Externa</option>
      </select>
      <select id="sourceFilter" class="select-input" onchange="renderList()">
        <option value="ALL" selected>📡 Fonte: Todas</option>
        <option value="linkedin">💼 LinkedIn</option>
        <option value="gupy">🔷 Gupy</option>
        <option value="programathor">⚡ Programathor</option>
        <option value="himalayas">🏔️ Himalayas</option>
        <option value="jobicy">🌍 Jobicy</option>
        <option value="remotive">🌐 Remotive</option>
        <option value="github_vagas">🐙 GitHub Vagas</option>
      </select>
      <select id="atsFilter" class="select-input" onchange="renderList()">
        <option value="ALL" selected>🏷️ ATS: Todas</option>
        <option value="greenhouse">🌱 Greenhouse</option>
        <option value="lever">⚙️ Lever</option>
        <option value="inhire">🟣 InHire</option>
        <option value="gupy">🔷 Gupy</option>
        <option value="ashby">🧩 Ashby</option>
        <option value="workday">🏢 Workday</option>
        <option value="smartrecruiters">🔹 SmartRecruiters</option>
        <option value="other">🔗 Outros Portais</option>
      </select>
      <select id="followUpFilter" class="select-input" onchange="renderList()">
        <option value="ALL" selected>📌 Todos os Acompanhamentos</option>
        <option value="watching">👀 Em observação</option>
        <option value="email_received">📩 Recebi e-mail / Contato</option>
        <option value="interview">🎯 Entrevista / Teste</option>
        <option value="offer">🏆 Proposta</option>
        <option value="rejected">❌ Sem avanço / Rejeitado</option>
        <option value="archived">📦 Arquivado</option>
      </select>
    </div>

    <div class="layout">
      <div class="job-list" id="jobList"></div>
      <div class="detail-pane" id="detailPane">
        <div class="empty-state">Selecione uma vaga à esquerda para visualizar todos os detalhes.</div>
      </div>
    </div>
  </div>

  <div class="toast" id="toast">Salvo com sucesso!</div>

  <script>
    const FOLLOW_UP_LABELS = {
      watching: '👀 Em observação',
      email_received: '📩 Recebi e-mail / Contato',
      interview: '🎯 Entrevista / Teste',
      offer: '🏆 Proposta',
      rejected: '❌ Sem avanço',
      archived: '📦 Arquivado'
    };

    const STATUS_LABELS = {
      applied: 'Enviada',
      already_applied: 'Já enviada antes',
      needs_review: 'Revisão manual',
      queued: 'Na fila',
      discovered: 'Descoberta',
      skipped_low_match: 'Score baixo',
      expired: 'Expirada',
      failed: 'Falhou'
    };

    const ATS_LABELS = {
      greenhouse: '🌱 Greenhouse',
      lever: '⚙️ Lever',
      inhire: '🟣 InHire',
      gupy: '🔷 Gupy',
      ashby: '🧩 Ashby',
      workday: '🏢 Workday',
      smartrecruiters: '🔹 SmartRecruiters',
      other: '🔗 Portal Externo'
    };

    const SOURCE_LABELS = {
      linkedin: '💼 LinkedIn',
      gupy: '🔷 Gupy',
      programathor: '⚡ Programathor',
      himalayas: '🏔️ Himalayas',
      jobicy: '🌍 Jobicy',
      remotive: '🌐 Remotive',
      github_vagas: '🐙 GitHub Vagas'
    };

    let allJobs = [];
    let selectedJobId = null;

    function escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function formatDate(isoStr) {
      if (!isoStr) return '—';
      const normalized = isoStr.includes('T') ? isoStr : isoStr.replace(' ', 'T') + 'Z';
      const d = new Date(normalized);
      if (isNaN(d.getTime())) return isoStr;
      return d.toLocaleString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    }

    function parseJsonArray(jsonStr) {
      if (!jsonStr) return [];
      try {
        const parsed = JSON.parse(jsonStr);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }

    async function loadJobs() {
      const res = await fetch('/api/jobs');
      const data = await res.json();
      allJobs = data.jobs || [];
      renderStats();
      renderList();
    }

    function setQuickFilter(status, followUp, applyType = 'ALL', ats = 'ALL', source = 'ALL') {
      document.getElementById('statusFilter').value = status;
      document.getElementById('followUpFilter').value = followUp;
      document.getElementById('applyTypeFilter').value = applyType;
      document.getElementById('sourceFilter').value = source;
      document.getElementById('atsFilter').value = ats;
      renderList();
    }

    function renderStats() {
      const applied = allJobs.filter(j => j.status === 'applied');
      const radarExternal = allJobs.filter(j => j.status === 'queued' && j.apply_type === 'external');
      const counts = {
        totalApplied: applied.length,
        radarExternal: radarExternal.length,
        watching: applied.filter(j => j.follow_up_status === 'watching').length,
        email_received: applied.filter(j => j.follow_up_status === 'email_received').length,
        interview: applied.filter(j => j.follow_up_status === 'interview').length,
        needsReview: allJobs.filter(j => j.status === 'needs_review').length
      };

      document.getElementById('statsGrid').innerHTML = \`
        <div class="stat-card" onclick="setQuickFilter('applied', 'ALL', 'ALL', 'ALL')">
          <div class="stat-label">✅ Total Enviadas</div>
          <div class="stat-value" style="color: var(--green)">\${counts.totalApplied}</div>
        </div>
        <div class="stat-card" onclick="setQuickFilter('RADAR_EXTERNAL', 'ALL', 'external', 'ALL')">
          <div class="stat-label">🌐 Radar Externas (Prontas)</div>
          <div class="stat-value" style="color: #38bdf8">\${counts.radarExternal}</div>
        </div>
        <div class="stat-card" onclick="setQuickFilter('applied', 'watching', 'ALL', 'ALL')">
          <div class="stat-label">👀 Em Observação</div>
          <div class="stat-value" style="color: var(--accent)">\${counts.watching}</div>
        </div>
        <div class="stat-card" onclick="setQuickFilter('applied', 'email_received', 'ALL', 'ALL')">
          <div class="stat-label">📩 Recebi E-mail / Contato</div>
          <div class="stat-value" style="color: var(--amber)">\${counts.email_received}</div>
        </div>
        <div class="stat-card" onclick="setQuickFilter('applied', 'interview', 'ALL', 'ALL')">
          <div class="stat-label">🎯 Entrevista / Teste</div>
          <div class="stat-value" style="color: var(--purple)">\${counts.interview}</div>
        </div>
        <div class="stat-card" onclick="setQuickFilter('needs_review', 'ALL', 'ALL', 'ALL')">
          <div class="stat-label">⚠️ Revisão Pendente</div>
          <div class="stat-value">\${counts.needsReview}</div>
        </div>
      \`;
    }

    function getFilteredJobs() {
      const q = document.getElementById('searchInput').value.trim().toLowerCase();
      const statusFilter = document.getElementById('statusFilter').value;
      const applyTypeFilter = document.getElementById('applyTypeFilter').value;
      const sourceFilter = document.getElementById('sourceFilter').value;
      const atsFilter = document.getElementById('atsFilter').value;
      const followUpFilter = document.getElementById('followUpFilter').value;

      return allJobs.filter(job => {
        const jobApplyType = job.apply_type || 'easy_apply';
        const jobSource = job.source || 'linkedin';
        if (statusFilter === 'RADAR_EXTERNAL') {
          if (job.status !== 'queued' || jobApplyType !== 'external') return false;
        } else if (statusFilter !== 'ALL' && job.status !== statusFilter) {
          return false;
        }
        if (applyTypeFilter !== 'ALL' && jobApplyType !== applyTypeFilter) return false;
        if (sourceFilter !== 'ALL' && jobSource !== sourceFilter) return false;
        if (atsFilter !== 'ALL' && (job.ats_platform || 'other') !== atsFilter) return false;
        if (followUpFilter !== 'ALL' && job.follow_up_status !== followUpFilter) return false;
        if (!q) return true;
        const haystack = [
          job.title,
          job.company,
          job.location,
          job.description,
          job.follow_up_notes,
          job.ats_platform,
          job.source,
          job.external_apply_url,
          job.linkedin_job_id
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
      });
    }

    function renderList() {
      const filtered = getFilteredJobs();
      const listEl = document.getElementById('jobList');

      if (filtered.length === 0) {
        listEl.innerHTML = '<div class="empty-state">Nenhuma vaga encontrada com os filtros atuais.</div>';
        document.getElementById('detailPane').innerHTML = '<div class="empty-state">Nenhuma vaga selecionada.</div>';
        return;
      }

      if (!selectedJobId || !filtered.some(j => j.id === selectedJobId)) {
        selectedJobId = filtered[0].id;
      }

      listEl.innerHTML = filtered.map(job => {
        const activeClass = job.id === selectedJobId ? 'active' : '';
        const fuLabel = FOLLOW_UP_LABELS[job.follow_up_status] || job.follow_up_status;
        const hasNotes = job.follow_up_notes && job.follow_up_notes.trim().length > 0;
        const isExternal = job.apply_type === 'external';
        const jobSource = job.source || 'linkedin';
        const atsKey = job.ats_platform || 'other';
        const atsBadge = isExternal
          ? \`<span class="badge badge-ats-\${escapeHtml(atsKey)}">\${escapeHtml(ATS_LABELS[atsKey] || '🔗 Externa')}</span>\`
          : '';
        const sourceBadge = jobSource !== 'linkedin'
          ? \`<span class="badge badge-source">\${escapeHtml(SOURCE_LABELS[jobSource] || jobSource)}</span>\`
          : '';
        return \`
          <div class="job-card \${activeClass}" onclick="selectJob(\${job.id})">
            <div class="job-card-header">
              <h4 class="job-title">\${escapeHtml(job.title)}</h4>
              \${job.match_score !== null ? \`<span class="badge badge-score">\${job.match_score}%</span>\` : ''}
            </div>
            <div class="job-company">\${escapeHtml(job.company)} \${job.location ? '• ' + escapeHtml(job.location) : ''}</div>
            <div class="job-meta">
              \${sourceBadge}
              \${atsBadge}
              \${job.status === 'applied' ? \`<span class="badge badge-\${job.follow_up_status}">\${escapeHtml(fuLabel)}</span>\` : \`<span class="badge" style="background:rgba(148,163,184,0.15);color:#cbd5e1;">\${escapeHtml(STATUS_LABELS[job.status] || job.status)}</span>\`}
              <span>🕒 \${formatDate(job.applied_at || job.discovered_at)}</span>
              \${hasNotes ? '<span title="Possui anotação">📝 Nota</span>' : ''}
            </div>
          </div>
        \`;
      }).join('');

      renderDetail();
    }

    function selectJob(id) {
      selectedJobId = id;
      renderList();
    }

    function renderDetail() {
      const job = allJobs.find(j => j.id === selectedJobId);
      const pane = document.getElementById('detailPane');
      if (!job) {
        pane.innerHTML = '<div class="empty-state">Selecione uma vaga à esquerda.</div>';
        return;
      }

      const matchedSkills = parseJsonArray(job.matched_skills_json);
      const missingSkills = parseJsonArray(job.missing_skills_json);

      const answersRows = (job.answers || []).map(a => \`
        <tr>
          <td><strong>\${escapeHtml(a.question_label)}</strong></td>
          <td style="color: var(--accent); font-weight: 600;">\${escapeHtml(a.answer_value ?? '—')}</td>
          <td>\${escapeHtml(a.field_type)}</td>
          <td><span class="badge" style="background:#1e293b; border:1px solid var(--border);">\${escapeHtml(a.source)}</span></td>
        </tr>
      \`).join('');

      const isExternal = job.apply_type === 'external';
      const jobSource = job.source || 'linkedin';
      const sourceLabel = SOURCE_LABELS[jobSource] || jobSource;
      const atsKey = job.ats_platform || 'other';
      const atsLabel = ATS_LABELS[atsKey] || '🔗 Portal Externo';
      const primaryApplyUrl = (isExternal && job.external_apply_url) ? job.external_apply_url : job.url;
      const showSecondaryLink = !(isExternal && job.external_apply_url && job.external_apply_url === job.url);

      pane.innerHTML = \`
        <div class="detail-header">
          <div>
            <h2 class="detail-title">\${escapeHtml(job.title)}</h2>
            <div class="detail-company">\${escapeHtml(job.company)} \${job.location ? ' — ' + escapeHtml(job.location) : ''}</div>
            <div style="font-size:0.82rem; color: var(--muted); margin-top:6px; display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
              <span>ID: <code>\${escapeHtml(job.linkedin_job_id)}</code></span>
              <span>• Status: <strong>\${escapeHtml(STATUS_LABELS[job.status] || job.status)}</strong></span>
              <span class="badge badge-source">\${escapeHtml(sourceLabel)}</span>
              \${isExternal ? \`<span class="badge badge-ats-\${escapeHtml(atsKey)}">\${escapeHtml(atsLabel)}</span>\` : '<span class="badge" style="background:rgba(56,189,248,0.12);color:#7dd3fc;">⚡ Easy Apply</span>'}
              <span>• \${job.applied_at ? 'Enviada em: <strong>' + formatDate(job.applied_at) + '</strong>' : 'Descoberta em: <strong>' + formatDate(job.discovered_at) + '</strong>'}</span>
            </div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            \${isExternal && job.external_apply_url ? \`<a class="btn" href="\${escapeHtml(job.external_apply_url)}" target="_blank" rel="noopener noreferrer">🌐 Abrir Portal Externo</a>\` : ''}
            \${showSecondaryLink ? \`<a class="btn \${isExternal && job.external_apply_url ? 'btn-secondary' : ''}" href="\${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer">\${jobSource === 'linkedin' ? '🔗 Abrir no LinkedIn' : '🔗 Abrir Anúncio'}</a>\` : ''}
            \${job.screenshot_path ? \`<a class="btn btn-secondary" href="/screenshot?path=\${encodeURIComponent(job.screenshot_path)}" target="_blank">🖼️ Ver Print</a>\` : ''}
          </div>
        </div>

        \${job.last_error && (job.status === 'needs_review' || job.status === 'failed') ? \`
          <div class="error-banner">
            <strong>⚠️ Motivo da parada / revisão:</strong> \${escapeHtml(job.last_error)}
          </div>
        \` : ''}

        \${isExternal && (job.status === 'queued' || job.status === 'needs_review') ? \`
          <div class="external-banner">
            <div>
              <strong style="font-size:0.95rem;">🌐 Vaga Externa (\${escapeHtml(sourceLabel)} • \${escapeHtml(atsLabel)})</strong>
              <div style="font-size:0.82rem; color:var(--muted);">Abra o portal para concluir a candidatura em 1 clique e depois marque como enviada para acompanhar retornos.</div>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <a class="btn" href="\${escapeHtml(primaryApplyUrl)}" target="_blank" rel="noopener noreferrer">🚀 Ir para Candidatura</a>
              <button class="btn btn-green" onclick="markManualApplied(\${job.id})">✅ Já Apliquei</button>
              <button class="btn btn-danger" onclick="dismissExternal(\${job.id})">🗑️ Descartar</button>
            </div>
          </div>
        \` : ''}

        <div class="followup-box">
          <h3>
            <span>📌 Acompanhamento Pós-Candidatura (E-mail / Retorno)</span>
            \${job.follow_up_updated_at ? \`<span style="font-size:0.75rem; color:var(--muted); font-weight:normal;">Atualizado em \${formatDate(job.follow_up_updated_at)}</span>\` : ''}
          </h3>
          <div class="followup-controls">
            <select id="detailFollowUpStatus" class="select-input" style="width:100%;">
              \${Object.entries(FOLLOW_UP_LABELS).map(([val, label]) => \`
                <option value="\${val}" \${job.follow_up_status === val ? 'selected' : ''}>\${label}</option>
              \`).join('')}
            </select>
            <textarea
              id="detailFollowUpNotes"
              class="notes-input"
              placeholder="Anote aqui se chegou e-mail, nome do recrutador, link de teste técnico ou data da entrevista..."
            >\${escapeHtml(job.follow_up_notes || '')}</textarea>
            <button class="btn" onclick="saveFollowUp(\${job.id})">💾 Salvar</button>
          </div>
        </div>

        <div class="section-title">🤖 Avaliação de Compatibilidade (Match Score: \${job.match_score ?? '—'}%)</div>
        <div style="font-size: 0.9rem; color: #e2e8f0; margin-bottom: 10px;">
          \${escapeHtml(job.match_reason || 'Sem justificativa registrada.')}
        </div>
        \${matchedSkills.length > 0 ? \`
          <div style="font-size:0.8rem; color:var(--muted); margin-top:8px;">Skills Compatíveis:</div>
          <div class="skills-wrap">
            \${matchedSkills.map(s => \`<span class="skill-pill skill-match">✓ \${escapeHtml(s)}</span>\`).join('')}
          </div>
        \` : ''}
        \${missingSkills.length > 0 ? \`
          <div style="font-size:0.8rem; color:var(--muted); margin-top:8px;">Skills Faltantes / Atenção:</div>
          <div class="skills-wrap">
            \${missingSkills.map(s => \`<span class="skill-pill skill-missing">! \${escapeHtml(s)}</span>\`).join('')}
          </div>
        \` : ''}

        <div class="section-title">📝 Respostas Enviadas no Formulário Easy Apply (\${(job.answers || []).length})</div>
        \${(job.answers || []).length > 0 ? \`
          <table class="answers-table">
            <thead>
              <tr>
                <th>Pergunta do Formulário</th>
                <th>Resposta Preenchida</th>
                <th>Tipo</th>
                <th>Origem</th>
              </tr>
            </thead>
            <tbody>\${answersRows}</tbody>
          </table>
        \` : '<div style="color:var(--muted); font-size:0.88rem;">Nenhuma pergunta extra registrada para esta candidatura (envio direto ou currículo padrão).</div>'}

        <div class="section-title">📄 Descrição Completa da Vaga Salva no Banco</div>
        <div class="description-box">\${escapeHtml(job.description)}</div>
      \`;
    }

    function showToast(msg) {
      const toast = document.getElementById('toast');
      toast.textContent = msg;
      toast.style.display = 'block';
      setTimeout(() => { toast.style.display = 'none'; }, 2200);
    }

    async function saveFollowUp(jobId) {
      const follow_up_status = document.getElementById('detailFollowUpStatus').value;
      const follow_up_notes = document.getElementById('detailFollowUpNotes').value;

      const res = await fetch(\`/api/jobs/\${jobId}/follow-up\`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ follow_up_status, follow_up_notes })
      });

      if (res.ok) {
        showToast('Salvo com sucesso!');
        await loadJobs();
      } else {
        alert('Erro ao salvar acompanhamento.');
      }
    }

    async function markManualApplied(jobId) {
      const res = await fetch(\`/api/jobs/\${jobId}/mark-applied\`, { method: 'POST' });
      if (res.ok) {
        showToast('✅ Marcada como aplicada (Em observação)!');
        await loadJobs();
      } else {
        alert('Erro ao marcar vaga como aplicada.');
      }
    }

    async function dismissExternal(jobId) {
      const res = await fetch(\`/api/jobs/\${jobId}/dismiss\`, { method: 'POST' });
      if (res.ok) {
        showToast('🗑️ Vaga descartada do radar.');
        await loadJobs();
      } else {
        alert('Erro ao descartar vaga.');
      }
    }

    loadJobs();
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      const jobs = repo.listDashboardJobs();
      sendJson(res, 200, { jobs });
      return;
    }

    const followUpMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/follow-up$/);
    if (req.method === 'POST' && followUpMatch) {
      const jobId = Number(followUpMatch[1]);
      const raw = await readBody(req);
      const body = JSON.parse(raw) as {
        follow_up_status?: FollowUpStatus;
        follow_up_notes?: string | null;
      };

      const status = body.follow_up_status;
      if (!status || !VALID_FOLLOW_UP.has(status)) {
        sendJson(res, 400, { error: 'Status de acompanhamento inválido.' });
        return;
      }

      const notes =
        typeof body.follow_up_notes === 'string' && body.follow_up_notes.trim().length > 0
          ? body.follow_up_notes.trim()
          : null;

      repo.updateFollowUp(jobId, status, notes);
      sendJson(res, 200, { ok: true });
      return;
    }

    const markAppliedMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/mark-applied$/);
    if (req.method === 'POST' && markAppliedMatch) {
      const jobId = Number(markAppliedMatch[1]);
      repo.markManualApplied(jobId);
      sendJson(res, 200, { ok: true });
      return;
    }

    const dismissMatch = url.pathname.match(/^\/api\/jobs\/(\d+)\/dismiss$/);
    if (req.method === 'POST' && dismissMatch) {
      const jobId = Number(dismissMatch[1]);
      repo.dismissExternalJob(jobId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/screenshot') {
      const relOrAbs = url.searchParams.get('path');
      if (!relOrAbs) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const rootDir = process.cwd();
      const targetPath = path.resolve(rootDir, relOrAbs);
      if (!targetPath.startsWith(rootDir) || !fs.existsSync(targetPath)) {
        res.writeHead(404);
        res.end('Screenshot not found');
        return;
      }
      const content = fs.readFileSync(targetPath);
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(content);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error('[dashboard] erro:', err);
    sendJson(res, 500, { error: 'Erro interno no servidor do dashboard.' });
  }
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n==================================================`);
  console.log(`📋 AutoApply Dashboard rodando em: ${url}`);
  console.log(`Pressione Ctrl+C para encerrar.`);
  console.log(`==================================================\n`);

  if (process.argv.includes('--open') && process.platform === 'win32') {
    exec(`start "" "${url}"`);
  }
});
