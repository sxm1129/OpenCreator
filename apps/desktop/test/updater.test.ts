import { EventEmitter } from 'node:events';
import { autoUpdater as nativeUpdater } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startUpdater } from '../src/main/updater.js';
import type { DesktopLogger } from '../src/main/logger.js';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: { isPackaged: false },
    dialog: {},
    autoUpdater: new EventEmitter()
  };
});

describe('Desktop updater', () => {
  beforeEach(() => {
    nativeUpdater.removeAllListeners();
  });
  it('uses a separate update channel for Intel macOS releases', () => {
    const updater = new FakeUpdater();
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      platform: 'darwin',
      arch: 'x64'
    });

    expect(updater.channel).toBe('latest-x64');
    expect(updater.allowDowngrade).toBe(false);
    controller.dispose();
  });

  it('captures download failures without an unhandled rejection', async () => {
    const updater = new FakeUpdater();
    updater.downloadUpdate = vi.fn(async () => {
      throw new Error('download failed');
    });
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox: vi.fn(async () => ({
        response: 0,
        checkboxChecked: false
      }))
    });

    updater.emit('update-available', { version: '1.2.3' });
    await vi.waitFor(() => expect(controller.getState()).toBe('error'));
    controller.dispose();
  });

  it('stops runtime state before invoking the installer', async () => {
    const steps: string[] = [];
    const updater = new FakeUpdater();
    updater.quitAndInstall = vi.fn(() => {
      steps.push('install');
    });
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox: vi.fn(async () => ({
        response: 0,
        checkboxChecked: false
      })),
      async prepareInstall() {
        steps.push('prepare');
      },
      setAllowQuit(value) {
        if (value) steps.push('allow-quit');
      }
    });

    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(controller.getState()).toBe('installing'));

    expect(steps).toEqual(['prepare', 'allow-quit', 'install']);
    controller.dispose();
  });

  it('recovers the current version when installation preparation fails', async () => {
    const recover = vi.fn(async () => undefined);
    const allowQuit: boolean[] = [];
    const updater = new FakeUpdater();
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox: vi.fn(async () => ({
        response: 0,
        checkboxChecked: false
      })),
      async prepareInstall() {
        throw new Error('flush failed');
      },
      recoverAfterInstallFailure: recover,
      setAllowQuit: value => allowQuit.push(value)
    });

    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(1));

    expect(controller.getState()).toBe('error');
    expect(allowQuit.at(-1)).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('allows native update window closing before the ordinary quit event', async () => {
    const steps: string[] = [];
    const updater = new FakeUpdater();
    updater.quitAndInstall = vi.fn(() => {
      nativeUpdater.emit('before-quit-for-update');
      steps.push('native-window-close');
    });
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
      async prepareInstall() {
        steps.push('stop-runtime');
      },
      beforeQuitForInstall() {
        steps.push('allow-window-close');
      }
    });

    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(updater.quitAndInstall).toHaveBeenCalledOnce());

    expect(steps).toEqual(['stop-runtime', 'allow-window-close', 'native-window-close']);
    controller.dispose();
  });

  it('keeps the window available until the native installer actually quits', async () => {
    const beforeQuitForInstall = vi.fn();
    const updater = new FakeUpdater();
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      beforeQuitForInstall,
      showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false }))
    });

    nativeUpdater.emit('before-quit-for-update');
    expect(beforeQuitForInstall).not.toHaveBeenCalled();
    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(controller.getState()).toBe('installing'));
    expect(beforeQuitForInstall).not.toHaveBeenCalled();

    updater.emit('error', new Error('native download failed'));
    nativeUpdater.emit('before-quit-for-update');
    expect(controller.getState()).toBe('error');
    expect(beforeQuitForInstall).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('keeps the current runtime running when the user postpones installation', async () => {
    const prepareInstall = vi.fn(async () => undefined);
    const recover = vi.fn(async () => undefined);
    const updater = new FakeUpdater();
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox: vi.fn(async () => ({
        response: 1,
        checkboxChecked: false
      })),
      prepareInstall,
      recoverAfterInstallFailure: recover
    });

    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(controller.getState()).toBe('downloaded'));

    expect(prepareInstall).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('allows checking again after postponing an available update', async () => {
    const updater = new FakeUpdater();
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }));
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox
    });

    await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalledTimes(1));
    updater.emit('update-available', { version: '1.2.3' });
    await vi.waitFor(() => expect(controller.getState()).toBe('idle'));
    await controller.checkNow();
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it('re-prompts installation on checkNow after postponing a downloaded update', async () => {
    const updater = new FakeUpdater();
    const showMessageBox = vi.fn()
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
      .mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox
    });

    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.getState()).toBe('downloaded');
    await controller.checkNow();
    await vi.waitFor(() => expect(updater.quitAndInstall).toHaveBeenCalledOnce());
    controller.dispose();
  });

  it('does not open duplicate install dialogs when update-downloaded emits during downloadUpdate', async () => {
    const updater = new FakeUpdater();
    let releaseDownload!: () => void;
    let resolveInstallPrompt!: (value: { response: number; checkboxChecked: boolean }) => void;
    updater.downloadUpdate = vi.fn(() => new Promise<void>(resolve => {
      releaseDownload = resolve;
    }));
    const showMessageBox = vi.fn()
      .mockResolvedValueOnce({ response: 0, checkboxChecked: false })
      .mockImplementationOnce(() => new Promise(resolve => {
        resolveInstallPrompt = resolve;
      }));
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      showMessageBox
    });

    updater.emit('update-available', { version: '1.2.3' });
    await vi.waitFor(() => expect(updater.downloadUpdate).toHaveBeenCalledTimes(1));
    updater.emit('update-downloaded', { version: '1.2.3' });
    await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
    releaseDownload();
    await new Promise(resolve => setTimeout(resolve, 0));
    await controller.checkNow();
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    resolveInstallPrompt({ response: 1, checkboxChecked: false });
    controller.dispose();
  });

  it('does not restart the runtime when checking for updates fails', async () => {
    const recover = vi.fn(async () => undefined);
    const updater = new FakeUpdater();
    updater.checkForUpdates = vi.fn(async () => {
      throw new Error('network unavailable');
    });
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater,
      recoverAfterInstallFailure: recover
    });

    await vi.waitFor(() => expect(controller.getState()).toBe('error'));

    expect(recover).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('removes updater listeners when disposed', () => {
    const updater = new FakeUpdater();
    const controller = startUpdater({
      logger: fakeLogger(),
      isPackaged: true,
      updater
    });

    controller.dispose();

    expect(updater.eventNames()).toEqual([]);
    expect(nativeUpdater.eventNames()).toEqual([]);
  });
});

class FakeUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  channel: string | null = null;
  checkForUpdates = vi.fn(async () => undefined);
  downloadUpdate = vi.fn(async () => undefined);
  quitAndInstall = vi.fn();
}

function fakeLogger(): DesktopLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    warnRateLimited: vi.fn(),
    flush: vi.fn(async () => undefined)
  };
}
