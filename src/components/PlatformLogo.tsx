import React, { useId } from 'react';

type Props = {
  id: string;
  size?: number;
  active?: boolean;
};

/** 全 8 大平台 + 自由调度 轻量内联矢量 Logo（使用 useId 隔离渐变 ID，确保同页多处渲染 100% 清晰可见） */
export default function PlatformLogo({ id, size = 17, active = false }: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const s = size;
  const fg = active ? '#ffffff' : undefined;

  switch (id) {
    case '':
    case 'free':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="7" height="7" rx="2" fill={fg || '#3b82f6'} />
          <rect x="13.5" y="3.5" width="7" height="7" rx="2" fill={fg || '#6366f1'} opacity={active ? 0.92 : 0.88} />
          <rect x="3.5" y="13.5" width="7" height="7" rx="2" fill={fg || '#10b981'} opacity={active ? 0.92 : 0.88} />
          <rect x="13.5" y="13.5" width="7" height="7" rx="2" fill={fg || '#06b6d4'} opacity={active ? 0.88 : 0.85} />
        </svg>
      );

    case 'muse':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : '#111827'} />
          <path
            d="M6.5 16.5V7.8l5.5 4.8 5.5-4.8v8.7"
            stroke={fg || '#38bdf8'}
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'vids':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill={active ? 'rgba(255,255,255,0.22)' : '#6d28d9'} />
          <path d="M9.6 8.2L16.4 12l-6.8 3.8V8.2z" fill="#ffffff" />
        </svg>
      );

    case 'flow': {
      const gid = `flow_${uid}`;
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0ea5e9" />
              <stop offset="50%" stopColor="#2563eb" />
              <stop offset="100%" stopColor="#7c3aed" />
            </linearGradient>
          </defs>
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : `url(#${gid})`} />
          <path
            d="M6.5 14.8c2-4.2 4.3-4.2 5.5 0 1.2 4.2 3.5 4.2 5.5 0"
            stroke="#ffffff"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx="8.2" cy="8.6" r="1.6" fill="#ffffff" />
        </svg>
      );
    }

    case 'gemini': {
      const gid = `gem_${uid}`;
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285f4" />
              <stop offset="55%" stopColor="#9b72cb" />
              <stop offset="100%" stopColor="#d96570" />
            </linearGradient>
          </defs>
          <path
            d="M12 2.2c.6 5.2 4.6 9.2 9.8 9.8-5.2.6-9.2 4.6-9.8 9.8-.6-5.2-4.6-9.2-9.8-9.8 5.2-.6 9.2-4.6 9.8-9.8z"
            fill={fg || `url(#${gid})`}
          />
        </svg>
      );
    }

    case 'chatgpt':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : '#10a37f'} />
          <g stroke="#ffffff" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="2.1" />
            <path d="M12 6.2a2.9 2.9 0 0 1 2.9 2.9v2.9" />
            <path d="M17 9.1a2.9 2.9 0 0 1-1.06 3.96l-2.51 1.45" />
            <path d="M17 14.9a2.9 2.9 0 0 1-3.96 1.06l-2.51-1.45" />
            <path d="M12 17.8a2.9 2.9 0 0 1-2.9-2.9V12" />
            <path d="M7 14.9a2.9 2.9 0 0 1 1.06-3.96l2.51-1.45" />
            <path d="M7 9.1a2.9 2.9 0 0 1 3.96-1.06l2.51 1.45" />
          </g>
        </svg>
      );

    case 'dreamina': {
      const gid = `drm_${uid}`;
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#06b6d4" />
              <stop offset="100%" stopColor="#7c3aed" />
            </linearGradient>
          </defs>
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : `url(#${gid})`} />
          <path d="M14.8 7.2A5.2 5.2 0 1 0 16.8 15a4.2 4.2 0 0 1-2-7.8z" fill="#ffffff" />
          <circle cx="16.2" cy="8.2" r="1.2" fill="#fde047" />
        </svg>
      );
    }

    case 'dola': {
      const gid = `dola_${uid}`;
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2563eb" />
              <stop offset="100%" stopColor="#14b8a6" />
            </linearGradient>
          </defs>
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : `url(#${gid})`} />
          <path
            d="M8.5 7.5h3.2a4.5 4.5 0 0 1 0 9H8.5v-9z"
            stroke="#ffffff"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
        </svg>
      );
    }

    case 'vidu': {
      const gid = `vidu_${uid}`;
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#f97316" />
              <stop offset="100%" stopColor="#ec4899" />
            </linearGradient>
          </defs>
          <rect x="2" y="2" width="20" height="20" rx="6" fill={active ? 'rgba(255,255,255,0.22)' : `url(#${gid})`} />
          <path
            d="M7.6 8.2L12 16.6l4.4-8.4"
            stroke="#ffffff"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    }

    default:
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill={fg || '#64748b'} />
        </svg>
      );
  }
}
