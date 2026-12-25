import { Component, type ErrorInfo, type ReactNode } from 'react';
import { readLanguagePreference, resolveAppLanguage } from '../i18n/language.js';
import { createLocalizedCopy } from '../i18n/localized-copy.js';

type Props = {
  children: ReactNode;
};

type State = {
  error: Error | null;
};

export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled application rendering error', error, info.componentStack);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.error === null) return this.props.children;
    const l = createLocalizedCopy(resolveAppLanguage(readLanguagePreference()));
    return (
      <main
        role="alert"
        style={{
          maxWidth: '520px',
          margin: '12vh auto',
          padding: '24px',
          border: '1px solid var(--border, #d7d7d7)',
          borderRadius: '12px',
          background: 'var(--surface, #fff)',
          color: 'var(--text, #1f2328)',
          fontFamily: 'system-ui, -apple-system, sans-serif'
        }}
      >
        <h1 style={{ margin: '0 0 8px', fontSize: '18px' }}>
          {l('页面遇到错误，无法继续显示', 'Something went wrong while rendering this page')}
        </h1>
        <p style={{ margin: '0 0 16px', fontSize: '14px', lineHeight: 1.5, opacity: 0.8 }}>
          {l('请刷新页面重试。若刚完成版本更新，刷新后将加载最新资源。', 'Reload the page to try again. After an update, reloading fetches the latest app assets.')}
        </p>
        <button
          type="button"
          onClick={this.handleReload}
          style={{
            padding: '8px 16px',
            borderRadius: '8px',
            border: '1px solid transparent',
            background: 'var(--accent, #1f2328)',
            color: 'var(--on-accent, #fff)',
            fontSize: '14px',
            cursor: 'pointer'
          }}
        >
          {l('刷新页面', 'Reload page')}
        </button>
      </main>
    );
  }
}
