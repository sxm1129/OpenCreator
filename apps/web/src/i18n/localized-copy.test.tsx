import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LanguageProvider } from './LanguageProvider.js';
import { createLocalizedCopy } from './localized-copy.js';
import { swedishInlineCopy } from './swedish-inline-copy.js';
import { additionalLanguageCatalogs } from './translated-copy.js';
import { useLocalizedCopy } from './useLocalizedCopy.js';
import { LanguageSwitchControls } from '../test/LanguageSwitchControls.js';

describe('inline multilingual copy', () => {
  it('uses explicit Swedish, then the inline catalog, then English rather than Chinese', () => {
    expect(createLocalizedCopy('sv-SE')('中文', 'English', 'Svenska')).toBe('Svenska');
    expect(createLocalizedCopy('sv-SE')('重试', 'Retry')).toBe('Försök igen');
    expect(createLocalizedCopy('sv-SE')('未翻译的旧文案', 'Untranslated legacy copy')).toBe('Untranslated legacy copy');
    expect(createLocalizedCopy('en-US')('中文', 'English', 'Svenska')).toBe('English');
    expect(createLocalizedCopy('zh-CN')('中文', 'English', 'Svenska')).toBe('中文');
  });

  it('serves Traditional Chinese from its catalog and falls back to the Chinese source, not English', () => {
    const l = createLocalizedCopy('zh-TW');
    expect(l('获取', 'Fetch')).toBe('擷取');
    expect(l('未翻译的旧文案', 'Untranslated legacy copy')).toBe('未翻译的旧文案');
  });

  it('updates already-rendered copy when the language preference changes', () => {
    function Copy() { const localize = useLocalizedCopy(); return <p>{localize('下载原视频并预览', 'Download source video and preview')}</p>; }
    render(<LanguageProvider initialPreference="zh-CN"><LanguageSwitchControls /><Copy /></LanguageProvider>);
    expect(screen.getByText('下载原视频并预览')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'en-US' }));
    expect(screen.getByText('Download source video and preview')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'sv-SE' }));
    expect(screen.getByText('Ladda ned originalvideon och förhandsvisa')).toBeVisible();
    expect(document.documentElement.lang).toBe('sv-SE');
    fireEvent.click(screen.getByRole('button', { name: 'ja-JP' }));
    expect(screen.getByText(createLocalizedCopy('ja-JP')('', 'Download source video and preview'))).toBeVisible();
    expect(document.documentElement.lang).toBe('ja-JP');
  });

  it('localizes runtime status and unsupported-reference copy in sv-SE and zh-TW and aligns Unavailable', () => {
    const sv = createLocalizedCopy('sv-SE');
    const zhTw = createLocalizedCopy('zh-TW');
    const samples = [
      ['当前模型不支持参考图', 'The selected model does not support reference images', 'Den valda modellen stöder inte referensbilder', '所選模型不支援參考圖'],
      ['本地运行内核尚未连接，无法发送任务。', 'Local runtime is not connected; cannot send task.', 'Den lokala körtiden är inte ansluten; kan inte skicka uppgiften.', '本機 Runtime 尚未連線，無法傳送任務。'],
      ['正在加载本地运行内核', 'Loading local runtime', 'Läser in den lokala körtiden', '正在載入本機 Runtime'],
      ['本地运行内核正常', 'Local runtime is ready', 'Den lokala körtiden är redo', '本機 Runtime 正常']
    ] as const;

    for (const [zh, en, expectedSv, expectedZhTw] of samples) {
      expect(sv(zh, en)).toBe(expectedSv);
      expect(zhTw(zh, en)).toBe(expectedZhTw);
    }
    expect(swedishInlineCopy['Unavailable']).toBe(additionalLanguageCatalogs['sv-SE']!['Unavailable']);
    expect(sv('不可用', 'Unavailable')).toBe('Inte tillgänglig');
    expect(zhTw('不可用', 'Unavailable')).toBe('無法使用');
    expect(sv('忽略', 'toString')).toBe('toString');
    expect(zhTw('忽略', 'toString')).toBe('忽略');
  });
});
