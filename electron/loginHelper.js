// 注入到账号登录窗口的辅助脚本（纯 DOM API 创建，兼容 Google Trusted Types CSP；只填表，不绕过任何验证）

/** 打字守卫：只在页面内安装 1 次轻量 keydown/compositionstart 监听，记录用户最近一次真实按键时间；
 *  自动填表 / 登录探测在用户打字或输入法组词期间一律退让，绝不抢焦点、不重排页面（修复 Mac M 系列「打字卡顿、字符延迟成串蹦出」） */
const TYPING_GUARD_SNIPPET = `
    const __hw=(typeof globalThis!=='undefined'?globalThis:window);
    if(typeof __hw.addEventListener==='function'&&!__hw.__hiveTypingGuard){
      __hw.__hiveTypingGuard=true;
      __hw.__hiveLastKey=0;
      const mark=(ev)=>{if(ev&&ev.isTrusted===false)return;__hw.__hiveLastKey=Date.now();};
      __hw.addEventListener('keydown',mark,true);
      __hw.addEventListener('compositionstart',mark,true);
      __hw.addEventListener('compositionupdate',mark,true);
      __hw.addEventListener('input',mark,true);
    }
    const __hiveTyping=()=>Date.now()-(__hw.__hiveLastKey||0)<3000;`;

function autofillScript({ email, password, totpCode, remainSec, force = false }) {
  return `(()=>{
    ${TYPING_GUARD_SNIPPET}
    const live=document.getElementById('__hive_totp_val');
    if(live&&${JSON.stringify(totpCode || '')}){
      live.textContent=${JSON.stringify(totpCode || '')}+' ('+${JSON.stringify(remainSec || 0)}+'s)';
    }
    // 用户正在打字 / 输入法组词 / 光标正停在用户自己填过字的输入框内时，本轮完全退让（强制重填或本脚本刚自动填的框除外）
    const ae=document.activeElement;
    const aeIsText=ae&&(ae.tagName==='TEXTAREA'||ae.isContentEditable||(ae.tagName==='INPUT'&&!['checkbox','radio','button','submit','hidden'].includes(ae.type)));
    const aeUserTyped=aeIsText&&(!ae.dataset||ae.dataset.hiveFilled!=='1')&&(ae.value||ae.textContent||'').length>0;
    if(!${JSON.stringify(!!force)}&&(__hiveTyping()||aeUserTyped))return;
    const bar=document.getElementById('__hive_bar');
    const vis=(el)=>el&&(!bar||!bar.contains(el))&&el.offsetParent!==null&&!el.disabled&&!el.readOnly;
    const set=(el,v)=>{
      if(!v)return false;
      const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
      el.focus();
      if(d&&d.set)d.set.call(el,v);else el.value=v;
      el.dispatchEvent(new Event('input',{bubbles:true}));
      el.dispatchEvent(new Event('change',{bubbles:true}));
      el.dataset.hiveFilled='1';
      return true;
    };
    const msg=(t)=>{const m=document.getElementById('__hive_msg');if(m)m.textContent=t;};
    const force=${JSON.stringify(!!force)};

    let filledAny=false;
    const e=[...document.querySelectorAll('input[type=email],input[name=email],input[name=identifier],input#identifierId,input[autocomplete=username]')].find(vis);
    if(e&&(force||(!e.value&&!e.dataset.hiveFilled))){
      if(set(e,${JSON.stringify(email || '')})){msg('✅ 已自动填入账号，请点页面「下一步」');filledAny=true;}
    }

    const p=[...document.querySelectorAll('input[type=password],input[name=Passwd]')].find(vis);
    if(p&&(force||(!p.value&&!p.dataset.hiveFilled))){
      if(set(p,${JSON.stringify(password || '')})){msg(filledAny?'✅ 已自动填入账号与密码，请点页面「登录」':'✅ 已自动填入密码，请点页面「下一步/登录」');return;}
    }

    const otp=[...document.querySelectorAll('input[name=totpPin],input#totpPin,input[name=idvPin],input#idvPin,input[autocomplete="one-time-code"],input[name*="otp" i],input[id*="otp" i]')].find(vis);
    if(otp&&${JSON.stringify(totpCode || '')}&&(force||(!otp.value&&!otp.dataset.hiveFilled))){
      if(set(otp,${JSON.stringify(totpCode || '')}))msg('✅ 已自动填入 6 位二步验证码，请点「下一步」');
    }
  })()`;
}

function overlayScript({ platformName, email = '', hasTotp = false, hasPassword = false, loggedIn = false }) {
  return `(()=>{
    const existing=document.getElementById('__hive_bar');
    const isLoggedIn=${JSON.stringify(!!loggedIn)};
    if(existing){
      if(isLoggedIn && existing.dataset.hiveLoggedIn!=='1'){
        existing.dataset.hiveLoggedIn='1';
        existing.style.borderColor='#3ddc97';
        const m=document.getElementById('__hive_msg');
        if(m){m.style.color='#3ddc97';m.textContent='🎉 已自动识别登录成功！可直接点右上角 × 关窗';}
        const b=document.getElementById('__hive_done_btn');
        if(b){b.textContent='✅ 已自动识别上线 · 点此收起窗口';}
      }
      return;
    }
    const mk=(tag,css,txt)=>{const el=document.createElement(tag);if(css)el.style.cssText=css;if(txt!=null)el.textContent=txt;return el;};
    const bar=mk('div','position:fixed;left:16px;bottom:16px;z-index:2147483647;background:#0b1020;color:#e8f0ff;border:1.5px solid '+(isLoggedIn?'#3ddc97':'#19d3ff')+';border-radius:14px;padding:12px 14px;font:13px/1.45 "Microsoft YaHei",sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.55);width:316px;box-sizing:border-box');
    bar.id='__hive_bar';
    if(isLoggedIn)bar.dataset.hiveLoggedIn='1';

    const head=mk('div','display:flex;align-items:center;gap:6px;margin-bottom:8px');
    const title=mk('div','flex:1;font-weight:700;font-size:13px;color:'+(isLoggedIn?'#3ddc97':'#19d3ff'),${JSON.stringify('ClipHive 登录 · ' + platformName)});
    const sideBtn=mk('button','background:transparent;border:1px solid #25335f;color:#8fa3d4;border-radius:6px;padding:2px 6px;cursor:pointer;font-size:12px','⇄');
    sideBtn.title='左右移动面板（避免遮挡网页按钮）';
    let onLeft=true;
    sideBtn.onclick=()=>{onLeft=!onLeft;bar.style.left=onLeft?'16px':'auto';bar.style.right=onLeft?'auto':'16px';};
    const fold=mk('button','background:transparent;border:1px solid #25335f;color:#8fa3d4;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px','收起');
    head.appendChild(title);head.appendChild(sideBtn);head.appendChild(fold);bar.appendChild(head);

    const body=mk('div','');
    if(${JSON.stringify(!!email)}){
      const eRow=mk('div','display:flex;align-items:center;justify-content:space-between;gap:6px;background:#121a33;border:1px solid #25335f;border-radius:8px;padding:6px 10px;margin-bottom:8px');
      const eTxt=mk('span','color:#e8f0ff;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',${JSON.stringify(email)});
      const cpBtn=mk('button','padding:3px 8px;border-radius:6px;border:0;background:#25335f;color:#e8f0ff;cursor:pointer;font-size:11px;flex-shrink:0','复制邮箱');
      cpBtn.onclick=()=>{try{navigator.clipboard.writeText(${JSON.stringify(email)});cpBtn.textContent='已复制';setTimeout(()=>cpBtn.textContent='复制邮箱',1500);}catch{}};
      eRow.appendChild(eTxt);eRow.appendChild(cpBtn);body.appendChild(eRow);
    }

    const initMsg=isLoggedIn
      ? '🎉 已自动识别登录成功！可直接点右上角 × 关窗'
      : ${JSON.stringify(hasPassword ? '正在检测输入框并自动填表…（登录成功会自动识别）' : '请在网页完成登录，软件会自动检测上线（无需强点按钮）')};
    const msg=mk('div','min-height:18px;margin-bottom:8px;color:#3ddc97;font-size:12px;font-weight:600',initMsg);
    msg.id='__hive_msg';body.appendChild(msg);

    if(${JSON.stringify(!!hasTotp)}){
      const tRow=mk('div','display:flex;align-items:center;justify-content:space-between;background:#121a33;border:1px solid #25335f;border-radius:8px;padding:6px 10px;margin-bottom:8px');
      const tLbl=mk('span','color:#8fa3d4;font-size:12px','2FA 动态码：');
      const tVal=mk('b','color:#ffc247;font-size:15px;font-family:Consolas,monospace','------');
      tVal.id='__hive_totp_val';
      const tBtn=mk('button','padding:4px 10px;border-radius:6px;border:0;background:#19d3ff;color:#001018;font-weight:700;cursor:pointer;font-size:12px','填入');
      tBtn.onclick=()=>{
        const v=(tVal.textContent||'').slice(0,6);
        const cands=[...document.querySelectorAll('input')].filter(el=>!bar.contains(el)&&el.offsetParent!==null&&!el.disabled&&!['password','email','checkbox','radio','hidden','submit','button'].includes(el.type));
        const t=cands.find(el=>/otp|code|pin|totp|idv|verif/i.test((el.name||'')+(el.id||'')+(el.autocomplete||'')+(el.placeholder||'')))||cands[0];
        if(t){const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');t.focus();if(d&&d.set)d.set.call(t,v);else t.value=v;t.dispatchEvent(new Event('input',{bubbles:true}));t.dispatchEvent(new Event('change',{bubbles:true}));msg.textContent='✅ 已填入 6 位动态码';}
      };
      tRow.appendChild(tLbl);tRow.appendChild(tVal);tRow.appendChild(tBtn);body.appendChild(tRow);
    }

    const done=mk('button','width:100%;padding:9px;border-radius:8px;border:0;background:#3ddc97;color:#001a0e;font-weight:800;cursor:pointer;font-size:13px',isLoggedIn?'✅ 已自动识别上线 · 点此收起窗口':'✅ 我已登录完成（或直接关窗自动识别）');
    done.id='__hive_done_btn';
    done.onclick=()=>{msg.style.color='#19d3ff';msg.textContent='⏳ 正在保存会话并读取头像与额度…';console.log('__HIVE_CMD__:done');};
    body.appendChild(done);

    const tools=mk('div','display:flex;gap:6px;margin-top:8px');
    const bHome=mk('button','flex:1;padding:5px;border-radius:7px;border:1px solid #25335f;background:#141d3a;color:#8fa3d4;cursor:pointer;font-size:11px','🌐 回到平台主页');
    bHome.onclick=()=>console.log('__HIVE_CMD__:home');
    if(${JSON.stringify(!!hasPassword)}){
      const bRefill=mk('button','flex:1;padding:5px;border-radius:7px;border:1px solid #25335f;background:#141d3a;color:#8fa3d4;cursor:pointer;font-size:11px','🔄 重填账密');
      bRefill.onclick=()=>console.log('__HIVE_CMD__:refill');
      tools.appendChild(bRefill);
    }
    tools.appendChild(bHome);body.appendChild(tools);

    const tip=mk('div','color:#8fa3d4;font-size:11px;margin-top:7px','本窗口拥有独立隔离缓存，登录成功后软件会自动识别上线，直接关窗也能保存会话。');
    body.appendChild(tip);

    bar.appendChild(body);
    fold.onclick=()=>{const hide=body.style.display!=='none';body.style.display=hide?'none':'block';fold.textContent=hide?'展开':'收起';};
    (document.body||document.documentElement).appendChild(bar);
  })()`;
}

/** 在账号登录窗口内纯只读检测是否已完成登录（供轮询自动识别 + 关窗前最后一次兜底检测，零点击零干扰） */
function detectLoggedInScript(platform = '', opts = {}) {
  const ignoreTyping = !!(opts && opts.ignoreTyping);
  return `((plat) => {
    try {
      ${TYPING_GUARD_SNIPPET}
      // 用户正在打字时直接跳过本轮探测（不遍历 DOM、不触发布局重排；关窗兜底检测除外）
      if (${ignoreTyping ? 'false' : 'true'} && __hiveTyping()) return { loggedIn: false, reason: 'typing' };
      const href = String(location.href || '');
      const host = String(location.hostname || '').toLowerCase();
      const pathname = String(location.pathname || '').toLowerCase();
      if (!/^https?:/i.test(href)) return { loggedIn: false, reason: 'not_http' };
      // 仍在第三方或官方登录/鉴权页面时直接返回 false
      if (/accounts\\.google\\.com|login\\.live\\.com|appleid\\.apple\\.com|auth0\\.com/i.test(host)) {
        return { loggedIn: false, reason: 'auth_host' };
      }
      if (/\\/(?:login|signin|sign-in|signup|sign-up|oauth|sso|servicelogin)(?:\\/|$|\\?)/i.test(pathname)) {
        return { loggedIn: false, reason: 'auth_path' };
      }
      const bar = document.getElementById('__hive_bar');
      const vis = (el) => {
        if (!el || (bar && bar.contains(el))) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0;
      };
      // 页面上若还挂着可见的密码/邮箱/验证码输入框，说明尚未登录完成
      const hasLoginForm = Array.from(document.querySelectorAll('input[type="password"], input[autocomplete="one-time-code"], input#identifierId, input[aria-label="Mobile number or email"]')).some(vis);
      if (hasLoginForm) return { loggedIn: false, reason: 'login_form' };

      if (plat === 'muse') {
        if (!/(?:^|\\.)muse\\.ai$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const bodyTxt = (document.body ? document.body.innerText : '').slice(0, 1200);
        if (/log in or create an account|continue with email|sign in to muse/i.test(bodyTxt) && !document.querySelector('[data-testid="hatch-dock-more"]')) {
          return { loggedIn: false, reason: 'muse_login_gate' };
        }
        const ok = Boolean(
          document.querySelector('[data-testid="hatch-dock-more"]') ||
          document.querySelector('[data-hatch-shell-hydration-state]') ||
          Array.from(document.querySelectorAll('textarea')).some(vis)
        );
        return { loggedIn: ok, reason: ok ? 'muse_ready' : 'muse_loading' };
      }

      if (plat === 'flow') {
        if (!/(?:^|\\.)(?:flow\\.google\\.com|labs\\.google)$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const hasAccountUi = Boolean(
          document.querySelector('flow-header-user-icon') ||
          Array.from(document.querySelectorAll('button, a')).some((el) => vis(el) && /Google\\s*(?:帳戶|账号|Account)|帳戶詳細資料|账户详细信息|Account details/i.test(el.getAttribute('aria-label') || ''))
        );
        const hasComposer = Array.from(document.querySelectorAll('div.ProseMirror[contenteditable="true"], textarea[placeholder]')).some(vis);
        const signInBtn = Array.from(document.querySelectorAll('a, button')).some((b) => vis(b) && /^(?:sign in|登入|登录)$/i.test((b.innerText || '').trim()));
        const ok = (hasAccountUi || hasComposer) && !signInBtn;
        return { loggedIn: ok, reason: ok ? 'flow_ready' : 'flow_waiting' };
      }

      if (plat === 'vids') {
        if (!/(?:^|\\.)docs\\.google\\.com$/i.test(host) || !/^\\/videos\\//i.test(pathname)) return { loggedIn: false, reason: 'wrong_host' };
        const hasAccountUi = Array.from(document.querySelectorAll('a, button')).some((el) => vis(el) && /Google\\s*(?:帳戶|账号|Account)/i.test(el.getAttribute('aria-label') || ''));
        const ok = hasAccountUi || Boolean(document.querySelector('#docs-titlebar-container, [role="application"]'));
        return { loggedIn: ok, reason: ok ? 'vids_ready' : 'vids_waiting' };
      }

      if (plat === 'gemini') {
        if (!/(?:^|\\.)gemini\\.google\\.com$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const hasSignedOutUi = Boolean(
          Array.from(document.querySelectorAll('top-bar-actions .signed-out-buttons, [data-test-id="signed-out-disclaimer"]')).some(vis) ||
          Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:sign in|log in|登录|登入)$/i.test((b.innerText || '').trim()))
        );
        const hasEditor = Array.from(document.querySelectorAll('rich-textarea div.ql-editor[role="textbox"][contenteditable="true"], [role="textbox"][contenteditable="true"]')).some(vis);
        const hasAccountUi = Array.from(document.querySelectorAll('a, button')).some((el) => vis(el) && /Google\\s*(?:帳戶|账号|Account)/i.test(el.getAttribute('aria-label') || ''));
        const ok = (hasEditor || hasAccountUi) && !hasSignedOutUi;
        return { loggedIn: ok, reason: ok ? 'gemini_ready' : 'gemini_waiting' };
      }

      if (plat === 'chatgpt') {
        if (!/(?:^|\\.)(?:chatgpt\\.com|chat\\.openai\\.com)$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const hasChallenge = Boolean(
          document.querySelector('iframe[src*="challenges.cloudflare.com"], #cf-turnstile, input[name="cf-turnstile-response"]') ||
          /verify you are human|确认您是真人|just a moment/i.test((document.body ? document.body.innerText : '').slice(0, 800))
        );
        if (hasChallenge) return { loggedIn: false, reason: 'chatgpt_challenge' };
        const hasAuthBtn = Boolean(
          Array.from(document.querySelectorAll('[data-testid="login-button"], [data-testid="signup-button"]')).some(vis) ||
          Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:log in|sign in|sign up|登录|登入|免费注册|注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim()))
        );
        const hasProfile = Boolean(document.querySelector('[data-testid="profile-button"], img[alt="User"]'));
        const hasComposer = Array.from(document.querySelectorAll('#prompt-textarea, textarea#mobile-composer-prompt, [data-mobile-composer-prompt], textarea[name="prompt"], div.ProseMirror[contenteditable="true"]')).some(vis);
        const ok = (hasProfile || hasComposer) && !hasAuthBtn;
        return { loggedIn: ok, reason: ok ? 'chatgpt_ready' : 'chatgpt_waiting' };
      }

      if (plat === 'dreamina') {
        if (!/(?:^|\\.)dreamina\\.capcut\\.com$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const hasLoginGate = Array.from(document.querySelectorAll('[class*="login-button-wrapper"], [class*="project-login-prompt"]')).some(vis)
          || Array.from(document.querySelectorAll('button, a, div[role="button"]')).some((b) => vis(b) && /^(?:sign in|log in|sign up|登录|登入|登入\\s*免費點數|登入開始創作|登录\\/注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim()));
        const hasUi = Array.from(document.querySelectorAll('div.tiptap.ProseMirror[contenteditable="true"], textarea, [class*="credit" i], [class*="avatar" i]')).some(vis);
        const ok = hasUi && !hasLoginGate;
        return { loggedIn: ok, reason: ok ? 'dreamina_ready' : 'dreamina_waiting' };
      }

      if (plat === 'dola') {
        if (!/(?:^|\\.)(?:dola\\.com|ciciai\\.com)$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const hasLoginWall = Array.from(document.querySelectorAll('div[data-testid="login_content"], button[data-testid="to_login_button"], div[data-testid="not_login_about_us"]')).some(vis)
          || Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:sign in|log in|登录|登入)$/i.test((b.innerText || '').trim()));
        const hasInput = Array.from(document.querySelectorAll('div[data-testid="chat_input_input"] div.tiptap.ProseMirror[contenteditable="true"], textarea, [contenteditable="true"]')).some(vis);
        const ok = hasInput && !hasLoginWall;
        return { loggedIn: ok, reason: ok ? 'dola_ready' : 'dola_waiting' };
      }

      if (plat === 'vidu') {
        if (!/(?:^|\\.)vidu\\.(?:com|cn)$/i.test(host)) return { loggedIn: false, reason: 'wrong_host' };
        const signInBtn = Array.from(document.querySelectorAll('header button, [role="banner"] button, header a, [role="banner"] a, button, a')).some((b) =>
          vis(b) && /^(?:sign in|log in|登录|登入|登录\\/注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim())
        );
        const hasUi = Array.from(document.querySelectorAll('main textarea, [data-testid="prompt-text-editor"], button[data-testid="form-submit-button"], [class*="credit" i], [class*="avatar" i]')).some(vis);
        const ok = hasUi && !signInBtn;
        return { loggedIn: ok, reason: ok ? 'vidu_ready' : 'vidu_waiting' };
      }

      return { loggedIn: false, reason: 'unknown_platform' };
    } catch {
      return { loggedIn: false, reason: 'error' };
    }
  })(${JSON.stringify(String(platform || ''))})`;
}

module.exports = { autofillScript, overlayScript, detectLoggedInScript, TYPING_GUARD_SNIPPET };
