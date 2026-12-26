const { PLATFORMS } = require('../platforms');
const muse = require('./muse');
const vids = require('./vids');
const flow = require('./flow');
const dola = require('./dola');
const dreamina = require('./dreamina');
const vidu = require('./vidu');

const READY_MAP = {
  muse,
  vids,
  flow,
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
      return { ok: false, code: 'ERROR', message: `${p.name} 真实网页适配器待联调（目前 Muse AI、Google Flow、Google Vids 三大池均已就绪）` };
    },
  };
}

const adapters = Object.fromEntries(PLATFORMS.map((p) => [p.id, READY_MAP[p.id] || makeStub(p)]));

module.exports = { adapters };
