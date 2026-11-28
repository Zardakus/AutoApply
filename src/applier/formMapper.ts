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
    .filter((l) => l && !/^(required|obrigatório|\*)$/i.test(l));

  if (lines.length === 0) return '';

  // O LinkedIn frequentemente duplica o texto em <span aria-hidden="true"> e <span class="visually-hidden">
  const first = lines[0].replace(/\s*(required|obrigatório)\s*$/i, '').trim();
  const half = Math.floor(first.length / 2);
  if (first.length >= 10 && first.slice(0, half).trim() === first.slice(half).trim()) {
    return first.slice(0, half).trim();
  }
  return first;
}

async function detectIsRequired(loc: Locator, labelLoc: Locator | null, rawLabelText: string): Promise<boolean> {
  if ((await loc.getAttribute('required')) !== null) return true;
  if ((await loc.getAttribute('aria-required')) === 'true') return true;
  if (/\b(required|obrigatório)\b|\*/i.test(rawLabelText)) return true;
  if (labelLoc) {
    const classAttr = (await labelLoc.getAttribute('class').catch(() => '')) ?? '';
    if (classAttr.includes('--is-required') || classAttr.includes('required')) return true;
  }
  return false;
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

    const id = await loc.getAttribute('id');
    const labelLoc = id ? modal.locator(`label[for="${id}"]`).first() : null;
    const rawLabel = labelLoc
      ? await labelLoc.innerText().catch(() => '')
      : ((await loc.getAttribute('aria-label')) ?? (await loc.getAttribute('placeholder')) ?? '');

    const label = cleanLinkedInLabel(rawLabel) || 'Campo sem rótulo';
    const rawType = ((await loc.getAttribute('type')) ?? 'text').toLowerCase();
    const isRequired = await detectIsRequired(loc, labelLoc, rawLabel);
    const currentValue = ((await loc.inputValue().catch(() => '')) || '').trim() || null;
    const tagName = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'input');
    const isNumericInputMode = (await loc.getAttribute('inputmode')) === 'numeric' || rawType === 'number';

    fields.push({
      label,
      fieldType: isNumericInputMode ? 'number' : tagName === 'textarea' ? 'textarea' : 'text',
      isRequired,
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

    const id = await loc.getAttribute('id');
    const labelLoc = id ? modal.locator(`label[for="${id}"]`).first() : null;
    const rawLabel = labelLoc
      ? await labelLoc.innerText().catch(() => '')
      : ((await loc.getAttribute('aria-label')) ?? '');

    const label = cleanLinkedInLabel(rawLabel) || 'Seleção sem rótulo';
    const isRequired = await detectIsRequired(loc, labelLoc, rawLabel);
    const options = (await loc.locator('option').allInnerTexts())
      .map((o) => o.trim())
      .filter(
        (o) =>
          o &&
          !o.toLowerCase().includes('select an option') &&
          !o.toLowerCase().includes('selecione uma opção') &&
          !o.toLowerCase().startsWith('selecione')
      );
    const rawVal = ((await loc.inputValue().catch(() => '')) || '').trim();
    const isPlaceholderVal =
      !rawVal ||
      rawVal.toLowerCase().includes('select an option') ||
      rawVal.toLowerCase().includes('selecione');
    const currentValue = isPlaceholderVal ? null : rawVal;

    fields.push({
      label,
      fieldType: 'select',
      isRequired,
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

    const legendLoc = fsLoc.locator('legend').first();
    const rawLegend = await legendLoc.innerText().catch(() => 'Pergunta de múltipla escolha');
    const label = cleanLinkedInLabel(rawLegend) || 'Pergunta de múltipla escolha';
    const options = (await fsLoc.locator('label').allInnerTexts())
      .map((t) => cleanLinkedInLabel(t))
      .filter(Boolean);

    let currentValue: string | null = null;
    const checkedRadio = fsLoc.locator('input[type="radio"]:checked').first();
    if ((await checkedRadio.count()) > 0) {
      const checkedId = await checkedRadio.getAttribute('id');
      if (checkedId) {
        const checkedLabel = await fsLoc
          .locator(`label[for="${checkedId}"]`)
          .first()
          .innerText()
          .catch(() => '');
        currentValue = cleanLinkedInLabel(checkedLabel) || (await checkedRadio.getAttribute('value')) || '__checked__';
      } else {
        currentValue = (await checkedRadio.getAttribute('value')) || '__checked__';
      }
    }

    fields.push({
      label,
      fieldType: 'radio',
      isRequired: true,
      currentValue,
      options,
      locator: fsLoc,
    });
  }

  // 4. Checkboxes avulsos de consentimento/termos (ignorando o "Follow company" final)
  const checkboxes = modal.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count();
  for (let i = 0; i < cbCount; i++) {
    const loc = checkboxes.nth(i);
    const id = (await loc.getAttribute('id')) ?? '';
    if (id.includes('follow-company')) continue;

    const labelLoc = id ? modal.locator(`label[for="${id}"]`).first() : null;
    const isVisible =
      (await loc.isVisible().catch(() => false)) ||
      (labelLoc ? await labelLoc.isVisible().catch(() => false) : false);
    if (!isVisible) continue;

    const rawLabel = labelLoc
      ? await labelLoc.innerText().catch(() => '')
      : ((await loc.getAttribute('aria-label')) ?? '');
    const label = cleanLinkedInLabel(rawLabel) || 'Caixa de confirmação';
    const isRequired = await detectIsRequired(loc, labelLoc, rawLabel);
    const isChecked = await loc.isChecked().catch(() => false);

    fields.push({
      label,
      fieldType: 'checkbox',
      isRequired,
      currentValue: isChecked ? 'true' : null,
      options: ['true', 'false'],
      locator: labelLoc ?? loc,
    });
  }

  return fields;
}
