import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { languagePreferenceStorageKey } from '../i18n/language.js';
import { AppErrorBoundary } from './AppErrorBoundary.js';

function Crash(): never {
  throw new Error('boom');
}

afterEach(() => {
  window.localStorage.removeItem(languagePreferenceStorageKey);
  vi.restoreAllMocks();
});

describe('AppErrorBoundary', () => {
  it('renders localized English recovery copy, logs the error, and triggers reload when clicked', () => {
    window.localStorage.setItem(languagePreferenceStorageKey, 'en-US');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload }
    });
    try {
      render(
        <AppErrorBoundary>
          <Crash />
        </AppErrorBoundary>
      );
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Something went wrong while rendering this page' })).toBeInTheDocument();
      expect(screen.getByText('Reload the page to try again. After an update, reloading fetches the latest app assets.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Reload page' }));
      expect(reload).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        'Unhandled application rendering error',
        expect.any(Error),
        expect.any(String)
      );
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('renders localized Chinese recovery copy when zh-CN is selected', () => {
    window.localStorage.setItem(languagePreferenceStorageKey, 'zh-CN');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <AppErrorBoundary>
        <Crash />
      </AppErrorBoundary>
    );
    expect(screen.getByRole('heading', { name: '页面遇到错误，无法继续显示' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeInTheDocument();
  });

  it('falls back to English when reading localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <AppErrorBoundary>
        <Crash />
      </AppErrorBoundary>
    );
    expect(screen.getByRole('heading', { name: 'Something went wrong while rendering this page' })).toBeInTheDocument();
  });
});
