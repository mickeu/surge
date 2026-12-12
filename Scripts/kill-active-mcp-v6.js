// 打断连接 · MCP 版 v4
// 触发：cron / 面板 / http-request / network-changed event
// 底层：MCP JSON-RPC（POST /v1/mcp）
//   list_requests → kill_connection / set_outbound_mode / flush_dns_cache / get_environment
// 能力：RULE 正则、EXCLUDE 白名单、POLICY 限定、DRY 试跑、MAX 上限、并发池、
//       分场景通知、wake-system、engine 可选、全量抖模式三次校验、面板显示命中数与上次结果

const arg = {};
if (typeof $argument !== 'undefined' && $argument) {
  for (const kv of $argument.split('&')) {
    const i = kv.indexOf('=');
    if (i <= 0) continue;
    const k = kv.slice(0, i);
    const v = kv.slice(i + 1);
    try { arg[k] = decodeURIComponent(v); } catch (e) { arg[k] = v; }
  }
}

const isPanel = () => typeof $input !== 'undefined' && $input && $input.purpose === 'panel';
const isHttp = () => typeof $request !== 'undefined';
const isEvent = () => typeof $event !== 'undefined';
const num = (v, d) => (/^\d+$/.test(v || '') ? +v : d);
const flag = (v, d) => (v === undefined || v === '' ? d : v === '1');

const TIMEOUT = Math.max(3, num(arg.TIMEOUT, 15));
const DRY = flag(arg.DRY, false);
const DISMISS = num(arg.DISMISS, 2);
const MAX = Math.max(1, num(arg.MAX, 200));
const ICON = arg.ICON || 'xmark.circle';
const ICON_COLOR = arg['ICON-COLOR'] || '#C5424A';
const EVENT_MODE = (arg.EVENT_MODE || 'offline').toLowerCase();
const EVENT_COOLDOWN = num(arg.EVENT_COOLDOWN, 60);
const EXCLUDE = arg.EXCLUDE || '';
const POLICY = arg.POLICY || '';

// 参数优先级：URL query > 模块参数
const q = isHttp() ? parseQuery($request.url) : {};
const RULE = q.rule || arg.RULE || '.*';
const KILL_ALL = (q.all || arg.KILL_ALL || '0') === '1';
const DRY_RUN = DRY || q.dry === '1';

// 分场景通知：总开关 NOTIFY 关闭时全关；开着时再看分场景开关，留空视为开
const notifyOn = (key) => {
  if (!flag(arg.NOTIFY, true)) return false;
  const v = arg[key];
  return v === undefined || v === '' ? true : v === '1';
};

let seq = 0;
const post = (body) => new Promise(r => $httpAPI('POST', '/v1/mcp', body, r));

let finished = false;
function finish(payload) {
  if (finished) return;
  finished = true;
  try { $done(payload || {}); } catch (e) { console.log('DONE_ERR ' + e); }
}

// 通知开关按触发来源选
const notifyKey = () => (isHttp() ? 'NOTIFY_REQ' : isEvent() ? 'NOTIFY_EVENT' : 'NOTIFY_CRON');

const timer = setTimeout(() => {
  const msg = '内部超时 ' + (TIMEOUT - 2) + 's，已中止';
  console.log('TIMEOUT ' + msg);
  if (isHttp()) {
    finish({ response: { status: 504, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) } });
  } else if (isPanel()) {
    finish({ title: '⏱ 超时', content: msg, icon: ICON, 'icon-color': ICON_COLOR });
  } else {
    if (notifyOn(notifyKey())) $notification.post('打断连接', '⏱ 超时', msg, { 'auto-dismiss': DISMISS });
    finish({});
  }
}, (TIMEOUT - 2) * 1000);

async function mcp(name, args) {
  const res = await post({
    jsonrpc: '2.0',
    id: ++seq,
    method: 'tools/call',
    params: { name, arguments: args || {} },
  });
  if (!res) throw new Error('MCP 无返回');
  if (res.error) throw new Error((res.error && res.error.message) || JSON.stringify(res.error));
  const r = res.result;
  if (r && r.isError) {
    const e = r.content && r.content[0] && r.content[0].text;
    throw new Error(e || 'MCP 调用失败');
  }
  const c = r && r.content && r.content[0];
  if (!c || c.text === undefined) return r;
  try { return JSON.parse(c.text); } catch (e) { return c.text; }
}

const isSelf = (c) => (c.URL || '').indexOf('/v1/mcp') >= 0;
const isTrigger = (c) => isHttp() && $request && c.URL && (c.URL === $request.url);

async function listActive() {
  const r = (await mcp('list_requests', { limit: 500 })) || {};
  const all = r.requests || [];
  const seen = new Set();
  const live = [];
  for (const c of all) {
    if (c.id === undefined || c.id === null || seen.has(c.id)) continue;
    if (c.completed || c.state === 'completed' || isSelf(c) || isTrigger(c)) continue;
    seen.add(c.id);
    live.push(c);
  }
  const truncated = all.length >= 500 && (r['active-count'] || 0) > live.length;
  return { live, truncated, activeCount: r['active-count'] };
}

function buildRegex(src, label) {
  if (!src) return null;
  try { return new RegExp(src); } catch (e) { throw new Error(label + ' 不是合法正则: ' + src); }
}

// RULE 命中 + EXCLUDE 排除 + POLICY 限定
function matchConn(c, reRule, reExclude, rePolicy) {
  const rule = c.rule || '';
  const url = c.URL || c.url || '';
  const policy = c.policyName || c.originalPolicyName || '';
  const text = rule + ' ' + url;
  if (reRule && !(reRule.test(rule) || reRule.test(url))) return false;
  if (reExclude && reExclude.test(text)) return false;
  if (rePolicy && !rePolicy.test(policy)) return false;
  return true;
}

async function pool(items, conc, worker) {
  let i = 0, done = 0;
  const runners = Array.from({ length: Math.min(conc, items.length) }, async () => {
    while (i < items.length) {
      const it = items[i++];
      const ok = await worker(it);
      if (ok) done++;
    }
  });
  await Promise.all(runners);
  return done;
}

async function killByRules() {
  const reRule = buildRegex(RULE, 'RULE');
  const reExclude = buildRegex(EXCLUDE, 'EXCLUDE');
  const rePolicy = buildRegex(POLICY, 'POLICY');
  const { live, truncated, activeCount } = await listActive();
  const all = [];
  const sample = [];
  for (const c of live) {
    if (!matchConn(c, reRule, reExclude, rePolicy)) continue;
    all.push(c.id);
    if (sample.length < 5) sample.push(c.URL || c.rule || String(c.id));
  }
  const targets = all.slice(0, MAX);
  const capped = all.length > MAX;
  let killed = 0;
  if (!DRY_RUN && targets.length) {
    const errs = [];
    killed = await pool(targets, 8, async (id) => {
      try { await mcp('kill_connection', { id }); return true; }
      catch (e) {
        const m = String((e && e.message) || e);
        if (/doesn't exist|not exist|no such/i.test(m)) return true;
        errs.push(m);
        return false;
      }
    });
    if (errs.length) console.log('KILL_ERR ' + errs.slice(0, 3).join(' | '));
  }
  return {
    total: live.length,
    activeCount: activeCount === undefined ? live.length : activeCount,
    matched: all.length,
    killed,
    truncated,
    capped,
    sample,
    mode: DRY_RUN ? 'dry' : 'regex',
  };
}

// 全量：抖出站模式三次，含一次还原校验（与健康检查共用同一条重建路径）
async function killAllByFlip() {
  const before = await listActive();
  if (DRY_RUN) {
    return { total: before.live.length, matched: before.live.length, killed: 0, truncated: before.truncated, capped: false, sample: [], mode: 'dry-all' };
  }
  const cur = await reconnect();
  await new Promise(r => setTimeout(r, 300));
  const after = await listActive();
  return { total: before.live.length, matched: before.live.length, killed: Math.max(0, before.live.length - after.live.length), truncated: before.truncated, capped: false, sample: [], mode: 'all', outbound: cur };
}

function parseQuery(url) {
  const out = {};
  const i = (url || '').indexOf('?');
  if (i < 0) return out;
  for (const kv of url.slice(i + 1).split('&')) {
    const j = kv.indexOf('=');
    if (j <= 0) continue;
    const k = kv.slice(0, j);
    const v = kv.slice(j + 1);
    try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  }
  return out;
}

// ---------- 持久化 ----------
const NET_KEY = 'kill_mcp_net';
const NET_TS = 'kill_mcp_ts';
const LAST_KEY = 'kill_mcp_last';

function readJson(key) {
  try { return JSON.parse($persistentStore.read(key) || 'null'); } catch (e) { return null; }
}

function saveLast(r) {
  try {
    $persistentStore.write(JSON.stringify({ ts: Math.floor(Date.now() / 1000), killed: r.killed, matched: r.matched, mode: r.mode }), LAST_KEY);
  } catch (e) {}
}

function ago(ts) {
  const d = Math.floor(Date.now() / 1000) - ts;
  if (d < 60) return d + ' 秒前';
  if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
  if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
  return Math.floor(d / 86400) + ' 天前';
}

// ---------- 网络变化 ----------
function currentNet() {
  const n = typeof $network !== 'undefined' && $network ? $network : {};
  const w = n.wifi || {};
  if (w.bssid || w.ssid) return { kind: 'wifi', id: 'wifi:' + (w.bssid || w.ssid), label: w.ssid || 'WiFi' };
  const v4 = n.v4 || {};
  const cell = n['cellular-data'] || {};
  if (v4.primaryInterface && /^(pdp|wwan|rmnet|ccmni)/i.test(v4.primaryInterface)) {
    return { kind: 'cell', id: 'cell:' + (cell.radio || '') + ':' + (v4.primaryInterface || ''), label: '蜂窝 ' + (cell.radio || '') };
  }
  return { kind: 'other', id: 'other:' + (v4.primaryInterface || ''), label: v4.primaryInterface || '未知网络' };
}

function onNetworkChanged() {
  const cur = currentNet();
  const prev = readJson(NET_KEY);
  $persistentStore.write(JSON.stringify(cur), NET_KEY);
  if (!EVENT_MODE || EVENT_MODE === 'off' || EVENT_MODE === '#') return null;
  if (!prev || !prev.id) return null;

  let fire = false;
  let reason = '';
  if (EVENT_MODE === 'offline') {
    fire = prev.kind === 'wifi' && cur.kind !== 'wifi';
  } else if (EVENT_MODE === 'wifi') {
    fire = cur.kind === 'wifi' && prev.kind !== 'wifi';
  } else if (EVENT_MODE === 'change') {
    fire = prev.id !== cur.id;
  } else {
    // 未知取值不触发，只记录基线
    return null;
  }
  if (!fire) return null;
  reason = `${prev.label} → ${cur.label}`;

  const now = Math.floor(Date.now() / 1000);
  const last = num($persistentStore.read(NET_TS), 0);
  if (EVENT_COOLDOWN > 0 && last && now - last < EVENT_COOLDOWN) return null;
  $persistentStore.write(String(now), NET_TS);
  return { reason };
}

function summarize(r) {
  const head = DRY_RUN ? `[DRY] 匹配 ${r.matched}/${r.total}` : `已打断 ${r.killed}/${r.total}`;
  const notes = [];
  if (r.capped) notes.push(`已达上限 ${MAX}`);
  if (r.truncated) notes.push('列表被截断(>500)');
  return head + (notes.length ? ' · ' + notes.join(' · ') : '') + (r.sample.length ? '\n' + r.sample.join('\n') : '');
}

async function runKill() {
  const r = KILL_ALL ? await killAllByFlip() : await killByRules();
  saveLast(r);
  return r;
}

// ---------- 卡住检测 ----------
const HEALTH_KEY = 'kill_mcp_health_fail';

// 抖出站模式重建链路（含还原校验）；中途失败也必须把模式还原
async function reconnect() {
  const env = await mcp('get_environment', {});
  const pm = env && env.environment && typeof env.environment.ProxyMode === 'number' ? env.environment.ProxyMode : 2;
  const cur = pm === 0 ? 'direct' : pm === 1 ? 'proxy' : 'rule';
  const alt = { direct: 'proxy', proxy: 'rule', rule: 'proxy' }[cur];
  try {
    await mcp('set_outbound_mode', { mode: alt });
  } finally {
    // 无论切换是否成功，都尝试回到原模式，并复核一次
    try { await mcp('set_outbound_mode', { mode: cur }); } catch (e) { console.log('RESTORE_ERR ' + e); }
    try {
      const check = await mcp('get_environment', {});
      const now = check && check.environment ? check.environment.ProxyMode : pm;
      if (now !== pm) await mcp('set_outbound_mode', { mode: cur });
    } catch (e) { console.log('VERIFY_ERR ' + e); }
  }
  await mcp('flush_dns_cache', {});
  return cur;
}

// 探测一次，连续失败达到阈值就重建链路
async function healthCheck() {
  const url = arg.HEALTH_URL || 'http://captive.apple.com/hotspot-detect.html';
  const to = Math.max(2, num(arg.HEALTH_TIMEOUT, 5));
  const threshold = Math.max(1, num(arg.HEALTH_FAILS, 2));
  const doReconnect = arg.HEALTH_RECONNECT !== '0';

  let ok = false;
  let info = '';
  try {
    const r = await mcp('http_probe', { url, timeout: to });
    const st = r && typeof r.status === 'number' ? r.status : 0;
    ok = st >= 200 && st < 500;
    info = ok ? `HTTP ${st} · ${Math.round(r['duration-ms'] || 0)}ms` : `HTTP ${st || '无响应'}`;
  } catch (e) {
    info = '探测异常: ' + String((e && e.message) || e);
  }

  if (ok) {
    $persistentStore.write('0', HEALTH_KEY);
    return { ok: true, fails: 0, threshold, info, acted: false };
  }

  let fails = num($persistentStore.read(HEALTH_KEY), 0) + 1;
  $persistentStore.write(String(fails), HEALTH_KEY);
  if (fails < threshold) return { ok: false, fails, threshold, info, acted: false };
  // DRY 只观察：计数封顶在阈值，不动手也不清零
  if (DRY_RUN) {
    if (fails > threshold) $persistentStore.write(String(threshold), HEALTH_KEY);
    return { ok: false, fails, threshold, info, acted: false, dry: true };
  }

  $persistentStore.write('0', HEALTH_KEY);
  let mode = '';
  if (doReconnect) mode = await reconnect();
  else await mcp('flush_dns_cache', {});
  return { ok: false, fails, threshold, info, acted: true, mode };
}

!(async () => {
  // 0) 卡住检测：探测失败到阈值就重建链路
  if (arg.HEALTH === '1') {
    const h = await healthCheck();
    clearTimeout(timer);
    console.log('HEALTH ' + JSON.stringify(h));
    if (h.acted && notifyOn('NOTIFY_HEALTH')) {
      $notification.post('链路卡住', `${h.info} · 连续失败 ${h.fails} 次`, h.mode ? `已抖出站重建（${h.mode}）` : '已清空 DNS 缓存', { 'auto-dismiss': DISMISS });
    }
    finish({});
    return;
  }

  // 1) 网络变化
  if (isEvent()) {
    const ev = onNetworkChanged();
    if (!ev) { clearTimeout(timer); finish({}); return; }
    const r = await runKill();
    const msg = summarize(r);
    console.log('RESULT ' + JSON.stringify(r));
    clearTimeout(timer);
    if (notifyOn('NOTIFY_EVENT')) $notification.post('网络变化', ev.reason, msg, { 'auto-dismiss': DISMISS });
    finish({});
    return;
  }

  // 2) 面板未点击：展示活跃数与命中数
  if (isPanel() && $trigger !== 'button') {
    const { live, truncated } = await listActive();
    let hit = 0;
    let err = '';
    try {
      const reRule = buildRegex(RULE, 'RULE');
      const reExclude = buildRegex(EXCLUDE, 'EXCLUDE');
      const rePolicy = buildRegex(POLICY, 'POLICY');
      hit = live.filter(c => matchConn(c, reRule, reExclude, rePolicy)).length;
    } catch (e) {
      err = String((e && e.message) || e);
    }
    const stat = readJson(LAST_KEY);
    clearTimeout(timer);
    finish({
      title: err ? `活跃 ${live.length}${truncated ? '+' : ''}` : `活跃 ${live.length}${truncated ? '+' : ''} · 命中 ${hit}`,
      content: [
        err ? '⚠ ' + err : (KILL_ALL ? '点击全量打断（含 UDP/QUIC）' : `点击打断 ${RULE}`),
        stat ? `上次 ${stat.killed}/${stat.matched} · ${ago(stat.ts)}` : '',
      ].filter(Boolean).join('\n'),
      icon: ICON,
      'icon-color': ICON_COLOR,
    });
    return;
  }

  const r = await runKill();
  const msg = summarize(r);
  console.log('RESULT ' + JSON.stringify(r));
  clearTimeout(timer);

  if (isPanel()) {
    if (!DRY_RUN && notifyOn('NOTIFY_REQ')) $notification.post('打断连接', 'MCP 面板', msg, { 'auto-dismiss': DISMISS });
    finish({ title: DRY_RUN ? `[DRY] 命中 ${r.matched}` : `已打断 ${r.killed}`, content: msg, icon: ICON, 'icon-color': ICON_COLOR });
    return;
  }
  if (isHttp()) {
    if (notifyOn('NOTIFY_REQ')) $notification.post('打断连接', '请求触发', msg, { 'auto-dismiss': DISMISS });
    finish({ response: { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(r) } });
    return;
  }
  if (notifyOn('NOTIFY_CRON')) $notification.post('打断连接', DRY_RUN ? 'DRY RUN' : '定时任务', msg, { 'auto-dismiss': DISMISS });
  finish({});
})().catch(e => {
  clearTimeout(timer);
  const msg = (e && e.message) || String(e);
  console.log('ERR ' + msg);
  if (isHttp()) {
    finish({ response: { status: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) } });
  } else if (isPanel()) {
    finish({ title: '❌ 失败', content: msg, icon: ICON, 'icon-color': ICON_COLOR });
  } else {
    if (notifyOn(notifyKey())) $notification.post('打断连接', '❌ 失败', msg, { 'auto-dismiss': DISMISS });
    finish({});
  }
});