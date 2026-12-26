import type { AppState, Project, Shot } from '../types';

/** 把毫秒格式化为易读时长：0.8s / 4.2s / 52s / 1m18s / 1h04m */
export function formatDuration(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = ms / 1000;
  if (totalSec < 1) return `${Math.max(0.1, Number(totalSec.toFixed(1)))}s`;
  if (totalSec < 10) return `${totalSec.toFixed(1)}s`;
  if (totalSec < 60) return `${Math.round(totalSec)}s`;
  const m = Math.floor(totalSec / 60);
  const s = Math.round(totalSec % 60);
  if (m < 60) return s > 0 ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h${String(rm).padStart(2, '0')}m`;
}

/** 格式化为本机时钟 HH:mm:ss */
export function formatClock(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts) || ts < 1_000_000_000_000) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 格式化起止时间区间：10:02:10→10:03:02 */
export function formatClockRange(start?: number | null, end?: number | null): string {
  const a = formatClock(start);
  const b = formatClock(end);
  if (a && b) return `${a}→${b}`;
  return a || b || '';
}

/** 格式化实时运行秒表 MM:SS */
export function formatLiveClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export type ShotTimingSummary = {
  steps: { label: string; ms: number; range: string }[];
  totalMs: number;
  totalRange: string;
};

/** 从 Shot 提炼精简链式耗时数据（兼容新旧数据） */
export function getShotTimingSummary(x: Shot): ShotTimingSummary {
  const t = x.timings || {};
  const steps: { label: string; ms: number; range: string }[] = [];

  const imgT = t.image || (() => {
    const v = [...(x.versions || [])].reverse().find((it) => it.stage === 'image' && it.durationMs);
    return v ? { startedAt: v.startedAt || 0, finishedAt: v.at || 0, durationMs: v.durationMs || 0 } : null;
  })();
  if (imgT && imgT.durationMs > 0) {
    steps.push({ label: '生图', ms: imgT.durationMs, range: formatClockRange(imgT.startedAt, imgT.finishedAt) });
  }
  if (t.imageQc && t.imageQc.durationMs > 0) {
    steps.push({ label: '审图', ms: t.imageQc.durationMs, range: formatClockRange(t.imageQc.startedAt, t.imageQc.finishedAt) });
  }

  const vidT = t.video || (() => {
    const v = [...(x.versions || [])].reverse().find((it) => it.stage === 'video' && it.durationMs);
    return v ? { startedAt: v.startedAt || 0, finishedAt: v.at || 0, durationMs: v.durationMs || 0 } : null;
  })();
  if (vidT && vidT.durationMs > 0) {
    steps.push({ label: '生片', ms: vidT.durationMs, range: formatClockRange(vidT.startedAt, vidT.finishedAt) });
  }
  const vidQc = t.videoQc || (x.aiQc && x.aiQc.durationMs && x.stage === 'video'
    ? { startedAt: x.aiQc.startedAt || 0, finishedAt: x.aiQc.at || 0, durationMs: x.aiQc.durationMs }
    : null);
  if (vidQc && vidQc.durationMs > 0) {
    steps.push({ label: '审片', ms: vidQc.durationMs, range: formatClockRange(vidQc.startedAt, vidQc.finishedAt) });
  }

  const startTs = t.firstStartedAt || imgT?.startedAt || vidT?.startedAt || 0;
  const endTs = t.approvedAt || x.approvedAt || vidQc?.finishedAt || vidT?.finishedAt || imgT?.finishedAt || 0;
  const totalMs = t.totalMs || (startTs && endTs && endTs > startTs ? endTs - startTs : steps.reduce((a, b) => a + b.ms, 0));
  return {
    steps,
    totalMs,
    totalRange: formatClockRange(startTs, endTs),
  };
}

/** 计算单个项目的总耗时、均镜耗时与拼片耗时 */
export function getProjectTimingSummary(p: Project): { totalMs: number; avgShotMs: number; composeMs: number; range: string } {
  const t = p.timings || {};
  const shotDurs: number[] = [];
  let minStart = t.firstStartedAt || 0;
  let maxEnd = t.completedAt || 0;
  for (const sh of p.shots || []) {
    const s = getShotTimingSummary(sh);
    if (s.totalMs > 0) shotDurs.push(s.totalMs);
    const st = sh.timings?.firstStartedAt || sh.startedAt || 0;
    const en = sh.approvedAt || sh.updatedAt || 0;
    if (st && (!minStart || st < minStart)) minStart = st;
    if (en && en > maxEnd) maxEnd = en;
  }
  const avgShotMs = shotDurs.length ? Math.round(shotDurs.reduce((a, b) => a + b, 0) / shotDurs.length) : 0;
  const composeMs = t.composeMs || 0;
  const totalMs = t.totalMs || (minStart && maxEnd && maxEnd > minStart ? maxEnd - minStart : 0);
  return { totalMs, avgShotMs, composeMs, range: formatClockRange(minStart, maxEnd) };
}

export type PlatformSpeedEntry = {
  platform: string;
  videoAvgMs: number;
  videoCount: number;
  imageAvgMs: number;
  imageCount: number;
};

/** 聚合各平台平均出片速度（优先使用跨会话持久化的 state.metrics，并兼容当前项目版本数据） */
export function computePlatformSpeeds(s: AppState): { platforms: PlatformSpeedEntry[]; qcAvgMs: number; qcCount: number } {
  const acc: Record<string, { videoMs: number; videoCount: number; imageMs: number; imageCount: number }> = {};
  const m = s.metrics || {};
  let hasSaved = false;
  for (const [k, v] of Object.entries(m)) {
    if (k === '_qc' || !v || typeof v !== 'object') continue;
    const vm = Number((v as { videoMs?: number }).videoMs || 0);
    const vc = Number((v as { videoCount?: number }).videoCount || 0);
    const im = Number((v as { imageMs?: number }).imageMs || 0);
    const ic = Number((v as { imageCount?: number }).imageCount || 0);
    if (vc > 0 || ic > 0) {
      hasSaved = true;
      acc[k] = { videoMs: vm, videoCount: vc, imageMs: im, imageCount: ic };
    }
  }
  // 兜底：若尚无持久化的 metrics，则直接从当前项目的版本记录汇总
  if (!hasSaved) {
    for (const p of s.projects || []) {
      for (const sh of p.shots || []) {
        for (const v of sh.versions || []) {
          if (!v.platform || !v.durationMs || v.durationMs <= 0) continue;
          const cur = acc[v.platform] || (acc[v.platform] = { videoMs: 0, videoCount: 0, imageMs: 0, imageCount: 0 });
          if (v.stage === 'image') { cur.imageMs += v.durationMs; cur.imageCount += 1; }
          else { cur.videoMs += v.durationMs; cur.videoCount += 1; }
        }
      }
    }
  }
  const platforms: PlatformSpeedEntry[] = Object.entries(acc)
    .map(([platform, d]) => ({
      platform,
      videoAvgMs: d.videoCount > 0 ? Math.round(d.videoMs / d.videoCount) : 0,
      videoCount: d.videoCount,
      imageAvgMs: d.imageCount > 0 ? Math.round(d.imageMs / d.imageCount) : 0,
      imageCount: d.imageCount,
    }))
    .sort((a, b) => (a.videoAvgMs || 9e9) - (b.videoAvgMs || 9e9));

  const qcRaw = m._qc as { totalMs?: number; count?: number } | undefined;
  const qcCount = Number(qcRaw?.count || 0);
  const qcAvgMs = qcCount > 0 ? Math.round(Number(qcRaw?.totalMs || 0) / qcCount) : 0;
  return { platforms, qcAvgMs, qcCount };
}
