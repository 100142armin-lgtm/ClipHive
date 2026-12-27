const { PLATFORMS } = require('../platforms');
const muse = require('./muse');
const vids = require('./vids');
const flow = require('./flow');
const gemini = require('./gemini');
const chatgpt = require('./chatgpt');
const dola = require('./dola');
const dreamina = require('./dreamina');
const vidu = require('./vidu');

const READY_MAP = {
  muse,
  vids,
  flow,
  gemini,
  chatgpt,
  dola,
  dreamina,
  vidu,
};

function makeStub(p) {
  return {
    platform: p.id,
    async readQuota() {
      throw new Error(`${p.name} 实时额度读取待联调`);
    },
    async generate() {
      return { ok: false, code: 'ERROR', message: `${p.name} 真实网页适配器待联调` };
    },
  };
}

const adapters = Object.fromEntries(PLATFORMS.map((p) => [p.id, READY_MAP[p.id] || makeStub(p)]));

module.exports = { adapters };
