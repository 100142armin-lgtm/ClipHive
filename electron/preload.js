const { contextBridge, ipcRenderer } = require('electron');

const call = (n) => (...a) => ipcRenderer.invoke(n, ...a);
contextBridge.exposeInMainWorld('hive', {
  state: call('state'), platforms: call('platforms'), setPaused: call('engine:setPaused'),
  addAccount: call('account:add'), addAccountsBulk: call('account:addBulk'), updateAccount: call('account:update'), removeAccount: call('account:remove'), cloneGoogleAccount: call('account:cloneGoogle'),
  loginAccount: call('account:login'), markLoggedIn: call('account:markLoggedIn'), clearCooldown: call('account:clearCooldown'), workerScreenshot: call('worker:screenshot'), getTotp: call('account:totp'),
  checkQuota: call('account:checkQuota'), checkAllQuotas: call('account:checkAllQuotas'), refreshPairCode: call('api:refreshPairCode'),
  launcherInfo: call('launcher:info'), launchIncognito: call('launcher:open'), closeIncognito: call('launcher:closeAll'),
  createProjects: call('projects:create'), approve: call('shot:approve'), reject: call('shot:reject'), retry: call('shot:retry'), editShot: call('shot:edit'),
  setSettings: call('settings:set'), detectKey: call('llm:detect'), saveLlm: call('llm:save'), testVisualLlm: call('llm:testVisual'), storyboard: call('llm:storyboard'),
  loadSheet: call('sheet:load'), loadCsv: call('sheet:loadCsv'), formatExportName: call('sheet:formatName'), prepareSheetRow: call('sheet:prepare'),
  reveal: call('open'), openUrl: call('open:url'), apiInfo: call('api:info'),
  appInfo: call('app:info'), checkUpdate: call('update:check'), downloadUpdate: call('update:download'), installUpdate: call('update:install'),
  getLlmKey: call('llm:getKey'), clearLlm: call('llm:clear'), copy: call('clipboard'),
  removeProject: call('projects:remove'), clearProjects: call('projects:clear'), exportProjects: call('export'),
  commanderBriefing: call('commander:briefing'), commanderParse: call('commander:parse'), commanderExecute: call('commander:execute'), commanderNativeChat: call('commander:nativeChat'), commanderPickLocalMedia: call('commander:pickLocalMedia'), commanderPickReverseMedia: call('commander:pickReverseMedia'), commanderReversePrompt: call('commander:reversePrompt'), reverseEngineStatus: call('commander:reverseEngineStatus'), installReverseEngine: call('commander:installReverseEngine'),
  pickCloudFolder: call('cloud:pickFolder'), syncCloud: call('cloud:sync'),
  gdrivePickJson: call('gdrive:pickJson'), gdriveAuth: call('gdrive:auth'), gdriveSetFolder: call('gdrive:setFolder'), gdriveClear: call('gdrive:clear'), gdriveTest: call('gdrive:test'), gdriveUploadLocal: call('gdrive:uploadLocal'),
  pickLocalVideos: call('delivery:pickLocalVideos'), mergeVideos: call('delivery:mergeVideos'),
  cacheStats: call('cache:stats'), cacheClean: call('cache:clean'), openCacheDir: call('cache:openDir'),
  logsList: call('logs:list'), logsClear: call('logs:clear'), logsAdd: call('logs:add'), logsOpenDir: call('logs:openDir'),
  onState: (cb) => { const f = (_e, s) => cb(s); ipcRenderer.on('state', f); return () => ipcRenderer.removeListener('state', f); },
  onUploadProgress: (cb) => { const f = (_e, p) => cb(p); ipcRenderer.on('upload:progress', f); return () => ipcRenderer.removeListener('upload:progress', f); },
  onLogEntry: (cb) => { const f = (_e, e) => cb(e); ipcRenderer.on('log:entry', f); return () => ipcRenderer.removeListener('log:entry', f); },
  onIncident: (cb) => { const f = (_e, inc) => cb(inc); ipcRenderer.on('alert:incident', f); return () => ipcRenderer.removeListener('alert:incident', f); },
  onUpdateStatus: (cb) => { const f = (_e, u) => cb(u); ipcRenderer.on('update:status', f); return () => ipcRenderer.removeListener('update:status', f); },
  onUpdateProgress: (cb) => { const f = (_e, p) => cb(p); ipcRenderer.on('update:progress', f); return () => ipcRenderer.removeListener('update:progress', f); },
});
