// 平台注册表：八大独立平台账号池（严格分池，额度仅在本平台池内多账号轮替，绝不跨平台串池）
// 注：Google 系（flow / vids / gemini）同邮箱共享浏览器登录态（1 登 3 通），各自额度账本完全独立
const GOOGLE_SHARED_PLATFORMS = ['flow', 'vids', 'gemini'];

const PLATFORMS = [
  {
    id: 'muse',
    name: 'Muse AI',
    url: 'https://muse.ai/thread/new',
    homeUrl: 'https://muse.ai/',
    loginUrl: 'https://muse.ai/',
    dailyFree: 100,
    videoCost: 5,
    imageCost: 2,
    oauthOnly: false,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: true,
    quotaUnit: '%',
  },
  {
    id: 'flow',
    name: 'Google Flow',
    url: 'https://flow.google.com/',
    homeUrl: 'https://flow.google.com/',
    loginUrl: 'https://flow.google.com/',
    dailyFree: 50,
    videoCost: 10,
    imageCost: 0,
    oauthOnly: true,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: true,
    quotaUnit: '点',
  },
  {
    id: 'vids',
    name: 'Google Vids',
    url: 'https://vids.new',
    homeUrl: 'https://docs.google.com/videos/',
    loginUrl: 'https://vids.new',
    dailyFree: 500,
    videoCost: 10,
    imageCost: 0,
    oauthOnly: true,
    adapterReady: true,
    supportsImage: false,
    supportsVideo: true,
    quotaUnit: '秒',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    url: 'https://gemini.google.com/app',
    homeUrl: 'https://gemini.google.com/app',
    loginUrl: 'https://gemini.google.com/app',
    dailyFree: 20,
    videoCost: 5,
    imageCost: 1,
    oauthOnly: true,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: false,
    quotaUnit: '张',
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    url: 'https://chatgpt.com/',
    homeUrl: 'https://chatgpt.com/',
    loginUrl: 'https://chatgpt.com/',
    dailyFree: 3,
    videoCost: 0,
    imageCost: 1,
    oauthOnly: false,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: false,
    quotaUnit: '张',
  },
  {
    id: 'dreamina',
    name: 'Dreamina (即梦国际)',
    url: 'https://dreamina.capcut.com/ai-tool/home',
    homeUrl: 'https://dreamina.capcut.com/ai-tool/home',
    loginUrl: 'https://dreamina.capcut.com/ai-tool/home',
    dailyFree: 120,
    videoCost: 20,
    imageCost: 2,
    oauthOnly: false,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: true,
    quotaUnit: '积分',
  },
  {
    id: 'dola',
    name: 'Dola (Seedance)',
    url: 'https://www.dola.com/chat/',
    homeUrl: 'https://www.dola.com/chat/',
    loginUrl: 'https://www.dola.com/chat/',
    dailyFree: 10,
    videoCost: 1,
    imageCost: 0,
    oauthOnly: false,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: true,
    quotaUnit: '次',
  },
  {
    id: 'vidu',
    name: 'Vidu',
    url: 'https://www.vidu.com/create/img2video',
    homeUrl: 'https://www.vidu.com/',
    loginUrl: 'https://www.vidu.com/create/img2video',
    dailyFree: 20,
    videoCost: 10,
    imageCost: 2,
    oauthOnly: false,
    adapterReady: true,
    supportsImage: true,
    supportsVideo: true,
    quotaUnit: '积分',
  },
];

const byId = (id) => PLATFORMS.find((p) => p.id === id) || null;

/** 判断指定账号是否具备执行目标阶段（image / video）的能力，防止视频任务误派给纯生图池 */
function accountSupportsStage(acc, stage = 'video') {
  if (!acc) return false;
  const p = byId(acc.platform);
  if (!p) return false;
  if (stage === 'image') return p.supportsImage !== false;
  if (p.id === 'gemini') return Boolean(acc.geminiAllowVideo);
  return p.supportsVideo !== false;
}

module.exports = { PLATFORMS, GOOGLE_SHARED_PLATFORMS, byId, accountSupportsStage };
