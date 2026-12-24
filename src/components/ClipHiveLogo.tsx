import React from 'react';

export function ClipHiveLogo({ size = 30 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="ClipHive"
      className="cliphive-logo-svg"
    >
      <defs>
        <linearGradient id="chHexRim" x1="15%" y1="5%" x2="85%" y2="95%">
          <stop offset="0%" stopColor="#A5F3FC" />
          <stop offset="30%" stopColor="#38BDF8" />
          <stop offset="70%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#4F46E5" />
        </linearGradient>
        <radialGradient id="chCoreBg" cx="48%" cy="42%" r="60%">
          <stop offset="0%" stopColor="#173A76" />
          <stop offset="55%" stopColor="#0D1F48" />
          <stop offset="100%" stopColor="#070E24" />
        </radialGradient>
        <linearGradient id="chFilmGrad" x1="15%" y1="15%" x2="85%" y2="85%">
          <stop offset="0%" stopColor="#E0F7FF" />
          <stop offset="48%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#2563EB" />
        </linearGradient>
        <linearGradient id="chPlayGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="50%" stopColor="#BAE6FD" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
      </defs>

      {/* 六边形主体 + 立体渐变边框 */}
      <polygon
        points="512,56 907,284 907,740 512,968 117,740 117,284"
        fill="url(#chCoreBg)"
        stroke="url(#chHexRim)"
        strokeWidth="68"
        strokeLinejoin="round"
      />
      {/* 内切面微光 */}
      <polygon
        points="512,136 838,324 838,700 512,888 186,700 186,324"
        fill="none"
        stroke="#7DD3FC"
        strokeOpacity="0.35"
        strokeWidth="16"
        strokeLinejoin="round"
      />
      {/* 居中胶片框 */}
      <rect
        x="262"
        y="336"
        width="500"
        height="352"
        rx="48"
        fill="#060F26"
        fillOpacity="0.92"
        stroke="url(#chFilmGrad)"
        strokeWidth="32"
      />
      {/* 左右胶片齿孔 */}
      <rect x="304" y="388" width="44" height="48" rx="10" fill="#7DD3FC" />
      <rect x="304" y="488" width="44" height="48" rx="10" fill="#38BDF8" />
      <rect x="304" y="588" width="44" height="48" rx="10" fill="#7DD3FC" />
      <rect x="676" y="388" width="44" height="48" rx="10" fill="#7DD3FC" />
      <rect x="676" y="488" width="44" height="48" rx="10" fill="#38BDF8" />
      <rect x="676" y="588" width="44" height="48" rx="10" fill="#7DD3FC" />
      {/* 播放三角 */}
      <polygon points="444,414 618,512 444,610" fill="url(#chPlayGrad)" />
    </svg>
  );
}
