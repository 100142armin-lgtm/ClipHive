// 注入到账号登录窗口的辅助脚本（纯 DOM API 创建，兼容 Google Trusted Types CSP；只填表，不绕过任何验证）

function autofillScript({ email, password, totpCode, remainSec, force = false }) {
  return `(()=>{
    const bar=document.getElementById('__hive_bar');
    const live=document.getElementById('__hive_totp_val');
    if(live&&${JSON.stringify(totpCode || '')}){
      live.textContent=${JSON.stringify(totpCode || '')}+' ('+${JSON.stringify(remainSec || 0)}+'s)';
    }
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

    const p=[...document.querySelectorAll('input[type=password],input[name=Passwd]')].find(vis);
    if(p&&(force||(!p.value&&!p.dataset.hiveFilled))){
      if(set(p,${JSON.stringify(password || '')}))msg('✅ 已自动填入密码，请点页面「下一步/登录」');
      return;
    }

    const otp=[...document.querySelectorAll('input[name=totpPin],input#totpPin,input[name=idvPin],input#idvPin,input[autocomplete="one-time-code"],input[name*="otp" i],input[id*="otp" i]')].find(vis);
    if(otp&&${JSON.stringify(totpCode || '')}&&(force||(!otp.value&&!otp.dataset.hiveFilled))){
      if(set(otp,${JSON.stringify(totpCode || '')}))msg('✅ 已自动填入 6 位二步验证码，请点「下一步」');
      return;
    }

    const e=[...document.querySelectorAll('input[type=email],input[name=email],input[name=identifier],input#identifierId,input[autocomplete=username]')].find(vis);
    if(e&&(force||(!e.value&&!e.dataset.hiveFilled))){
      if(set(e,${JSON.stringify(email || '')}))msg('✅ 已自动填入账号，请点页面「下一步」');
    }
  })()`;
}

function overlayScript({ platformName, hasTotp }) {
  return `(()=>{
    if(document.getElementById('__hive_bar'))return;
    const mk=(tag,css,txt)=>{const el=document.createElement(tag);if(css)el.style.cssText=css;if(txt!=null)el.textContent=txt;return el;};
    const bar=mk('div','position:fixed;left:16px;bottom:16px;z-index:2147483647;background:#0b1020;color:#e8f0ff;border:1.5px solid #19d3ff;border-radius:14px;padding:12px 14px;font:13px/1.45 "Microsoft YaHei",sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.55);width:310px;box-sizing:border-box');
    bar.id='__hive_bar';

    const head=mk('div','display:flex;align-items:center;gap:6px;margin-bottom:8px');
    const title=mk('div','flex:1;font-weight:700;font-size:13px;color:#19d3ff',${JSON.stringify('ClipHive 助手 · ' + platformName)});
    const sideBtn=mk('button','background:transparent;border:1px solid #25335f;color:#8fa3d4;border-radius:6px;padding:2px 6px;cursor:pointer;font-size:12px','⇄');
    sideBtn.title='左右移动面板（避免遮挡网页按钮）';
    let onLeft=true;
    sideBtn.onclick=()=>{onLeft=!onLeft;bar.style.left=onLeft?'16px':'auto';bar.style.right=onLeft?'auto':'16px';};
    const fold=mk('button','background:transparent;border:1px solid #25335f;color:#8fa3d4;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px','收起');
    head.appendChild(title);head.appendChild(sideBtn);head.appendChild(fold);bar.appendChild(head);

    const body=mk('div','');
    const msg=mk('div','min-height:18px;margin-bottom:8px;color:#3ddc97;font-size:12px;font-weight:600','正在检测输入框并自动填表…');
    msg.id='__hive_msg';body.appendChild(msg);

    if(${JSON.stringify(!!hasTotp)}){
      const tRow=mk('div','display:flex;align-items:center;justify-content:space-between;background:#121a33;border:1px solid #25335f;border-radius:8px;padding:6px 10px;margin-bottom:8px');
      const tLbl=mk('span','color:#8fa3d4;font-size:12px','2FA 动态码：');
      const tVal=mk('b','color:#ffc247;font-size:15px;font-family:Consolas,monospace','------');
      tVal.id='__hive_totp_val';
      const tBtn=mk('button','padding:4px 10px;border-radius:6px;border:0;background:#19d3ff;color:#001018;font-weight:700;cursor:pointer;font-size:12px','填入');
      tBtn.onclick=()=>{const v=(tVal.textContent||'').slice(0,6);fillCode(v);};
      tRow.appendChild(tLbl);tRow.appendChild(tVal);tRow.appendChild(tBtn);body.appendChild(tRow);
    }

    const cLbl=mk('div','color:#8fa3d4;font-size:12px;margin-bottom:4px','二步验证 / 短信验证码输入框：');
    body.appendChild(cLbl);
    const cRow=mk('div','display:flex;gap:6px;margin-bottom:8px');
    const inp=mk('input','flex:1;padding:7px 9px;border-radius:8px;border:1px solid #25335f;background:#121a33;color:#fff;font-size:14px;min-width:0;outline:none');
    inp.placeholder='输入收到的验证码';
    const fillBtn=mk('button','padding:7px 12px;border-radius:8px;border:0;background:#5b6bff;color:#fff;font-weight:700;cursor:pointer','填入网页');
    cRow.appendChild(inp);cRow.appendChild(fillBtn);body.appendChild(cRow);

    function fillCode(v){
      v=(v||'').trim();
      if(!v){msg.style.color='#ffc247';msg.textContent='请先在框内输入验证码';return;}
      const cands=[...document.querySelectorAll('input')].filter(el=>!bar.contains(el)&&el.offsetParent!==null&&!el.disabled&&!['password','email','checkbox','radio','hidden','submit','button'].includes(el.type));
      const t=cands.find(el=>/otp|code|pin|totp|idv|verif/i.test((el.name||'')+(el.id||'')+(el.autocomplete||'')+(el.placeholder||'')))||cands[0];
      if(!t){msg.style.color='#ffc247';msg.textContent='网页暂无验证码框，请先点网页「尝试其他方式」选验证码';return;}
      const d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
      t.focus();if(d&&d.set)d.set.call(t,v);else t.value=v;
      t.dispatchEvent(new Event('input',{bubbles:true}));t.dispatchEvent(new Event('change',{bubbles:true}));
      msg.style.color='#3ddc97';msg.textContent='✅ 验证码已填入网页，请点页面「下一步」';
    }
    fillBtn.onclick=()=>fillCode(inp.value);

    const tools=mk('div','display:flex;gap:6px;margin-bottom:8px');
    const bRefill=mk('button','flex:1;padding:6px;border-radius:7px;border:1px solid #25335f;background:#141d3a;color:#e8f0ff;cursor:pointer;font-size:12px','🔄 重填账密');
    bRefill.onclick=()=>console.log('__HIVE_CMD__:refill');
    const bHome=mk('button','flex:1;padding:6px;border-radius:7px;border:1px solid #25335f;background:#141d3a;color:#e8f0ff;cursor:pointer;font-size:12px','🌐 平台页');
    bHome.onclick=()=>console.log('__HIVE_CMD__:home');
    const bDump=mk('button','flex:1;padding:6px;border-radius:7px;border:1px solid #19d3ff;background:#141d3a;color:#19d3ff;cursor:pointer;font-size:12px','🔍 采集结构');
    bDump.title='采集当前页面按钮与输入框结构供适配器联调（不含任何账号密码）';
    bDump.onclick=()=>{msg.style.color='#19d3ff';msg.textContent='⏳ 正在采集页面元素结构…';console.log('__HIVE_CMD__:dump');};
    tools.appendChild(bRefill);tools.appendChild(bHome);tools.appendChild(bDump);body.appendChild(tools);

    const done=mk('button','width:100%;padding:9px;border-radius:8px;border:0;background:#3ddc97;color:#001a0e;font-weight:800;cursor:pointer;font-size:13px','✅ 我已登录完成（保存并关闭）');
    done.onclick=()=>console.log('__HIVE_CMD__:done');
    body.appendChild(done);

    const tip=mk('div','color:#8fa3d4;font-size:11px;margin-top:7px','首次登录确认后会话将永久保存，后续生视频无需再登录。若 Google 显示手机推送无输入框，请点网页「尝试其他方式」改选验证码。');
    body.appendChild(tip);

    bar.appendChild(body);
    fold.onclick=()=>{const hide=body.style.display!=='none';body.style.display=hide?'none':'block';fold.textContent=hide?'展开':'收起';};
    (document.body||document.documentElement).appendChild(bar);
  })()`;
}

module.exports = { autofillScript, overlayScript };
