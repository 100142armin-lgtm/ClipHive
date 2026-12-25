import { useState } from 'react';
import type { AppState } from '../types';

/** 生产默认配置（原工作台的表格、命名、画幅与自动质检开关，统一归入「设置」） */
export default function ProductionPrefsCard({ s }: { s: AppState }) {
  const [sheetUrl, setSheetUrl] = useState(s.settings.sheetUrl || '');
  const [userName, setUserName] = useState(s.settings.userName || '');
  const [langCode, setLangCode] = useState(s.settings.langCode || 'PT');
  const [teamSop, setTeamSop] = useState(s.settings.teamSop || '');
  const [showSop, setShowSop] = useState(false);
  const [customMotionText, setCustomMotionText] = useState(() =>
    (s.settings.customMotionPresets || [])
      .map((p) => [String(p.name || '').replace(/^⭐\s*/, ''), p.en || '', p.qc || ''].join('｜').replace(/｜+$/, ''))
      .join('\n')
  );
  const [showMotionEdit, setShowMotionEdit] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const previewName = `ZB-${userName || '你的名字'}中文文案第一句-${today}-${(langCode || 'PT').toUpperCase()}`;

  const saveAll = async () => {
    await window.hive.setSettings({
      sheetUrl: sheetUrl.trim(),
      userName: userName.trim(),
      langCode: (langCode.trim() || 'PT').toUpperCase(),
      teamSop: teamSop.trim(),
    });
    await window.hive.saveCustomMotionPresets(customMotionText);
    setMsg('✅ 已保存任务表、成片命名、团队 SOP 与自定义运镜预设');
  };

  const testSheet = async () => {
    if (!sheetUrl.trim()) { setMsg('⚠️ 请先粘贴 Google 表格链接'); return; }
    setBusy(true);
    setMsg('正在读取 Google 表格…');
    try {
      await window.hive.setSettings({ sheetUrl: sheetUrl.trim() });
      const data = await window.hive.loadSheet(sheetUrl.trim());
      setMsg(`✅ 读取成功！共 ${data.rows.length} 行任务（外文列：${data.headers[data.guessed.foreignCol] || '未识别'}，图片列：${data.headers[data.guessed.imageCol] || '未识别'}）`);
    } catch (e: unknown) {
      setMsg('❌ 读取失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const pickLocalExcel = async () => {
    setBusy(true);
    setMsg('');
    try {
      const res = await window.hive.loadCsv();
      if (!res) return;
      if (res.filePath) setSheetUrl(res.filePath);
      setMsg(`✅ 已导入本地表格（共 ${res.rows.length} 行，队长可直接通过 read_sheet 读取该表！）`);
    } catch (e: unknown) {
      setMsg('❌ 导入本地表格失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="card-head">
        <h3>📋 任务表与生产默认项</h3>
        <span className={`tag ${sheetUrl.trim() ? 't-approved' : 't-queued'}`}>
          {sheetUrl.trim() ? '● 已绑默认表' : '未绑表（可选）'}
        </span>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>队长派单时会自动读取这里的默认表格，并按下方规则给批量成片命名与定画幅。</p>

      <label>Google 任务表链接或本地 Excel (.xlsx / .csv)</label>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input
          value={sheetUrl}
          onChange={(e) => setSheetUrl(e.target.value)}
          onBlur={() => sheetUrl.trim() && window.hive.setSettings({ sheetUrl: sheetUrl.trim() })}
          placeholder="粘贴 Google 表格链接，或点右侧导入本地 Excel (.xlsx)"
        />
        <button className="btn ghost sm" style={{ whiteSpace: 'nowrap' }} disabled={busy} onClick={pickLocalExcel}>📂 本地 Excel</button>
        <button className="btn ghost sm" style={{ whiteSpace: 'nowrap' }} disabled={busy} onClick={testSheet}>测试读取</button>
      </div>

      <div className="grid g2" style={{ marginTop: '.4rem' }}>
        <div>
          <label>你的名字（成片命名用）</label>
          <input value={userName} onChange={(e) => setUserName(e.target.value)} onBlur={saveAll} placeholder="例：小明" />
        </div>
        <div>
          <label>语言代码</label>
          <input value={langCode} onChange={(e) => setLangCode(e.target.value)} onBlur={saveAll} placeholder="例：PT / EN / ES" />
        </div>
      </div>
      <div className="muted" style={{ fontSize: '.8rem', marginTop: '.4rem' }}>成片命名预览：<code>{previewName}</code></div>

      <div className="row" style={{ marginTop: '.6rem', gap: '.45rem' }}>
        <button className="btn ghost sm" onClick={() => setShowSop(!showSop)}>
          📜 {showSop ? '收起' : '配置'}团队制片规范（SOP）{teamSop.trim() ? ' · 已填' : ''}
        </button>
        <button className="btn ghost sm" onClick={() => setShowMotionEdit(!showMotionEdit)}>
          🎥 {showMotionEdit ? '收起' : '自定义'}运镜预设{(s.settings.customMotionPresets || []).length ? ` · ${(s.settings.customMotionPresets || []).length} 条` : ''}
        </button>
      </div>
      {showSop && (
        <div style={{ marginTop: '.45rem' }}>
          <textarea
            style={{ minHeight: '5.5rem', fontSize: '.84rem' }}
            value={teamSop}
            onChange={(e) => setTeamSop(e.target.value)}
            onBlur={saveAll}
            placeholder="写下团队统一画风、禁忌与验收底线（每次自动发给队长，新人也能稳定出片）。例：1. 默认 9:16 竖屏，严禁静态图缩放；2. 多镜头必须人物与服装严格一致；3. 绝不出现多余乱码文字、畸变手指或悬空穿帮道具。"
          />
        </div>
      )}
      {showMotionEdit && (
        <div style={{ marginTop: '.45rem' }}>
          <div className="muted" style={{ fontSize: '.76rem', marginBottom: '.25rem' }}>
            每行一条，格式：<code>预设名称｜英文运镜提示词｜可选中文验收标准</code>（保存后立刻出现在指挥台「🎥 运镜预设」下拉里）
          </div>
          <textarea
            style={{ minHeight: '5.5rem', fontSize: '.82rem', fontFamily: 'Consolas, monospace' }}
            value={customMotionText}
            onChange={(e) => setCustomMotionText(e.target.value)}
            onBlur={saveAll}
            placeholder={'例：教堂神父缓推｜Slow steady dolly push-in, subject centered, one continuous shot, no cuts.｜镜头平稳缓推，无切镜跳帧'}
          />
        </div>
      )}

      <div className="row" style={{ marginTop: '.9rem', justifyContent: 'space-between', paddingTop: '.75rem', borderTop: '1px solid var(--line)', gap: '.5rem', flexWrap: 'wrap' }}>
        <div className="row" style={{ gap: '.5rem' }}>
          <span className="muted">默认画幅：</span>
          <div className="seg">
            <button className={(s.settings.aspectRatio || '9:16') === '9:16' ? 'on' : ''} onClick={() => window.hive.setSettings({ aspectRatio: '9:16' })}>📱 9:16 竖屏</button>
            <button className={s.settings.aspectRatio === '16:9' ? 'on' : ''} onClick={() => window.hive.setSettings({ aspectRatio: '16:9' })}>🖥️ 16:9 横屏</button>
          </div>
        </div>
        <div className="row" style={{ gap: '.4rem' }}>
          <button
            className="btn ghost sm"
            title="导出脱敏团队模板包（含 SOP、自定义运镜、任务表与生产偏好，自动剔除你的个人 Key 与账号）"
            onClick={async () => {
              const r = await window.hive.exportTeamTemplate();
              if (r.ok) setMsg('✅ 已导出脱敏团队模板包（不含任何个人密钥与账号），可直接发给新同事导入！');
            }}
          >
            📤 导出团队模板
          </button>
          <button
            className="btn ghost sm"
            title="导入团队长分享的模板包（仅同步 SOP、运镜、表格与生产偏好，绝不覆盖你的个人账号和 Key）"
            onClick={async () => {
              try {
                const r = await window.hive.importTeamTemplate();
                if (r.ok) setMsg(`✅ 已导入团队模板（同步了 ${r.count || 0} 项团队标准，个人账号与 Key 保持不变）`);
              } catch (e: unknown) {
                setMsg('❌ 导入失败：' + (e instanceof Error ? e.message : String(e)));
              }
            }}
          >
            📥 导入团队模板
          </button>
          <button className="btn sm" onClick={saveAll}>💾 保存配置</button>
        </div>
      </div>

      {msg && <div className="note-box">{msg}</div>}
    </div>
  );
}
