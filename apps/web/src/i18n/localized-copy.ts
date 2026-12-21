import type { AppLanguage } from './language.js';
import { swedishInlineCopy } from './swedish-inline-copy.js';
import { translateEnglishCopy, translateTraditionalChinese } from './translated-copy.js';

export type LocalizeCopy = (chinese: string, english: string, swedish?: string) => string;

const traditionalChineseInlineCopy: Readonly<Record<string, string>> = {
  'The selected model does not support reference images': '所選模型不支援參考圖',
  'Local runtime is not connected; cannot send task.': '本機 Runtime 尚未連線，無法傳送任務。',
  'Loading local runtime': '正在載入本機 Runtime',
  'Local runtime is ready': '本機 Runtime 正常'
};

export function createLocalizedCopy(language: AppLanguage): LocalizeCopy {
  return (chinese, english, swedish) => {
    if (language === 'zh-CN') return chinese;
    // Simplified Chinese is closer to a Traditional reader than English when the catalog misses.
    if (language === 'zh-TW') {
      return translateTraditionalChinese(english)
        ?? (Object.hasOwn(traditionalChineseInlineCopy, english) ? traditionalChineseInlineCopy[english] : undefined)
        ?? chinese;
    }
    if (language === 'sv-SE') {
      return swedish
        ?? (Object.hasOwn(swedishInlineCopy, english) ? swedishInlineCopy[english] : undefined)
        ?? translateEnglishCopy(language, english);
    }
    return translateEnglishCopy(language, english);
  };
}
