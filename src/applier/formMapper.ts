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

export async function extractModalFields(modal: Locator): Promise<FormField[]> {
  const fields: FormField[] = [];

  // Inputs de texto / número / textarea
  const textInputs = modal.locator('input[type="text"], input[type="tel"], input[type="email"], input[type="number"], textarea');
  const textCount = await textInputs.count();
  for (let i = 0; i < textCount; i++) {
    const loc = textInputs.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;
    const id = await loc.getAttribute('id');
    const label = id
      ? (await modal.locator(`label[for="${id}"]`).first().innerText().catch(() => '')).trim()
      : (await loc.getAttribute('aria-label')) ?? 'Campo sem rótulo';
    const rawType = (await loc.getAttribute('type')) ?? 'text';
    const isRequired =
      (await loc.getAttribute('required')) !== null ||
      (await loc.getAttribute('aria-required')) === 'true';
    const currentValue = ((await loc.inputValue().catch(() => '')) || '').trim() || null;

    fields.push({
      label: label || 'Campo sem rótulo',
      fieldType: rawType === 'number' ? 'number' : (await loc.evaluate((el) => el.tagName.toLowerCase())) === 'textarea' ? 'textarea' : 'text',
      isRequired,
      currentValue,
      locator: loc,
    });
  }

  // Selects
  const selects = modal.locator('select');
  const selectCount = await selects.count();
  for (let i = 0; i < selectCount; i++) {
    const loc = selects.nth(i);
    if (!(await loc.isVisible().catch(() => false))) continue;
    const id = await loc.getAttribute('id');
    const label = id
      ? (await modal.locator(`label[for="${id}"]`).first().innerText().catch(() => '')).trim()
      : (await loc.getAttribute('aria-label')) ?? 'Seleção sem rótulo';
    const isRequired =
      (await loc.getAttribute('required')) !== null ||
      (await loc.getAttribute('aria-required')) === 'true';
    const options = (await loc.locator('option').allInnerTexts())
      .map((o) => o.trim())
      .filter((o) => o && !o.toLowerCase().includes('select an option') && !o.toLowerCase().includes('selecione'));
    const rawVal = ((await loc.inputValue().catch(() => '')) || '').trim();
    const currentValue = rawVal && !rawVal.toLowerCase().includes('select') ? rawVal : null;

    fields.push({
      label: label || 'Seleção sem rótulo',
      fieldType: 'select',
      isRequired,
      currentValue,
      options,
      locator: loc,
    });
  }

  // Grupos de radio (fieldset)
  const fieldsets = modal.locator('fieldset:has(input[type="radio"])');
  const fsCount = await fieldsets.count();
  for (let i = 0; i < fsCount; i++) {
    const fsLoc = fieldsets.nth(i);
    if (!(await fsLoc.isVisible().catch(() => false))) continue;
    const label = (await fsLoc.locator('legend').first().innerText().catch(() => 'Pergunta de múltipla escolha')).trim();
    const options = (await fsLoc.locator('label').allInnerTexts()).map((t) => t.trim()).filter(Boolean);
    const checkedCount = await fsLoc.locator('input[type="radio"]:checked').count();

    fields.push({
      label,
      fieldType: 'radio',
      isRequired: true,
      currentValue: checkedCount > 0 ? '__checked__' : null,
      options,
      locator: fsLoc,
    });
  }

  return fields;
}
