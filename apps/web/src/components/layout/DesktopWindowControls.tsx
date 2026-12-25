import { useLocalizedCopy } from '../../i18n/useLocalizedCopy.js';
import { Maximize2, Minus, X } from 'lucide-react';

type WindowAction = 'close' | 'minimize' | 'zoom';

export function DesktopWindowControls(props: {
  onAction(action: WindowAction): Promise<void>;
}) {
  const l = useLocalizedCopy();
  const actions = [
    { action: 'close', label: l('关闭窗口', 'Close window'), Icon: X },
    { action: 'minimize', label: l('最小化窗口', 'Minimize window'), Icon: Minus },
    { action: 'zoom', label: l('缩放窗口', 'Zoom window'), Icon: Maximize2 }
  ] as const;

  return (
    <div className="desktop-window-controls" role="group" aria-label={l("窗口控制", "window control")}>
      {actions.map(({ action, label, Icon }) => (
        <button
          key={action}
          type="button"
          className={`desktop-window-control desktop-window-control-${action}`}
          aria-label={label}
          title={label}
          onClick={() => void props.onAction(action).catch(error => {
            console.error('Failed to control desktop window', error);
          })}
        >
          <Icon size={9} strokeWidth={2.4} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
