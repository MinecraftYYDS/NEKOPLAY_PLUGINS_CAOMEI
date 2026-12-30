// @id connect
// @name NEKOPLAY Connect
// @type feature
// @version 0.1.0
// @api 4
// @background true
// @permissions network, lan, storage, player.control, player.remote, backup.snapshot, accounts.migrate
// @requires net.pair, net.session, device.identity, storage.secure, player.snapshot, player.items, player.execute, player.resolveTrack, player.remote, player.handoffTx, ui.prompt, ui.confirm, ui.choose
// @author Caomei
// @desc 通过自建服务器遥控其他设备、播放接力和跨端续播
// @details 在多端互联页面配对服务器，然后在原生播放设备面板控制其他设备。
// @details 支持手动配置快照与加密账号迁移；账号迁移需要 HTTPS 服务器。

const required = ['net.pair', 'net.session', 'device.identity', 'storage.secure', 'player.snapshot',
  'player.items', 'player.execute', 'player.resolveTrack', 'player.remote', 'player.handoffTx', 'ui.prompt', 'ui.confirm', 'ui.choose'];
const supported = required.every(x => nk.host.has(x));
const protocol = 'nk-connect.v1';
let config = Object.assign({ url: '', name: '', control: true }, nk.store.get('connect') || {});
let token = '';
let ws = null;
let state = 'closed';
let devices = [];
let lastError = '';
let sequence = 0;
let generation = 0;
let publishing = false;
let dirty = false;
let transferring = false;
let timer = null;
let updates = Promise.resolve();
let commands = Promise.resolve();
let publishedQueue = '';
const providers = new Map();
const snapshots = new Map();
const pending = new Map();
const transactions = new Map();
const queueTransfers = new Map();

function identity() {
  const me = nk.device.identity();
  return { id: me.id, name: config.name || me.name.slice(0, 40), platform: nk.host.platform, control: config.control };
}

function save() { nk.store.set('connect', config); }
function refresh() { nk.ui.refresh(); }
function errorText(e) { return e && e.message || String(e); }
function failure(message) { return { ok: false, message }; }

function serverUrl(value) {
  const url = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d+)?$/i.test(url)) throw new Error('请输入 HTTP 或 HTTPS 服务器地址（不含路径）');
  return url;
}

async function api(path, method, body, unauthenticated) {
  const headers = unauthenticated ? {} : { Authorization: 'Bearer ' + token };
  const r = await nk.http({ url: config.url + '/api/v1/' + path, method: method || 'GET', headers, json: body, timeoutMs: 20000, redirect: false });
  if (r.status < 200 || r.status >= 300) {
    let message = '服务器请求失败 (' + r.status + ')';
    try { message = r.json().message || message; } catch (_) {}
    const error = new Error(message);
    error.status = r.status;
    throw error;
  }
  return r.json();
}

function trackRef(track) {
  if (!track) return null;
  const ref = nk.player.refOf(track);
  if (ref) return ref;
  return { title: track.title, artist: track.artist, album: track.album, duration: track.duration };
}

function wireSnapshot(s) {
  const safe = {};
  for (const key of ['sessionId', 'rev', 'queueRev', 'at', 'playing', 'loading', 'want', 'ready',
    'index', 'itemId', 'items', 'mode', 'fm', 'position', 'duration', 'queueSize', 'volume']) {
    if (s[key] !== undefined) safe[key] = s[key];
  }
  safe.track = trackRef(s.track);
  if (s.queue) safe.queue = s.queue.map(trackRef);
  return safe;
}

async function publish() {
  if (state !== 'open') return;
  dirty = true;
  if (publishing) return;
  publishing = true;
  const current = generation;
  try {
    while (dirty && state === 'open' && current === generation) {
      dirty = false;
      let snapshot = nk.player.snapshot({ queue: false });
      const key = snapshot.sessionId + ':' + snapshot.queueRev;
      if (key !== publishedQueue) snapshot = nk.player.snapshot({ queue: true });
      try {
        await api('playback/' + identity().id, 'PUT', wireSnapshot(snapshot));
      } catch (e) {
        if (current !== generation) return;
        if (snapshot.queue) throw e;
        snapshot = nk.player.snapshot({ queue: true });
        await api('playback/' + identity().id, 'PUT', wireSnapshot(snapshot));
      }
      if (current === generation) publishedQueue = snapshot.sessionId + ':' + snapshot.queueRev;
    }
  } catch (e) {
    lastError = errorText(e);
    refresh();
  } finally {
    publishing = false;
    if (current !== generation && dirty && state === 'open') publish();
  }
}

function settlePending(reason) {
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, uncertain: true, message: reason });
  }
  pending.clear();
}

function request(target, data, timeout) {
  return new Promise(resolve => {
    if (!ws || state !== 'open') { resolve(failure('服务器未连接')); return; }
    const id = identity().id + '-' + Date.now() + '-' + (++sequence);
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, uncertain: true, message: '设备没有回应，执行结果未知' });
    }, timeout || 6500);
    pending.set(id, { resolve, timer, target });
    if (!ws.send({ type: 'request', id, target, data })) {
      clearTimeout(timer);
      pending.delete(id);
      resolve(failure('发送失败'));
    }
  });
}

async function updateProvider(d, snapshot) {
  const key = d.id;
  if (!d.online) {
    if (providers.has(key)) await nk.player.session.update(providers.get(key), { connected: false, error: '设备离线' });
    return;
  }
  if (!snapshot) return;
  const ops = d.control ? ['play', 'pause', 'toggle', 'next', 'prev', 'seek', 'playItem', 'add', 'remove', 'move', 'clearUpcoming', 'replace', 'replacePage', 'mode'] : [];
  const actions = d.control ? [{ id: 'here', label: '在此设备播放' }] : [];
  const info = { name: d.name, platform: d.platform, connected: d.control, ops, actions, snapshot };
  if (providers.has(key)) await nk.player.session.update(providers.get(key), info);
  else providers.set(key, await nk.player.session.registerProvider(info));
}

async function fetchSnapshot(id) {
  const current = generation;
  const snapshot = await api('playback/' + id);
  if (current !== generation) return null;
  const previous = snapshots.get(id);
  if (previous && previous.sessionId === snapshot.sessionId && previous.rev > snapshot.rev) return previous;
  snapshots.set(id, snapshot);
  return snapshot;
}

async function updateDevices(list) {
  const self = identity().id;
  devices = list.filter(d => d.id !== self);
  for (const [id, sid] of providers) {
    if (!devices.some(d => d.id === id)) {
      await nk.player.session.unregister(sid);
      providers.delete(id);
      snapshots.delete(id);
    }
  }
  for (const d of devices) {
    let snapshot = snapshots.get(d.id);
    try { snapshot = await fetchSnapshot(d.id); } catch (_) {}
    await updateProvider(d, snapshot);
  }
  refresh();
}

async function incomingSnapshot(id, lite) {
  const d = devices.find(x => x.id === id);
  if (!d || !d.online) return;
  let snapshot = snapshots.get(id);
  let update = lite;
  if (!snapshot || snapshot.sessionId !== lite.sessionId || snapshot.queueRev !== lite.queueRev) {
    snapshot = await fetchSnapshot(id);
    update = snapshot;
  } else if (snapshot.rev <= lite.rev) {
    snapshot = Object.assign({}, snapshot, lite);
    snapshots.set(id, snapshot);
  } else return;
  await updateProvider(d, providers.has(id) ? update : snapshot);
  refresh();
}

async function executeCommand(cmd, from) {
  if (cmd.op === 'replacePage') {
    const now = Date.now();
    let transfer = queueTransfers.get(from);
    if (cmd.offset === 0) {
      transfer = { id: cmd.transfer, total: cmd.total, tracks: [], index: cmd.index, mode: cmd.mode, expect: cmd.expect, expires: now + 60000 };
      queueTransfers.set(from, transfer);
    }
    if (!transfer || transfer.id !== cmd.transfer || transfer.expires < now ||
        transfer.total !== cmd.total || !Number.isInteger(cmd.total) || cmd.total <= 0 || cmd.total > 20000 ||
        !Array.isArray(cmd.tracks) || cmd.tracks.length > 500 || cmd.tracks.length === 0 ||
        cmd.offset !== transfer.tracks.length || cmd.offset + cmd.tracks.length > transfer.total) {
      queueTransfers.delete(from);
      return failure('队列分片无效或已过期');
    }
    transfer.tracks.push(...cmd.tracks);
    transfer.expires = now + 60000;
    if (transfer.tracks.length < transfer.total) return { ok: true };
    queueTransfers.delete(from);
    cmd = { op: 'replace', tracks: transfer.tracks, index: transfer.index, mode: transfer.mode, expect: transfer.expect };
  }
  const ops = ['play', 'pause', 'toggle', 'next', 'prev', 'seek', 'playItem', 'add', 'remove', 'move', 'clearUpcoming', 'replace', 'mode'];
  if (!ops.includes(cmd.op)) return failure('不支持的播放操作');
  const result = await nk.player.execute(cmd);
  if (result.snapshot) result.snapshot = wireSnapshot(result.snapshot);
  publish();
  return result;
}

async function handleRequest(data, from) {
  if (!data || typeof data !== 'object') return failure('无效请求');
  if (data.kind === 'recipient') {
    if (!nk.host.has('accounts.migrate') || !config.url.startsWith('https://')) return failure('账号迁移需要 HTTPS 和宿主支持');
    return { ok: true, recipient: await nk.accounts.recipient() };
  }
  if (!config.control) return failure('本机已禁止远程控制');
  if (data.kind === 'command') {
    if (transactions.size) return failure('本机正在进行播放接力');
    return executeCommand(data.command, from);
  }
  const txId = data.txId;
  if (data.kind === 'freeze') {
    if (transferring) return failure('本机正在进行播放接力');
    const before = nk.player.snapshot({ queue: false });
    if (before.sessionId !== data.sessionId || before.itemId !== data.itemId || before.queueRev !== data.queueRev) return failure('播放队列已经变化，请重试');
    const existing = transactions.get(txId);
    if (existing && existing.from !== from) return failure('事务不匹配');
    if (!existing && [...transactions.values()].some(t => t.frozen)) return failure('已有待确认的播放接力，请在插件页面解除接力锁定');
    transactions.set(txId, { from, frozen: true });
    const f = await nk.player.handoff.freeze({ txId, expect: { item: data.itemId, queueRev: data.queueRev } });
    if (!f.ok) { transactions.delete(txId); return f; }
    transactions.set(txId, { from, frozen: true, item: data.itemId, queueRev: data.queueRev });
    const safe = Object.assign({}, f);
    // The prepared target already has this exact queue. Avoid sending it twice.
    delete safe.tracks;
    delete safe.snapshot;
    publish();
    return safe;
  }
  const tx = transactions.get(txId);
  if (!tx || tx.from !== from) return failure('事务不存在或已结束');
  if (data.kind === 'abort') {
    const current = nk.player.snapshot({ queue: false });
    const resume = current.itemId === tx.item && current.queueRev === tx.queueRev && !current.playing;
    const r = await nk.player.handoff.abort({ txId, role: 'source', resume });
    transactions.delete(txId);
    publish();
    return r;
  }
  if (data.kind === 'complete') {
    transactions.delete(txId);
    return { ok: true };
  }
  return failure('未知请求');
}

async function receive(data) {
  const m = JSON.parse(data);
  if (m.type === 'result') {
    const p = pending.get(m.id);
    if (!p || (m.from && m.from !== p.target)) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    p.resolve(m.data);
  } else if (m.type === 'request') {
    const current = generation;
    const work = commands.catch(() => {}).then(async () => {
      if (current !== generation) return;
      let result;
      try { result = await handleRequest(m.data, m.from); } catch (e) { result = failure(errorText(e)); }
      if (ws && current === generation) ws.send({ type: 'result', id: m.id, data: result });
    });
    commands = work;
    await work;
  } else if (m.type === 'devices.update') {
    const current = generation;
    const work = updates.catch(() => {}).then(() => current === generation ? updateDevices(m.data) : null);
    updates = work;
    await work;
  } else if (m.type === 'player.snapshot') {
    const current = generation;
    const work = updates.catch(() => {}).then(() => current === generation ? incomingSnapshot(m.from, m.data) : null);
    updates = work;
    await work;
  }
}

async function connect() {
  if (!supported || !config.url || ws) return;
  token = await nk.secureStorage.get('connectToken');
  if (!token) return;
  const current = ++generation;
  const socket = nk.net.session(config.url.replace(/^http/, 'ws') + '/api/v1/ws', {
    protocols: [protocol], headers: { Authorization: 'Bearer ' + token }
  });
  ws = socket;
  socket.onOpen = () => {
    if (current !== generation) return;
    state = 'open';
    publishedQueue = '';
    lastError = '';
    api('devices/' + identity().id, 'PATCH', identity()).catch(e => { lastError = errorText(e); refresh(); });
    publish();
    refresh();
  };
  socket.onMessage = (data, binary) => {
    if (current !== generation || binary) return;
    receive(data).catch(e => { lastError = errorText(e); refresh(); });
  };
  socket.onState = value => {
    if (current !== generation) return;
    state = value;
    if (value !== 'open') {
      settlePending('连接中断，执行结果未知');
      queueTransfers.clear();
      for (const sid of providers.values()) nk.player.session.update(sid, { connected: false, error: '服务器已断开' });
    }
    refresh();
  };
  socket.onClose = e => {
    if (current !== generation) return;
    if (!e.willRetry && state !== 'suspended') {
      lastError = e.reason || '连接已关闭';
      ws = null;
    }
    refresh();
  };
  if (timer === null) timer = setInterval(() => publish(), 10000);
}

async function disconnect() {
  ++generation;
  if (ws) ws.close();
  ws = null;
  publishedQueue = '';
  state = 'closed';
  settlePending('连接已关闭');
  queueTransfers.clear();
  if (timer !== null) clearInterval(timer);
  timer = null;
  await updates.catch(() => {});
  for (const sid of providers.values()) await nk.player.session.unregister(sid);
  providers.clear();
  snapshots.clear();
  devices = [];
}

async function pair(scanned) {
  let code;
  let address;
  if (scanned) {
    const input = await nk.ui.qr.read({ title: '读取另一台设备显示的配对二维码' });
    if (!input) return;
    const match = /^(https?:\/\/[^?]+)\?code=([0-9a-f]{12})$/i.exec(input.trim());
    if (!match) throw new Error('无法识别配对二维码，请手动填写服务器地址和配对码');
    address = match[1];
    code = match[2];
  } else {
    address = await nk.ui.prompt('服务器地址', { value: config.url, hint: 'http://192.168.1.100:8765' });
  }
  if (!address) return;
  const url = serverUrl(address);
  if (!(await nk.net.pair(url))) return;
  if (!code) code = await nk.ui.prompt('一次性配对码', { hint: '从服务器管理页面获取' });
  if (!code) return;
  const previousUrl = config.url;
  await disconnect();
  config.url = url;
  try {
    const info = await api('info', 'GET', undefined, true);
    if (info.protocol !== protocol) throw new Error('服务器协议不兼容');
    const result = await api('pair', 'POST', Object.assign(identity(), { code: code.trim() }), true);
    await nk.secureStorage.set('connectToken', result.token);
    save();
  } catch (e) {
    config.url = previousUrl;
    await connect();
    throw e;
  }
  await connect();
}

function refs(snapshot) {
  return (snapshot.queue || []).map(t => t && t.kind ? t : null);
}

async function playableRefs(snapshot) {
  const tracks = refs(snapshot);
  if (nk.host.has('player.matchTrack') && snapshot.track) {
    const matched = await nk.player.matchTrack(snapshot.track);
    if (matched.level === 'same' || matched.level === 'sure') {
      const ref = nk.player.refOf(matched.track);
      if (ref) tracks[snapshot.index] = ref;
    }
  }
  return tracks;
}

async function showLocalAfterHandoff(d) {
  const target = await nk.player.session.target();
  const sid = providers.get(d.id);
  if (!sid || target.kind !== 'remote' || target.session !== sid) return;
  const work = updates.catch(() => {}).then(async () => {
    if (providers.get(d.id) !== sid) return;
    await nk.player.session.unregister(sid, { message: '播放已接力到本机' });
    providers.delete(d.id);
    const current = devices.find(x => x.id === d.id);
    if (current) await updateProvider(current, snapshots.get(d.id));
  });
  updates = work;
  await work;
}

async function handoff(d) {
  if (transferring) return failure('已有播放接力正在进行');
  transferring = true;
  let p = null;
  try {
    const s = await fetchSnapshot(d.id);
    if (!s || !s.track) return failure('没有可以接力的曲目');
    let tracks = refs(s);
    if (!d.online) {
      tracks = await playableRefs(s);
      if (!tracks[s.index]) return failure('当前歌曲无法在其他设备解析');
      const result = await nk.player.handoff.takeover({ tracks, index: s.index, position: s.position, mode: s.mode });
      if (result.ok) await showLocalAfterHandoff(d);
      return result;
    }
    if (tracks[s.index]) p = await nk.player.handoff.prepareTx({ tracks, index: s.index, ttl: 120000 });
    if (!p || !p.ok || p.warning === 'trial_only') {
      if (p && p.ok) await nk.player.handoff.abort({ txId: p.txId });
      tracks = await playableRefs(s);
      if (!tracks[s.index]) return failure('当前歌曲无法在其他设备解析');
      p = await nk.player.handoff.prepareTx({ tracks, index: s.index, ttl: 120000 });
    }
    if (!p.ok) return p;
    if (p.warning === 'trial_only') {
      await nk.player.handoff.abort({ txId: p.txId });
      return failure('目标设备只能试听该曲目');
    }
    const frozen = await request(d.id, { kind: 'freeze', txId: p.txId, sessionId: s.sessionId, itemId: s.itemId, queueRev: s.queueRev }, 30000);
    if (!frozen.ok) {
      await nk.player.handoff.abort({ txId: p.txId });
      if (frozen.uncertain) await request(d.id, { kind: 'abort', txId: p.txId }, 30000);
      return frozen;
    }
    let committed = await nk.player.handoff.commit({ txId: p.txId, snapshot: frozen });
    if (!committed.ok) {
      const status = await nk.player.handoff.status(p.txId);
      if (status.state === 'committed') committed = { ok: true };
      else if (status.state === 'failed' || status.state === 'aborted' || status.state === 'expired') {
        await request(d.id, { kind: 'abort', txId: p.txId }, 30000);
      } else return failure('接力结果未知，请检查两台设备的播放状态');
    }
    if (committed.ok) {
      await request(d.id, { kind: 'complete', txId: p.txId });
      publish();
      await showLocalAfterHandoff(d);
    }
    return committed;
  } catch (e) {
    return failure(errorText(e));
  } finally {
    transferring = false;
    refresh();
  }
}

async function chooseDevice(title, onlineOnly) {
  const list = devices.filter(d => !onlineOnly || d.online);
  if (!onlineOnly) list.unshift(identity());
  if (!list.length) throw new Error('没有可用设备');
  return nk.ui.choose(title, list.map(d => ({ id: d.id, label: d.name })));
}

async function sendSnapshot() {
  const target = await chooseDevice('将配置快照保存到哪台设备？', false);
  if (!target) return;
  const r = await nk.backup.create({ scopes: ['settings', 'skins', 'plugins', 'library', 'recents', 'stats'] });
  if (!r.ok) throw new Error(r.reason || '创建快照失败');
  await api('files', 'POST', { kind: 'snapshot', target, body: r.snapshot });
  nk.ui.toast('配置快照已保存');
}

async function sendAccount() {
  if (!config.url.startsWith('https://')) throw new Error('账号迁移需要 HTTPS 服务器');
  const target = await chooseDevice('迁移账号到哪台设备？', true);
  if (!target) return;
  const r = await request(target, { kind: 'recipient' });
  if (!r.ok) throw new Error(r.message || '无法获取接收设备公钥');
  const out = await nk.accounts.exportEncrypted(null, r.recipient);
  if (!out.ok) throw new Error(out.reason || '账号导出失败');
  await api('files', 'POST', { kind: 'account', target, body: out.envelope });
  nk.ui.toast('加密账号已发送，请在目标设备确认导入');
}

async function receiveFile() {
  const list = await api('files');
  if (!list.length) throw new Error('没有待接收的文件');
  const id = await nk.ui.choose('配置快照与账号迁移', list.slice(0, 50).map(f => ({
    id: f.id, label: (f.kind === 'snapshot' ? '配置快照' : '账号迁移') + ' · ' +
      ((devices.find(d => d.id === f.from) || {}).name || '本机'),
    sub: new Date(f.at).toLocaleString()
  })));
  if (!id) return;
  const file = list.find(f => f.id === id);
  const action = await nk.ui.choose('选择操作', [{ id: 'import', label: '预览并导入' }, { id: 'delete', label: '删除' }]);
  if (action === 'delete') {
    if (await nk.ui.confirm('删除同步文件？', '删除后不能恢复。')) await api('files/' + id, 'DELETE');
    return;
  }
  if (action !== 'import') return;
  if (file.kind === 'account' && !config.url.startsWith('https://')) throw new Error('账号迁移需要 HTTPS 服务器');
  const data = await api('files/' + id);
  if (file.kind === 'snapshot') {
    if (!nk.host.has('backup.snapshot')) throw new Error('宿主不支持配置快照');
    const info = await nk.backup.inspect(data);
    if (!info.ok) throw new Error('无法识别快照');
    const result = await nk.backup.restore(data);
    nk.ui.toast(result.ok ? '配置恢复完成' : result.reason || '恢复未完成');
  } else {
    if (!nk.host.has('accounts.migrate')) throw new Error('宿主不支持账号迁移');
    const result = await nk.accounts.importEncrypted(data);
    if (result.ok) {
      await api('files/' + id, 'DELETE');
      nk.ui.toast('账号导入完成，请检查登录状态');
    }
  }
}

nk.registerFeature({
  entries: [{ id: 'connect', title: '多端互联', icon: 'cloud', where: ['nav'] }],
  render() {
    if (!supported) return { type: 'text', text: '需要更新 NEKOPLAY：当前版本缺少多设备互联接口。' };
    const children = [
      { type: 'text', text: 'NEKOPLAY Connect', size: 26, weight: 800 },
      { type: 'text', text: state === 'open' ? '已连接 · ' + config.url : '未连接 · ' + (config.url || '请先配对服务器'), tone: 'sub' },
      { type: 'row', gap: 8, children: [
        { type: 'button', text: '配对服务器', primary: true, action: 'pair' },
        { type: 'button', text: '重新连接', action: 'reconnect' },
        { type: 'button', text: '解除配对', action: 'unpair' }
      ] },
      { type: 'switch', label: '允许其他设备控制本机', value: config.control, action: 'control' },
      { type: 'button', text: '修改本机名称', action: 'rename' },
      { type: 'button', text: '添加设备', action: 'code' },
      { type: 'divider' },
      { type: 'text', text: '我的设备', size: 19, weight: 700 }
    ];
    if (lastError) children.push({ type: 'text', text: lastError, tone: 'sub' });
    if (nk.host.has('ui.qr')) children.push({ type: 'button', text: '读取配对二维码', action: 'scan' });
    if (state === 'open') {
      if (nk.host.has('backup.snapshot')) children.push({ type: 'button', text: '发送配置快照', action: 'snapshot' });
      if (nk.host.has('accounts.migrate')) children.push({ type: 'button', text: '迁移音源账号', action: 'account' });
      children.push({ type: 'button', text: '同步文件', action: 'files' });
    }
    if (transactions.size) children.push({ type: 'button', text: '解除接力锁定', action: 'unlock' });
    for (const d of devices) {
      const s = snapshots.get(d.id);
      children.push({ type: 'item', title: d.name, sub: (d.online ? '在线' : '离线') + (s && s.track ? ' · ' + s.track.title : ''),
        trailing: transferring ? '接力中' : '在此设备播放', action: 'handoff', payload: { id: d.id } });
    }
    return { type: 'column', gap: 12, children };
  },
  async onAction(action, payload) {
    if (!supported) return { toast: '请更新 NEKOPLAY' };
    try {
      if (action === 'pair') await pair();
      else if (action === 'scan') await pair(true);
      else if (action === 'reconnect') { await disconnect(); await connect(); }
      else if (action === 'unpair') {
        if (!await nk.ui.confirm('解除配对？', '将撤销本机的服务器凭证。')) return {};
        if (token) {
          try { await api('devices/' + identity().id, 'DELETE'); }
          catch (e) {
            if (e.status !== 401 && !await nk.ui.confirm('服务器无法撤销凭证', '是否仍清除本机配对？之后可在服务器管理页面移除旧设备。')) return {};
          }
        }
        await disconnect();
        await nk.secureStorage.remove('connectToken');
        await nk.net.unpair(config.url);
        token = '';
        config.url = '';
        save();
      } else if (action === 'control' || action === 'rename') {
        if (action === 'control') config.control = !!payload.value;
        else {
          const name = await nk.ui.prompt('设备名称', { value: identity().name });
          if (name && name.trim()) config.name = name.trim().slice(0, 40);
        }
        save();
        if (token) await api('devices/' + identity().id, 'PATCH', identity());
      } else if (action === 'unlock') {
        if (await nk.ui.confirm('解除接力锁定？', '请先确认另一台设备的播放状态。解除后不会自动恢复本机播放。')) transactions.clear();
      } else if (action === 'code') {
        const r = await api('pair/code', 'POST');
        if (nk.host.has('ui.qr')) await nk.ui.qr.show(config.url + '?code=' + r.code, { title: '添加设备', code: r.code, sub: '五分钟内有效' });
        else await nk.ui.confirm('配对码', r.code);
      } else if (action === 'snapshot') await sendSnapshot();
      else if (action === 'account') await sendAccount();
      else if (action === 'files') await receiveFile();
      else if (action === 'handoff') {
        const d = devices.find(x => x.id === payload.id);
        if (!d) return { toast: '设备不存在' };
        const result = await handoff(d);
        return { toast: result.ok ? '播放接力完成' : result.message || result.reason || '接力失败' };
      }
      return {};
    } catch (e) { return { toast: errorText(e) }; }
  },
  onPlayerChange() { if (supported) publish(); },
  onLifecycle(e) {
    if (!supported) return;
    if (e.type === 'disable' || e.type === 'uninstall') return disconnect();
    if (e.type === 'foreground' || (e.type === 'network' && e.online)) {
      if (!ws) return connect();
      publish();
    }
  },
  async onRemoteCommand(cmd) {
    const entry = [...providers].find(([, sid]) => sid === cmd.session);
    if (!entry) return failure('设备不存在');
    const d = devices.find(x => x.id === entry[0]);
    if (!d || !d.control) return failure('设备不允许远程控制');
    if (cmd.op === 'action' && cmd.id === 'here') {
      handoff(d).then(result => nk.ui.toast(result.ok ? '播放接力完成' : result.message || result.reason || '接力失败'));
      return { ok: true };
    }
    const command = Object.assign({}, cmd);
    delete command.session;
    const s = snapshots.get(d.id);
    if (s && !command.expect) command.expect = { item: s.itemId, queueRev: s.queueRev };
    return request(d.id, { kind: 'command', command });
  }
});

if (supported && config.url) connect().catch(e => { lastError = errorText(e); refresh(); });
