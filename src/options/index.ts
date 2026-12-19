import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  type GlossaryEntry,
  type SettingsUpdatedMessage,
  type SubtitleStyle,
  type TranslationProvider,
  type UserSettings,
} from '../types/messages';

function mergeSettings(raw: Partial<UserSettings> | undefined): UserSettings {
  return {
    ...DEFAULT_USER_SETTINGS,
    ...raw,
    subtitleStyle: {
      ...DEFAULT_USER_SETTINGS.subtitleStyle,
      ...raw?.subtitleStyle,
    },
    glossary: Array.isArray(raw?.glossary)
      ? raw.glossary.map((entry) => ({
          source: String(entry?.source ?? ''),
          target: String(entry?.target ?? ''),
        }))
      : [],
  };
}

function getElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Options element not found: #${id}`);
  }
  return el as T;
}

function hexToRgba(color: string, opacity: number): string {
  const safeOpacity = Math.min(1, Math.max(0, opacity));
  const trimmed = color.trim();
  const fullMatch = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (fullMatch) {
    const hex = fullMatch[1];
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${safeOpacity})`;
  }
  return trimmed || `rgba(0, 0, 0, ${safeOpacity})`;
}

const form = getElement<HTMLFormElement>('settings-form');
const providerSelect = getElement<HTMLSelectElement>('provider-select');
const apiKeyInput = getElement<HTMLInputElement>('api-key-input');
const toggleKeyBtn = getElement<HTMLButtonElement>('toggle-key-btn');
const sourceLangInput = getElement<HTMLInputElement>('source-lang-input');
const targetLangInput = getElement<HTMLInputElement>('target-lang-input');
const dualSubCheckbox = getElement<HTMLInputElement>('dual-sub-checkbox');

const fontSizeInput = getElement<HTMLInputElement>('font-size-input');
const fontSizeValue = getElement<HTMLSpanElement>('font-size-value');
const textColorInput = getElement<HTMLInputElement>('text-color-input');
const textColorValue = getElement<HTMLSpanElement>('text-color-value');
const bgColorInput = getElement<HTMLInputElement>('bg-color-input');
const bgColorValue = getElement<HTMLSpanElement>('bg-color-value');
const bgOpacityInput = getElement<HTMLInputElement>('bg-opacity-input');
const bgOpacityValue = getElement<HTMLSpanElement>('bg-opacity-value');
const positionSelect = getElement<HTMLSelectElement>('position-select');
const offsetInput = getElement<HTMLInputElement>('offset-input');
const offsetValue = getElement<HTMLSpanElement>('offset-value');

const previewAnchor = getElement<HTMLDivElement>('preview-anchor');
const previewBox = getElement<HTMLDivElement>('preview-box');
const previewSource = getElement<HTMLDivElement>('preview-source');

const addGlossaryBtn = getElement<HTMLButtonElement>('add-glossary-btn');
const glossaryList = getElement<HTMLDivElement>('glossary-list');
const glossaryEmpty = getElement<HTMLParagraphElement>('glossary-empty');

const resetBtn = getElement<HTMLButtonElement>('reset-btn');
const saveStatus = getElement<HTMLSpanElement>('save-status');

let glossaryState: GlossaryEntry[] = [];
let statusTimer: number | null = null;

function showStatus(text: string, isError = false): void {
  if (statusTimer !== null) {
    window.clearTimeout(statusTimer);
    statusTimer = null;
  }
  saveStatus.textContent = text;
  saveStatus.classList.toggle('is-error', isError);
  statusTimer = window.setTimeout(() => {
    saveStatus.textContent = '';
    statusTimer = null;
  }, 3500);
}

function readStyleFromForm(): SubtitleStyle {
  return {
    fontSize: Number.parseInt(fontSizeInput.value, 10) || 24,
    color: textColorInput.value || '#ffffff',
    backgroundColor: bgColorInput.value || '#000000',
    backgroundOpacity: Math.min(
      1,
      Math.max(0, (Number.parseInt(bgOpacityInput.value, 10) || 0) / 100),
    ),
    position: positionSelect.value === 'top' ? 'top' : 'bottom',
    bottomOffset: Number.parseInt(offsetInput.value, 10) || 64,
  };
}

function updatePreview(): void {
  const style = readStyleFromForm();
  const opacityPct = Math.round(style.backgroundOpacity * 100);

  fontSizeValue.textContent = `${style.fontSize}px`;
  textColorValue.textContent = style.color.toLowerCase();
  bgColorValue.textContent = style.backgroundColor.toLowerCase();
  bgOpacityValue.textContent = `${opacityPct}%`;
  offsetValue.textContent = `${style.bottomOffset}px`;

  // Scale preview offset proportionally so it fits nicely inside the compact preview box.
  const scaledOffset = Math.min(88, Math.round(style.bottomOffset * 0.65));
  if (style.position === 'top') {
    previewAnchor.style.top = `${Math.max(32, scaledOffset)}px`;
    previewAnchor.style.bottom = 'auto';
  } else {
    previewAnchor.style.bottom = `${Math.max(12, scaledOffset)}px`;
    previewAnchor.style.top = 'auto';
  }

  previewBox.style.fontSize = `${Math.round(style.fontSize * 0.72)}px`;
  previewBox.style.color = style.color;
  previewBox.style.backgroundColor = hexToRgba(
    style.backgroundColor,
    style.backgroundOpacity,
  );
  previewSource.classList.toggle('hidden', !dualSubCheckbox.checked);
}

function renderGlossary(): void {
  glossaryList.innerHTML = '';
  glossaryEmpty.classList.toggle('hidden', glossaryState.length > 0);

  glossaryState.forEach((entry, index) => {
    const row = document.createElement('div');
    row.className = 'glossary-row';

    const sourceInput = document.createElement('input');
    sourceInput.type = 'text';
    sourceInput.placeholder = 'Source term (e.g. 五条悟)';
    sourceInput.value = entry.source;
    sourceInput.setAttribute('aria-label', `Glossary source term ${index + 1}`);
    sourceInput.addEventListener('input', () => {
      glossaryState[index].source = sourceInput.value;
    });

    const arrow = document.createElement('span');
    arrow.className = 'glossary-arrow';
    arrow.textContent = '→';
    arrow.setAttribute('aria-hidden', 'true');

    const targetInput = document.createElement('input');
    targetInput.type = 'text';
    targetInput.placeholder = 'Translation (e.g. โกะโจ ซาโตรุ)';
    targetInput.value = entry.target;
    targetInput.setAttribute('aria-label', `Glossary translation ${index + 1}`);
    targetInput.addEventListener('input', () => {
      glossaryState[index].target = targetInput.value;
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-danger-ghost';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => {
      glossaryState.splice(index, 1);
      renderGlossary();
    });

    row.append(sourceInput, arrow, targetInput, removeBtn);
    glossaryList.appendChild(row);
  });
}

function applySettingsToForm(settings: UserSettings): void {
  providerSelect.value = settings.provider;
  apiKeyInput.value = settings.apiKey;
  sourceLangInput.value = settings.sourceLang;
  targetLangInput.value = settings.targetLang;
  dualSubCheckbox.checked = settings.dualSub;

  const { subtitleStyle } = settings;
  fontSizeInput.value = String(subtitleStyle.fontSize);
  textColorInput.value = subtitleStyle.color;
  bgColorInput.value = subtitleStyle.backgroundColor;
  bgOpacityInput.value = String(Math.round(subtitleStyle.backgroundOpacity * 100));
  positionSelect.value = subtitleStyle.position;
  offsetInput.value = String(subtitleStyle.bottomOffset);

  glossaryState = settings.glossary.map((entry) => ({
    source: entry.source,
    target: entry.target,
  }));
  renderGlossary();
  updatePreview();
}

function collectSettingsFromForm(): UserSettings {
  const providerValue = providerSelect.value as TranslationProvider;
  const cleanedGlossary = glossaryState
    .map((entry) => ({
      source: entry.source.trim(),
      target: entry.target.trim(),
    }))
    .filter((entry) => entry.source.length > 0 && entry.target.length > 0);

  return {
    provider: providerValue,
    apiKey: apiKeyInput.value.trim(),
    sourceLang: sourceLangInput.value.trim() || DEFAULT_USER_SETTINGS.sourceLang,
    targetLang: targetLangInput.value.trim() || DEFAULT_USER_SETTINGS.targetLang,
    dualSub: dualSubCheckbox.checked,
    glossary: cleanedGlossary,
    subtitleStyle: readStyleFromForm(),
  };
}

async function loadSettings(): Promise<void> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = stored[SETTINGS_STORAGE_KEY] as Partial<UserSettings> | undefined;
  applySettingsToForm(mergeSettings(raw));
}

async function saveSettings(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  try {
    const settings = collectSettingsFromForm();
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });

    const message: SettingsUpdatedMessage = {
      type: 'SETTINGS_UPDATED',
      settings,
    };
    await chrome.runtime.sendMessage(message).catch(() => undefined);

    glossaryState = settings.glossary.map((entry) => ({ ...entry }));
    renderGlossary();
    updatePreview();
    showStatus('Settings saved / บันทึกการตั้งค่าเรียบร้อยแล้ว');
  } catch (err) {
    showStatus(
      err instanceof Error ? err.message : 'Failed to save settings.',
      true,
    );
  }
}

toggleKeyBtn.addEventListener('click', () => {
  const isMasked = apiKeyInput.type === 'password';
  apiKeyInput.type = isMasked ? 'text' : 'password';
  toggleKeyBtn.textContent = isMasked ? 'Hide' : 'Show';
});

addGlossaryBtn.addEventListener('click', () => {
  glossaryState.push({ source: '', target: '' });
  renderGlossary();
  const inputs = glossaryList.querySelectorAll('input[type="text"]');
  const lastPairFirst = inputs[inputs.length - 2] as HTMLInputElement | undefined;
  lastPairFirst?.focus();
});

resetBtn.addEventListener('click', () => {
  const preservedApiKey = apiKeyInput.value;
  applySettingsToForm({
    ...DEFAULT_USER_SETTINGS,
    apiKey: preservedApiKey,
    subtitleStyle: { ...DEFAULT_USER_SETTINGS.subtitleStyle },
    glossary: [],
  });
  showStatus('Defaults loaded (click Save to apply)');
});

[
  dualSubCheckbox,
  fontSizeInput,
  textColorInput,
  bgColorInput,
  bgOpacityInput,
  positionSelect,
  offsetInput,
].forEach((el) => {
  el.addEventListener('input', updatePreview);
  el.addEventListener('change', updatePreview);
});

form.addEventListener('submit', (event) => {
  void saveSettings(event);
});

void loadSettings();
