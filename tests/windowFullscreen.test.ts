import { describe, expect, it, vi } from 'vitest';
import {
  WindowFullscreenManager,
  type SessionStorageAdapter,
  type WindowStateValue,
  type WindowsAdapter,
} from '../src/background/windowFullscreen';

function createMockEnvironment(initialState: WindowStateValue, windowId = 101) {
  let currentState: WindowStateValue = initialState;
  const sessionData = new Map<string, unknown>();

  const getWindow = vi.fn(async (id: number) => ({
    id,
    state: currentState,
  }));
  const updateWindow = vi.fn(
    async (_id: number, updateInfo: { state: WindowStateValue }) => {
      currentState = updateInfo.state;
      return { id: windowId, state: currentState };
    },
  );
  const windows: WindowsAdapter = {
    get: getWindow,
    update: updateWindow,
  };

  const sessionGet = vi.fn(async (keys: string | string[] | null) => {
    const result: Record<string, unknown> = {};
    if (keys === null) {
      for (const [k, v] of sessionData.entries()) {
        result[k] = v;
      }
      return result;
    }
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      if (sessionData.has(k)) {
        result[k] = sessionData.get(k);
      }
    }
    return result;
  });
  const sessionSet = vi.fn(async (items: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(items)) {
      sessionData.set(k, v);
    }
  });
  const sessionRemove = vi.fn(async (keys: string | string[]) => {
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const k of keyList) {
      sessionData.delete(k);
    }
  });
  const session: SessionStorageAdapter = {
    get: sessionGet,
    set: sessionSet,
    remove: sessionRemove,
  };

  return {
    windowId,
    windows: { ...windows, get: getWindow, update: updateWindow },
    session: { ...session, get: sessionGet, set: sessionSet, remove: sessionRemove },
    sessionData,
    getState: () => currentState,
  };
}

describe('WindowFullscreenManager', () => {
  it('(a) transitions normal -> fullscreen -> restores normal and clears session storage', async () => {
    const env = createMockEnvironment('normal', 101);
    let clock = 1000;
    const manager = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
      now: () => clock,
    });

    await manager.handleFullscreenChange(env.windowId, true);
    expect(env.getState()).toBe('fullscreen');
    expect(env.sessionData.get('101')).toBe('normal');
    expect(env.windows.update).toHaveBeenCalledWith(101, { state: 'fullscreen' });

    clock += 500;
    await manager.handleFullscreenChange(env.windowId, false);
    expect(env.getState()).toBe('normal');
    expect(env.sessionData.has('101')).toBe(false);
    expect(env.windows.update).toHaveBeenCalledWith(101, { state: 'normal' });
  });

  it('(b) transitions maximized -> fullscreen -> restores maximized and clears session storage', async () => {
    const env = createMockEnvironment('maximized', 202);
    let clock = 1000;
    const manager = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
      now: () => clock,
    });

    await manager.handleFullscreenChange(env.windowId, true);
    expect(env.getState()).toBe('fullscreen');
    expect(env.sessionData.get('202')).toBe('maximized');
    expect(env.windows.update).toHaveBeenCalledWith(202, { state: 'fullscreen' });

    clock += 500;
    await manager.handleFullscreenChange(env.windowId, false);
    expect(env.getState()).toBe('maximized');
    expect(env.sessionData.has('202')).toBe(false);
    expect(env.windows.update).toHaveBeenCalledWith(202, { state: 'maximized' });
  });

  it('(c) does NOT shrink window when user already enabled F11 fullscreen before video fullscreen', async () => {
    const env = createMockEnvironment('fullscreen', 303);
    let clock = 1000;
    const manager = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
      now: () => clock,
    });

    await manager.handleFullscreenChange(env.windowId, true);
    expect(env.getState()).toBe('fullscreen');
    expect(env.sessionData.has('303')).toBe(false);
    expect(env.windows.update).not.toHaveBeenCalled();

    clock += 500;
    await manager.handleFullscreenChange(env.windowId, false);
    expect(env.getState()).toBe('fullscreen');
    expect(env.sessionData.has('303')).toBe(false);
    expect(env.windows.update).not.toHaveBeenCalled();
  });

  it('deduplicates rapid duplicate events from onStatusChanged and content script', async () => {
    const env = createMockEnvironment('normal', 404);
    let clock = 2000;
    const manager = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
      debounceMs: 250,
      now: () => clock,
    });

    await Promise.all([
      manager.handleFullscreenChange(env.windowId, true),
      manager.handleFullscreenChange(env.windowId, true),
    ]);

    expect(env.windows.update).toHaveBeenCalledTimes(1);
    expect(env.sessionData.get('404')).toBe('normal');

    clock += 100;
    await manager.handleFullscreenChange(env.windowId, true);
    expect(env.windows.update).toHaveBeenCalledTimes(1);
  });

  it('restores saved window state across simulated MV3 Service Worker sleep/restart', async () => {
    const env = createMockEnvironment('maximized', 505);
    const beforeSleep = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
    });

    await beforeSleep.handleFullscreenChange(env.windowId, true);
    expect(env.getState()).toBe('fullscreen');
    expect(env.sessionData.get('505')).toBe('maximized');

    // Simulate a fresh Service Worker instance after sleep (only session storage persists).
    const afterWake = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
    });

    await afterWake.restoreWindow(env.windowId);
    expect(env.getState()).toBe('maximized');
    expect(env.sessionData.has('505')).toBe(false);
  });

  it('restoreAllSavedWindows ignores non-window session keys and restores all tracked windows', async () => {
    const env = createMockEnvironment('normal', 606);
    env.sessionData.set('activeCaptureTabId', 99);
    env.sessionData.set('activeCaptureWindowId', 606);

    const manager = new WindowFullscreenManager({
      windows: env.windows,
      session: env.session,
    });

    await manager.handleFullscreenChange(env.windowId, true);
    expect(env.getState()).toBe('fullscreen');

    await manager.restoreAllSavedWindows();
    expect(env.getState()).toBe('normal');
    expect(env.sessionData.has('606')).toBe(false);
    expect(env.sessionData.get('activeCaptureTabId')).toBe(99);
    expect(env.sessionData.get('activeCaptureWindowId')).toBe(606);
  });
});
