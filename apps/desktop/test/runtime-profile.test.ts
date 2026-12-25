import { describe, expect, it } from 'vitest';
import {
  resolveDesktopDevelopmentMode,
  resolveDesktopUserDataPath
} from '../src/main/runtime-profile.js';

describe('Desktop runtime profile', () => {
  it('keeps the installed userData directory unchanged', () => {
    expect(resolveDesktopUserDataPath(
      '/Users/demo/Library/Application Support/OpenCreator',
      false
    )).toBe('/Users/demo/Library/Application Support/OpenCreator');
  });

  it('isolates development Electron state from the installed app', () => {
    expect(resolveDesktopUserDataPath(
      '/Users/demo/Library/Application Support/OpenCreator',
      true
    )).toBe('/Users/demo/Library/Application Support/OpenCreator Development');
  });

  it('ignores OPENCREATOR_DESKTOP_DEV when running a packaged build', () => {
    expect(resolveDesktopDevelopmentMode(true, '1')).toBe(false);
    expect(resolveDesktopDevelopmentMode(true, undefined)).toBe(false);
    expect(resolveDesktopDevelopmentMode(false, undefined)).toBe(true);
    expect(resolveDesktopDevelopmentMode(false, '1')).toBe(true);
  });
});
