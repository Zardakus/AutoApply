import type { Locator } from 'playwright';

export type FieldType = 'text' | 'number' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'file';

export interface FormField {
  label: string;
  fieldType: FieldType;
  isRequired: boolean;
  currentValue: string | null;
  options?: string[];
  locator: Locator;
}

function cleanLinkedInLabel(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(
      (l) =>
        l &&
        !/^(required|obrigatório|\*)$/i.test(l) &&
        !/^\d+\s*\/\s*\d+$/.test(l) &&
        !/^(additional questions|perguntas adicionais)$/i.test(l)
    );

  if (lines.length === 0) return '';

  // O LinkedIn frequentemente duplica o texto em <span aria-hidden="true"> e <span class="visually-hidden">
  const first = lines[0].replace(/\s*(required|obrigatório)\s*$/i, '').trim();
  const half = Math.floor(first.length / 2);
  if (first.length >= 10 && first.slice(0, half).trim() === first.slice(half).trim()) {
    return first.slice(0, half).trim();
  }
  return first;
}

/**
 * Extrai o rótulo e a obrigatoriedade de um input/select/textarea diretamente no DOM
 * (sem timeout de Locator quando <label for="id"> não existe na interface SDUI).
 */
async function inspectInputDom(loc: Locator): Promise<{
  rawLabel: string;
  isRequiredAttr: boolean;
  tagName: string;
  rawType: string;
  isNumericInputMode: boolean;
}> {
  return loc.evaluate((el) => {
    const htmlEl = el as HTMLElement;
    const inputEl = el as HTMLInputElement;
    const tagName = el.tagName.toLowerCase();
    const rawType = (inputEl.getAttribute('type') ?? 'text').toLowerCase();
    const isNumericInputMode =
      inputEl.getAttribute('inputmode') === 'numeric' || rawType === 'number';

    let rawLabel = '';
    let labelClass = '';

    // 1. <label for="id">
    if (el.id) {
      const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id.replace(/"/g, '\\"');
      const forLabel = document.querySelector(`label[for="${esc}"]`) as HTMLElement | null;
      if (forLabel) {
        rawLabel = forLabel.innerText || forLabel.textContent || '';
        labelClass = forLabel.className || '';
      }
    }

    // 2. aria-labelledby
    if (!rawLabel.trim()) {
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || '')
          .filter(Boolean);
        rawLabel = parts.join(' ');
      }
    }

    // 3. Ancestral <label>
    if (!rawLabel.trim()) {
      const parentLabel = el.closest('label') as HTMLElement | null;
      if (parentLabel) {
        rawLabel = parentLabel.innerText || parentLabel.textContent || '';
        labelClass = parentLabel.className || '';
      }
    }

    // 4. aria-label
    if (!rawLabel.trim()) {
      rawLabel = el.getAttribute('aria-label') ?? '';
    }

    // 5. Interface SDUI: rótulo em <label>, <p> ou <span> irmão/ancestral imediato do campo
    if (!rawLabel.trim()) {
      let curr: HTMLElement | null = htmlEl.parentElement;
      for (let depth = 0; depth < 4 && curr; depth++) {
        if (curr.tagName === 'DIALOG' || curr.getAttribute('role') === 'dialog') break;
        const candidates = curr.querySelectorAll('label, legend, p, span');
        for (const c of Array.from(candidates)) {
          if (c.contains(el)) continue;
          const text = ((c as HTMLElement).innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
          if (
            text &&
            text.length >= 2 &&
            text.length <= 220 &&
            !/^\d+\s*\/\s*\d+$/.test(text) &&
            !/^(additional questions|perguntas adicionais)$/i.test(text) &&
            !/^(este campo [ée] obrigat[óo]rio|this field is required|campo obrigat[óo]rio|selecione uma op[çc][ãa]o|please make a selection)$/i.test(
              text
            )
          ) {
            rawLabel = text;
            break;
          }
        }
        if (rawLabel.trim()) break;
        curr = curr.parentElement;
      }
    }

    // 6. Placeholder (ou primeira <option> placeholder de <select>, ex.: "Mês" / "Ano")
    if (!rawLabel.trim()) {
      rawLabel = el.getAttribute('placeholder') ?? '';
    }
    if (!rawLabel.trim() && tagName === 'select') {
      const firstOpt = (el as HTMLSelectElement).options?.[0];
      if (firstOpt) {
        rawLabel = (firstOpt.text || '').trim();
      }
    }

    const isRequiredAttr =
      el.hasAttribute('required') ||
      el.getAttribute('aria-required') === 'true' ||
      labelClass.includes('--is-required') ||
      /\b(required|obrigatório)\b|\*/i.test(rawLabel);

    return {
      rawLabel,
      isRequiredAttr,
      tagName,
      rawType,
      isNumericInputMode,
    };
  });
}

export async function extractModalFields(modal: Locator): Promise<FormField[]> {
  const fields: FormField[] = [];

  // 1. Inputs de texto / número / tel / email / textarea
  const textInputs = modal.locator(
    'input[type="text"], input[type="tel"], input[type="email"], input[type="number"], input:not([type]), textarea'
  );
  const textCount = await textInputs.count();
  for (let i = 0; i < textCount; i++) {
    const loc = textInputs.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;

    const info = await inspectInputDom(loc).catch(() => ({
      rawLabel: '',
      isRequiredAttr: false,
      tagName: 'input',
      rawType: 'text',
      isNumericInputMode: false,
    }));

    if (['radio', 'checkbox', 'file', 'hidden', 'submit', 'button'].includes(info.rawType)) {
      continue;
    }

    const label = cleanLinkedInLabel(info.rawLabel) || 'Campo sem rótulo';
    const currentValue = ((await loc.inputValue().catch(() => '')) || '').trim() || null;

    fields.push({
      label,
      fieldType: info.isNumericInputMode ? 'number' : info.tagName === 'textarea' ? 'textarea' : 'text',
      isRequired: info.isRequiredAttr,
      currentValue,
      locator: loc,
    });
  }

  // 2. Selects
  const selects = modal.locator('select');
  const selectCount = await selects.count();
  for (let i = 0; i < selectCount; i++) {
    const loc = selects.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;

    const info = await inspectInputDom(loc).catch(() => ({
      rawLabel: '',
      isRequiredAttr: false,
      tagName: 'select',
      rawType: 'select',
      isNumericInputMode: false,
    }));

    const label = cleanLinkedInLabel(info.rawLabel) || 'Seleção sem rótulo';
    const options = (await loc.locator('option').allInnerTexts())
      .map((o) => o.trim())
      .filter(
        (o) =>
          o &&
          !o.toLowerCase().includes('select an option') &&
          !o.toLowerCase().includes('selecione uma opção') &&
          !o.toLowerCase().startsWith('selecione') &&
          !/^(m[êe]s|ano|month|year)$/i.test(o)
      );
    const rawVal = ((await loc.inputValue().catch(() => '')) || '').trim();
    const isPlaceholderVal =
      !rawVal ||
      rawVal.toLowerCase().includes('select an option') ||
      rawVal.toLowerCase().includes('selecione') ||
      /^(m[êe]s|ano|month|year)$/i.test(rawVal);
    const currentValue = isPlaceholderVal ? null : rawVal;

    fields.push({
      label,
      fieldType: 'select',
      isRequired: info.isRequiredAttr,
      currentValue,
      options,
      locator: loc,
    });
  }

  // 3. Grupos de radio (fieldset)
  const fieldsets = modal.locator('fieldset:has(input[type="radio"])');
  const fsCount = await fieldsets.count();
  for (let i = 0; i < fsCount; i++) {
    const fsLoc = fieldsets.nth(i);
    if (!(await fsLoc.isVisible().catch(() => false))) continue;

    const fsInfo = await fsLoc
      .evaluate((fs) => {
        const radioInputs = Array.from(fs.querySelectorAll('input[type="radio"]')) as HTMLInputElement[];

        // Extrai o texto de cada opção de rádio (suporta <label for>, <label> pai e estrutura SDUI com <span>/<p> irmão)
        const labels: string[] = [];
        const optionElements = new Set<Element>();
        for (const r of radioInputs) {
          let optText = '';
          if (r.id) {
            const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(r.id) : r.id.replace(/"/g, '\\"');
            const lbl = (fs.querySelector(`label[for="${esc}"]`) ??
              document.querySelector(`label[for="${esc}"]`)) as HTMLElement | null;
            if (lbl) {
              optText = (lbl.innerText || lbl.textContent || '').trim();
              optionElements.add(lbl);
            }
          }
          if (!optText) {
            const parentLbl = r.closest('label') as HTMLElement | null;
            if (parentLbl && parentLbl.querySelectorAll('input[type="radio"]').length === 1) {
              optText = (parentLbl.innerText || parentLbl.textContent || '').trim();
              optionElements.add(parentLbl);
            }
          }
          if (!optText) {
            let anc: HTMLElement | null = r.parentElement;
            while (anc && anc !== fs && anc.querySelectorAll('input[type="radio"]').length === 1) {
              const txt = (anc.innerText || anc.textContent || '').replace(/\s+/g, ' ').trim();
              if (txt) {
                optText = txt;
                optionElements.add(anc);
                break;
              }
              anc = anc.parentElement;
            }
          }
          if (!optText && r.value && r.value.toLowerCase() !== 'on') {
            optText = r.value.trim();
          }
          const cleaned = optText.replace(/\s+/g, ' ').trim();
          if (cleaned) labels.push(cleaned);
        }

        const optionSetLower = new Set(labels.map((l) => l.toLowerCase()));

        const legend = fs.querySelector('legend');
        let rawLegend = (legend?.innerText || legend?.textContent || '').trim();
        if (!rawLegend) {
          rawLegend = fs.getAttribute('aria-label') ?? '';
        }
        if (!rawLegend) {
          const labelledBy = fs.getAttribute('aria-labelledby');
          if (labelledBy) {
            rawLegend = labelledBy
              .split(/\s+/)
              .map((id) => document.getElementById(id)?.innerText || '')
              .join(' ')
              .trim();
          }
        }
        // Procura texto de pergunta dentro do fieldset que não seja uma das opções de rádio
        if (!rawLegend) {
          const candidates = Array.from(fs.querySelectorAll('legend, p, span, label'));
          for (const c of candidates) {
            if (c.querySelector('input[type="radio"]')) continue;
            if (optionElements.has(c)) continue;
            const text = ((c as HTMLElement).innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
            if (text && text.length >= 4 && !optionSetLower.has(text.toLowerCase())) {
              rawLegend = text;
              break;
            }
          }
        }
        // Na interface SDUI, o enunciado da pergunta pode estar no container pai imediatamente acima do <fieldset>
        if (!rawLegend) {
          let curr: HTMLElement | null = fs.parentElement;
          for (let d = 0; d < 3 && curr; d++) {
            if (curr.tagName === 'DIALOG' || curr.getAttribute('role') === 'dialog') break;
            const candidates = Array.from(curr.querySelectorAll('legend, p, span, label'));
            for (const c of candidates) {
              if (c.contains(fs) || fs.contains(c)) continue;
              const text = ((c as HTMLElement).innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
              if (
                text &&
                text.length >= 6 &&
                text.length <= 260 &&
                !optionSetLower.has(text.toLowerCase()) &&
                !/^\d+\s*\/\s*\d+$/.test(text) &&
                !/^(additional questions|perguntas adicionais)$/i.test(text)
              ) {
                rawLegend = text;
                break;
              }
            }
            if (rawLegend) break;
            curr = curr.parentElement;
          }
        }

        const checked = fs.querySelector('input[type="radio"]:checked') as HTMLInputElement | null;
        let checkedText: string | null = null;
        if (checked) {
          const idx = radioInputs.indexOf(checked);
          if (idx >= 0 && labels[idx]) {
            checkedText = labels[idx];
          } else {
            checkedText = checked.value || '__checked__';
          }
        }

        return { rawLegend, labels, checkedText };
      })
      .catch(() => ({ rawLegend: '', labels: [] as string[], checkedText: null as string | null }));

    const options = fsInfo.labels.map((t) => cleanLinkedInLabel(t)).filter(Boolean);

    // Ignora fieldsets de seleção de arquivo de currículo (.pdf / .docx) já tratados por handleResumeIfNeeded
    if (
      options.some((o) => /\.(pdf|docx?)\b/i.test(o) || /^(pdf|docx?)$/i.test(o)) ||
      /^(resume|curr[íi]culo)\*?$/i.test(cleanLinkedInLabel(fsInfo.rawLegend))
    ) {
      continue;
    }

    const label = cleanLinkedInLabel(fsInfo.rawLegend) || 'Pergunta de múltipla escolha';
    const currentValue = fsInfo.checkedText ? cleanLinkedInLabel(fsInfo.checkedText) || fsInfo.checkedText : null;

    fields.push({
      label,
      fieldType: 'radio',
      isRequired: true,
      currentValue,
      options,
      locator: fsLoc,
    });
  }

  // 4. Checkboxes avulsos de consentimento/termos (input[type="checkbox"] ou [role="checkbox"], ignorando "Follow company")
  const checkboxes = modal.locator('input[type="checkbox"], [role="checkbox"]');
  const cbCount = await checkboxes.count();
  for (let i = 0; i < cbCount; i++) {
    const loc = checkboxes.nth(i);
    const cbInfo = await loc
      .evaluate((el) => {
        const htmlEl = el as HTMLElement;
        const inputEl = el as HTMLInputElement;
        const id = el.id || '';
        if (id.includes('follow-company')) return null;

        let labelEl: HTMLElement | null = null;
        if (id) {
          const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
          labelEl = document.querySelector(`label[for="${esc}"]`) as HTMLElement | null;
        }
        if (!labelEl) {
          labelEl = el.closest('label') as HTMLElement | null;
        }

        const targetForVisibility = labelEl ?? htmlEl.parentElement ?? htmlEl;
        const rect = targetForVisibility.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return null;

        let rawLabel = (labelEl?.innerText || labelEl?.textContent || el.getAttribute('aria-label') || '').trim();
        if (!rawLabel && htmlEl.parentElement) {
          rawLabel = (htmlEl.parentElement.innerText || htmlEl.parentElement.textContent || '').trim();
        }

        // Verifica se há um título/legend de grupo acima (ex.: "Please provide your consent...*")
        let groupHeader = '';
        const fs = el.closest('fieldset');
        if (fs) {
          const leg = fs.querySelector('legend');
          groupHeader = (leg?.innerText || leg?.textContent || '').trim();
        }
        if (!groupHeader) {
          let curr: HTMLElement | null = htmlEl.parentElement;
          for (let d = 0; d < 4 && curr; d++) {
            if (curr.tagName === 'DIALOG' || curr.getAttribute('role') === 'dialog') break;
            const p = curr.querySelector('p, legend');
            const pText = (p ? (p as HTMLElement).innerText || p.textContent || '' : '').trim();
            if (pText && !p?.contains(el)) {
              groupHeader = pText;
              break;
            }
            curr = curr.parentElement;
          }
        }

        const isChecked =
          el.getAttribute('aria-checked') === 'true' ||
          (el.tagName.toLowerCase() === 'input' && Boolean(inputEl.checked));

        const isRequired =
          el.hasAttribute('required') ||
          el.getAttribute('aria-required') === 'true' ||
          /\b(required|obrigatório)\b|\*/i.test(rawLabel) ||
          /\b(required|obrigatório)\b|\*/i.test(groupHeader);

        return {
          rawLabel: groupHeader && !rawLabel.includes(groupHeader) ? `${groupHeader} - ${rawLabel}` : rawLabel,
          isChecked,
          isRequired,
        };
      })
      .catch(() => null);

    if (!cbInfo) continue;

    // Remove tags HTML literais caso a empresa tenha colado HTML cru no texto da opção (ex.: CI&T "<div><span>Concordo...")
    const strippedLabel = cbInfo.rawLabel.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ');
    const label = cleanLinkedInLabel(strippedLabel) || 'Caixa de confirmação';

    fields.push({
      label,
      fieldType: 'checkbox',
      isRequired: cbInfo.isRequired,
      currentValue: cbInfo.isChecked ? 'true' : null,
      options: ['true', 'false'],
      locator: loc,
    });
  }

  return fields;
}
