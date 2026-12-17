import { useEffect, useRef, useState } from 'react';
import { Button } from '@umami/react-zen';
import { signAdminMedia } from '../lib/api';
import { IconCheck, IconCopy } from './Icons';

export async function writeClipboard(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  }
}

interface CopyButtonProps {
  value: string;
  label?: string;
  compact?: boolean;
  className?: string;
  variant?: 'default' | 'secondary' | 'outline' | 'ghost' | 'link' | 'destructive';
}

export function CopyButton({ value, label = '复制', compact = false, className, variant = 'outline' }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);

  async function onCopy() {
    const ok = await writeClipboard(value);
    if (!ok) return;
    setCopied(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <Button
      variant={variant}
      size={compact ? 'icon-sm' : 'sm'}
      className={className}
      onClick={onCopy}
      aria-label={copied ? '已复制' : label}
      title={copied ? '已复制' : label}
    >
      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
      {!compact && <span>{copied ? '已复制' : label}</span>}
    </Button>
  );
}

export function SampleNote({ text = '样本数据' }: { text?: string }) {
  return (
    <span className="sample-note" title="演示用样本，非实测数据">
      <span className="sample-note__dot" aria-hidden />
      {text}
    </span>
  );
}

export function Delta({ text, good }: { text: string; good: boolean }) {
  return <span className={`kpi__delta ${good ? 'is-good' : 'is-bad'}`}>{text}</span>;
}

export function TierBar({ value, tone = 'brand' }: { value: number; tone?: 'brand' | 'muted' }) {
  return (
    <span className={`tier-bar ${tone === 'muted' ? 'tier-bar--muted' : ''}`}>
      <span style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }} />
    </span>
  );
}

function isFreshMediaProxyUrl(src: string): boolean {
  if (!src.includes('/media?')) return false;
  try {
    const u = new URL(src, window.location.origin);
    const exp = Number(u.searchParams.get('exp'));
    return Number.isFinite(exp) && exp > Math.floor(Date.now() / 1000) + 60;
  } catch {
    return false;
  }
}

function useProxiedMediaUrl(src: string, title?: string): string {
  const [resolvedSrc, setResolvedSrc] = useState(() => (isFreshMediaProxyUrl(src) ? src : ''));

  useEffect(() => {
    if (isFreshMediaProxyUrl(src)) {
      setResolvedSrc(src);
      return;
    }
    let cancelled = false;
    setResolvedSrc('');
    void signAdminMedia(src, title).then((signed) => {
      if (!cancelled) setResolvedSrc(signed);
    });
    return () => {
      cancelled = true;
    };
  }, [src, title]);

  return resolvedSrc;
}

/** 自动经 /media 签名中转播放视频，解决浏览器直连 CDN 的 Referer 403、http 混合内容与过期签名问题 */
export function ProxiedVideo({
  src,
  title,
  poster,
  className,
  onError,
}: {
  src: string;
  title?: string;
  poster?: string;
  className?: string;
  onError?: () => void;
}) {
  const resolvedSrc = useProxiedMediaUrl(src, title);

  if (!resolvedSrc) {
    return <div className={className} aria-label="正在加载视频预览" />;
  }

  return (
    <video
      key={resolvedSrc}
      className={className}
      src={resolvedSrc}
      poster={poster}
      controls
      playsInline
      preload="metadata"
      onError={onError}
    />
  );
}

/** 自动经 /media 签名中转加载图片，解决 http 混合内容与防盗链导致无法预览的问题 */
export function ProxiedImage({
  src,
  title,
  alt,
  className,
  onError,
}: {
  src: string;
  title?: string;
  alt: string;
  className?: string;
  onError?: () => void;
}) {
  const resolvedSrc = useProxiedMediaUrl(src, title);

  if (!resolvedSrc) {
    return <div className={className} aria-label="正在加载图片预览" />;
  }

  return (
    <img
      key={resolvedSrc}
      className={className}
      src={resolvedSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={onError}
    />
  );
}
