import { useState } from 'react';

/** 协议版本号：条款有实质修改时递增，所有用户会再次弹出确认 */
export const AGREEMENT_VERSION = '2026-12-26';

const SECTIONS: { title: string; body: string[] }[] = [
  {
    title: '一、软件内容与 VPN 使用要求',
    body: [
      '网页与服务来源：本软件内置及调用的网页、接口及相关网络资源多数来自中国大陆地区的服务器、网站及服务。',
      '强烈要求开启全局 VPN：为了避免您的真实 IP 地址被识别，最大限度降低个人数据及隐私泄露的风险，并保障网络正常连接，本软件强烈要求用户在使用前自行准备并开启 VPN（且必须设置为全局代理 / 全局模式）。',
      '无网络代理服务：本软件本身不提供任何 VPN、代理或翻墙工具，亦不对用户所使用的第三方网络代理服务的稳定性、安全性及合规性负责。',
    ],
  },
  {
    title: '二、隐私与信息安全风险提示',
    body: [
      '固有风险提前告知：请您提前知悉，凡是通过本软件访问中国大陆地区网站或服务，均客观存在真实 IP 暴露、个人数据被收集、追踪、记录或泄露的风险。',
      '风险预期与责任界定：在按要求（如开启全局 VPN）正常使用本软件的情况下，上述隐私或数据泄露风险一般不会发生；但鉴于网络环境的复杂性，开发者无法对此作出绝对安全的承诺。本软件仅提供网页展示与访问入口，不控制、不干预亦不审查相关网站的运营机制及隐私政策。您在内置网页中输入的任何信息（包括但不限于账号、密码、个人资料等），其安全性由对应网站及您本人负责。',
    ],
  },
  {
    title: '三、用户自主决定原则',
    body: [
      '是否使用本软件完全由您自主决定。在决定使用前，您应提前充分了解上述风险，并结合自身对隐私保护的要求、数据安全考量以及所在国家或地区的法律法规进行独立评估。如果您无法接受上述网络环境要求或潜在的隐私风险，请勿使用本软件。',
    ],
  },
  {
    title: '四、免责声明',
    body: [
      '在适用法律允许的最大范围内，开发者不对因使用或无法使用本软件而产生的任何直接、间接、附带或衍生后果承担任何法律或经济责任。上述后果包括但不限于：',
      '① 通过本软件访问中国大陆地区网站或服务所导致的真实 IP 被识别、个人隐私泄露、信息被追踪或账号财产损失；',
      '② 因未开启或未正确配置 VPN 全局代理所引发的真实 IP 暴露、数据泄露、软件无法运行、加载失败或功能异常；',
      '③ 用户在使用 VPN 服务或访问相关网页过程中产生的任何合规性问题或法律纠纷；',
      '④ 相关网站内容变更、失效或包含恶意代码所引发的设备安全风险。',
      '尽管正常使用情况下一般不会发生上述问题，但一旦发生任何风险与后果，均由用户本人独立承担，与本软件开发者无关。',
    ],
  },
  {
    title: '五、协议的生效与更新',
    body: [
      '开发者保留根据实际情况随时修改本协议的权利。协议更新后，若您继续使用本软件，即视为同意接受修改后的条款。',
    ],
  },
];

/** 首次安装（或协议更新后）强制弹出：未点「同意」绝不放行进入软件主界面 */
export function AgreementGate({ onAccepted }: { onAccepted: () => void }) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <div className="gate-mask" role="dialog" aria-modal="true" aria-label="用户使用协议及免责声明">
      <div className="gate-card">
        <h2 className="gate-title">ClipHive 影巢 · 用户使用协议及免责声明</h2>
        <p className="gate-lead">
          请在使用本软件前仔细阅读本协议。您下载、安装、启动或继续使用本软件，即视为您已充分知悉相关风险，并完全理解、同意接受本协议的全部条款。如果您不同意本协议中的任何内容，请立即停止使用并卸载本软件。
        </p>
        <div className="gate-scroll">
          {SECTIONS.map((sec) => (
            <section key={sec.title}>
              <h4>{sec.title}</h4>
              {sec.body.map((t, i) => <p key={i}>{t}</p>)}
            </section>
          ))}
        </div>
        <label className="gate-check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>我已仔细阅读并充分理解上述全部条款，同意并自愿承担相关风险</span>
        </label>
        <div className="gate-actions">
          <button className="btn ghost" onClick={() => window.hive.quitApp()}>不同意并退出</button>
          <button
            className="btn"
            disabled={!checked || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await window.hive.setSettings({ agreementVersion: AGREEMENT_VERSION });
                onAccepted();
              } finally {
                setBusy(false);
              }
            }}
          >
            同意并进入软件
          </button>
        </div>
      </div>
    </div>
  );
}

/** 每次启动软件都先弹出的 VPN 温馨提示（右下角「我知道了」） */
export function VpnNotice({ onClose }: { onClose: () => void }) {
  return (
    <div className="gate-mask" role="dialog" aria-modal="true" aria-label="温馨提示">
      <div className="gate-card gate-small">
        <h3 className="gate-title" style={{ fontSize: '1.12rem' }}>🔔 温馨提示</h3>
        <p className="gate-lead" style={{ fontSize: '.98rem', lineHeight: 1.75 }}>
          软件内置了多数中国网页，请务必开启 <b>VPN 全局代理</b>，以保护您的真实 IP 与隐私安全。
        </p>
        <div className="gate-actions" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" autoFocus onClick={onClose}>我知道了</button>
        </div>
      </div>
    </div>
  );
}
