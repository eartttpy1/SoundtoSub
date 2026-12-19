export type WindowStateValue = 'normal' | 'minimized' | 'maximized' | 'fullscreen' | 'locked-fullscreen';

export interface SessionStorageAdapter {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface WindowsAdapter {
  get(windowId: number): Promise<{ id?: number; state?: string }>;
  update(windowId: number, updateInfo: { state: WindowStateValue }): Promise<unknown>;
}

export interface WindowFullscreenManagerOptions {
  windows?: WindowsAdapter;
  session?: SessionStorageAdapter;
  debounceMs?: number;
  now?: () => number;
}

const DEFAULT_DEBOUNCE_MS = 250;
const RESERVED_SESSION_KEYS = new Set([
  'activeCaptureTabId',
  'activeCaptureWindowId',
]);

function isRestorableWindowState(value: unknown): value is WindowStateValue {
  return (
    value === 'normal' ||
    value === 'minimized' ||
    value === 'maximized' ||
    value === 'fullscreen' ||
    value === 'locked-fullscreen'
  );
}

function createChromeWindowsAdapter(): WindowsAdapter {
  return {
    get: async (windowId: number) => chrome.windows.get(windowId),
    update: async (windowId: number, updateInfo: { state: WindowStateValue }) =>
      chrome.windows.update(windowId, {
        state: updateInfo.state,
      }),
  };
}

function createChromeSessionAdapter(): SessionStorageAdapter {
  return {
    get: async (keys) => chrome.storage.session.get(keys),
    set: async (items) => chrome.storage.session.set(items),
    remove: async (keys) => chrome.storage.session.remove(keys),
  };
}

/**
 * Coordinates the MV3 tabCapture True Fullscreen workaround.
 *
 * When `chrome.tabCapture` is active, Chromium constrains HTML5 video fullscreen
 * to the browser window bounds. This manager expands the window to native
 * `fullscreen` when video fullscreen starts, persists the previous window state
 * in `chrome.storage.session` under `{ [windowId]: previousState }` (surviving
 * Service Worker suspension), and restores that exact state on exit, stop, or
 * tab removal — never altering windows that were already F11 fullscreen.
 */
export class WindowFullscreenManager {
  private readonly windows: WindowsAdapter;
  private readonly session: SessionStorageAdapter;
  private readonly debounceMs: number;
  private readonly now: () => number;

  private operationChain: Promise<void> = Promise.resolve();
  private lastEvent: { windowId: number; isFullscreen: boolean; at: number } | null = null;

  constructor(options?: WindowFullscreenManagerOptions) {
    this.windows = options?.windows ?? createChromeWindowsAdapter();
    this.session = options?.session ?? createChromeSessionAdapter();
    this.debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Handles a fullscreen transition for `windowId`.
   * Serialized and debounced so simultaneous `tabCapture.onStatusChanged` and
   * `VIDEO_FULLSCREEN_CHANGED` events cannot race or overwrite saved state.
   */
  handleFullscreenChange(windowId: number, isFullscreen: boolean): Promise<void> {
    const timestamp = this.now();
    if (
      this.lastEvent &&
      this.lastEvent.windowId === windowId &&
      this.lastEvent.isFullscreen === isFullscreen &&
      timestamp - this.lastEvent.at < this.debounceMs
    ) {
      return this.operationChain;
    }
    this.lastEvent = { windowId, isFullscreen, at: timestamp };

    const run = async (): Promise<void> => {
      if (isFullscreen) {
        await this.enterFullscreen(windowId);
      } else {
        await this.exitFullscreen(windowId);
      }
    };

    this.operationChain = this.operationChain.then(run, run);
    return this.operationChain;
  }

  /**
   * Restores a specific window if this extension previously expanded it.
   */
  restoreWindow(windowId: number): Promise<void> {
    const run = async (): Promise<void> => {
      await this.exitFullscreen(windowId);
      this.lastEvent = null;
    };

    this.operationChain = this.operationChain.then(run, run);
    return this.operationChain;
  }

  /**
   * Restores every window whose pre-fullscreen state was saved in session storage.
   */
  restoreAllSavedWindows(): Promise<void> {
    const run = async (): Promise<void> => {
      const all = await this.session.get(null);
      for (const [key, value] of Object.entries(all)) {
        if (RESERVED_SESSION_KEYS.has(key)) {
          continue;
        }
        if (!/^\d+$/.test(key) || !isRestorableWindowState(value)) {
          continue;
        }
        const windowId = Number(key);
        await this.windows.update(windowId, { state: value }).catch(() => undefined);
        await this.session.remove(key).catch(() => undefined);
      }
      this.lastEvent = null;
    };

    this.operationChain = this.operationChain.then(run, run);
    return this.operationChain;
  }

  private async enterFullscreen(windowId: number): Promise<void> {
    const key = String(windowId);
    const win = await this.windows.get(windowId);
    if (!win.state || win.state === 'fullscreen' || win.state === 'locked-fullscreen') {
      // Window is already fullscreen (e.g., user pressed F11) — do not overwrite or record.
      return;
    }

    const existing = await this.session.get(key);
    if (!isRestorableWindowState(existing[key])) {
      await this.session.set({ [key]: win.state });
    }

    await this.windows.update(windowId, { state: 'fullscreen' });
  }

  private async exitFullscreen(windowId: number): Promise<void> {
    const key = String(windowId);
    const stored = await this.session.get(key);
    const previousState = stored[key];

    if (!isRestorableWindowState(previousState)) {
      // No saved state means the user was already in F11 fullscreen — leave it untouched.
      return;
    }

    try {
      await this.windows.update(windowId, { state: previousState });
    } finally {
      await this.session.remove(key);
    }
  }
}
