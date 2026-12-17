import { useEffect, useState } from 'react';
import { Button } from '@umami/react-zen';
import { IconArrowUpRight } from './Icons';
import { CopyButton } from './ui';

const TG_HANDLE = '@halloyx';
const TG_URL = 'https://t.me/halloyx';

/**
 * 页面加载后的轻量欢迎与反馈通知：
 * 鼓励使用者反馈问题或交流创意想法，并附上 Telegram 联系方式。
 */
export function WelcomeNotice() {
  const [visible, setVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, 350);
    return () => window.clearTimeout(timer);
  }, []);

  if (dismissed || !visible) return null;

  return (
    <aside
      className="welcome-notice"
      role="status"
      aria-live="polite"
      aria-label="使用反馈与交流通知"
    >
      <div className="welcome-notice__head">
        <div className="welcome-notice__title-wrap">
          <span className="dot dot--ok" aria-hidden />
          <span className="welcome-notice__title">欢迎使用 · 随时交流</span>
        </div>
        <button
          type="button"
          className="welcome-notice__close"
          onClick={() => setDismissed(true)}
          aria-label="关闭通知"
          title="关闭通知"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>

      <p className="welcome-notice__body">
        很高兴看到大家在使用！遇到任何问题请一定要提出来，有好的创意或想法也欢迎随时交流。
      </p>

      <div className="welcome-notice__foot">
        <div className="welcome-notice__contact">
          <a
            className="welcome-notice__tg mono"
            href={TG_URL}
            target="_blank"
            rel="noreferrer"
            title="打开 Telegram 联系 @halloyx"
          >
            <span>tg: {TG_HANDLE}</span>
            <IconArrowUpRight size={12} />
          </a>
          <CopyButton value={TG_HANDLE} label="复制 TG" compact variant="ghost" />
        </div>
        <Button type="button" variant="outline" size="xs" onClick={() => setDismissed(true)}>
          知道了
        </Button>
      </div>
    </aside>
  );
}
