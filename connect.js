// @id connect
// @name NEKOPLAY Connect
// @type feature
// @version 0.2.5
// @api 4
// @background true
// @permissions network, lan, storage, player.control, player.remote, backup.snapshot, accounts.migrate
// @requires net.pair, net.session, device.identity, storage.secure, player.snapshot, player.items, player.execute, player.resolveTrack, player.remote@3, player.handoffTx, ui.prompt, ui.confirm, ui.choose
// @author Caomei
// @desc 多设备共享同一播放会话，切换播放设备时无缝接力
// @details 在多端互联页面配对服务器，然后在原生播放设备面板切换声音输出设备。
// @details 支持手动配置快照与加密账号迁移；账号迁移需要 HTTPS 服务器。
// @details 支持服务器时钟校准，补偿控制端歌词和进度显示的网络延迟。
// @details Android 支持通过宿主后台同步服务保持连接；不播放音频时受宿主 30 分钟限制。

const required = ['net.pair', 'net.session', 'device.identity', 'storage.secure', 'player.snapshot',
  'player.items', 'player.execute', 'player.resolveTrack', 'player.remote@3', 'player.handoffTx', 'ui.prompt', 'ui.confirm', 'ui.choose'];
const supported = required.every(x => nk.host.has(x));
const protocol = 'nk-connect.v1';
const android = nk.host.platform === 'android';
const backgroundSupported = android && nk.host.has('player.queues@2');
const backgroundSlot = 'connect_background';
let config = Object.assign({ url: '', name: '', control: true, localOnly: false, keepBackground: true }, nk.store.get('connect') || {});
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
let session = null;
let sessionReady = false;
let silencePending = false;
let selectionTimer = null;
let lastSelectedOwner = '';
let leaving = false;
let recovering = false;
const clockInterval = 30000;
const clockMaxAge = 120000;
let clock = null;
let clockSupported = null;
let clockTask = null;
let clockCycle = 0;
let clockAttempt = null;
let backgroundWork = Promise.resolve();
let backgroundHolding = false;
let backgroundError = '';
let returningFromBackgroundSlot = null;
let lastLocalPlaying = false;
const providers = new Map();
const castProviders = new Set();
const snapshots = new Map();
const pending = new Map();
const transactions = new Map();
const queueTransfers = new Map();
const preparations = new Map();

function identity() {
  const me = nk.device.identity();
  return { id: me.id, name: config.name || me.name.slice(0, 40), platform: nk.host.platform, control: config.control };
}

function save() { nk.store.set('connect', config); }
function refresh() { nk.ui.refresh(); }
function errorText(e) { return e && e.message || String(e); }
function failure(message) { return { ok: false, message }; }

function backgroundQueueActive() {
  return backgroundSupported && backgroundHolding && nk.player.snapshot({ slot: backgroundSlot, queue: false }).active;
}

async function returnFromBackgroundQueue() {
  if (returningFromBackgroundSlot) return returningFromBackgroundSlot;
  if (!backgroundQueueActive()) return;
  // This is a parked status slot for the host's SyncHold service, never a
  // music queue. If opened in the UI, immediately return to the user's queue.
  const play = !!session && session.owner === identity().id && lastLocalPlaying;
  const work = (async () => {
    const result = await nk.player.execute({ slot: backgroundSlot, op: 'leaveQueue', play });
    if (!result.ok) throw new Error(result.message || '无法返回原播放队列');
  })();
  returningFromBackgroundSlot = work;
  try {
    await work;
  } finally { returningFromBackgroundSlot = null; }
}

function setBackgroundHold(keep) {
  if (!backgroundSupported) return Promise.resolve();
  const current = generation;
  const work = backgroundWork.catch(() => {}).then(async () => {
    if (current !== generation) return;
    const enabled = keep && config.keepBackground && !config.localOnly && !!token && !!config.url;
    const snapshot = nk.player.snapshot({ slot: backgroundSlot, queue: false });
    if (!enabled) {
      if (snapshot.open) {
        const result = await nk.player.execute({ slot: backgroundSlot, op: 'closeQueue' });
        if (!result.ok) throw new Error(result.message || '关闭后台同步失败');
      }
      backgroundHolding = false;
      backgroundError = '';
      refresh();
      return;
    }
    if (!snapshot.open) {
      const opened = await nk.player.execute({ slot: backgroundSlot, op: 'openQueue', use: false, locked: true });
      if (!opened.ok) throw new Error(opened.message || '无法打开后台同步状态');
    }
    const text = state === 'open' ? '在线' : state === 'suspended' ? '等待前台' : '连接中';
    const result = await nk.player.execute({
      slot: backgroundSlot, op: 'queueStatus', tone: state === 'open' ? 'ok' : 'busy', text, live: true
    });
    if (!result.ok) throw new Error(result.message || '宿主未接受后台同步请求');
    backgroundHolding = true;
    backgroundError = '';
    refresh();
  }).catch(e => {
    backgroundHolding = false;
    backgroundError = errorText(e);
    refresh();
  });
  backgroundWork = work;
  return work;
}

function playbackOwnerMessage() {
  if (!session || !session.owner) return '尚未选择播放设备';
  if (session.transfer) return '正在切换播放设备';
  if (session.owner === identity().id) return '当前播放设备：本机（' + identity().name + '）';
  const owner = devices.find(d => d.id === session.owner);
  return owner ? '当前播放设备：' + owner.name : '当前播放设备已更新';
}

function serverUrl(value) {
  const url = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d+)?$/i.test(url)) throw new Error('请输入 HTTP 或 HTTPS 服务器地址（不含路径）');
  return url;
}

async function api(path, method, body, unauthenticated, timeoutMs) {
  const headers = unauthenticated ? {} : { Authorization: 'Bearer ' + token };
  const r = await nk.http({ url: config.url + '/api/v1/' + path, method: method || 'GET', headers, json: body, timeoutMs: timeoutMs || 20000, redirect: false });
  if (r.status < 200 || r.status >= 300) {
    let message = '服务器请求失败 (' + r.status + ')';
    try { message = r.json().message || message; } catch (_) {}
    const error = new Error(message);
    error.status = r.status;
    throw error;
  }
  return r.json();
}

function monotonicNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function serverNow() {
  if (!clock) return null;
  const elapsed = monotonicNow() - clock.monoAt;
  if (elapsed < 0 || elapsed > clockMaxAge) return null;
  return clock.serverAt + elapsed;
}

function resetClock() {
  ++clockCycle;
  clock = null;
  clockSupported = null;
  clockTask = null;
  clockAttempt = null;
}

async function clockProbe() {
  const sent = monotonicNow();
  const wallSent = Date.now();
  const reply = await api('time', 'GET', undefined, true, 3000);
  const received = monotonicNow();
  const wallReceived = Date.now();
  const elapsed = received - sent;
  const processing = reply.sentAt - reply.receivedAt;
  if (!Number.isFinite(reply.receivedAt) || !Number.isFinite(reply.sentAt) ||
      elapsed < 0 || elapsed > 3000 || processing < 0 || processing > elapsed + 2 ||
      Math.abs(wallReceived - wallSent - elapsed) > 100) return null;
  const rtt = Math.max(0, elapsed - processing);
  // NTP-style midpoint estimate at the instant the reply reaches this device.
  return { rtt, serverAt: reply.sentAt + rtt / 2, monoAt: received };
}

async function syncClock(force) {
  if (state !== 'open' || clockSupported === false) return;
  if (clockTask) return clockTask;
  const now = monotonicNow();
  const age = clockAttempt === null ? Infinity : now - clockAttempt;
  if (!force && age >= 0 && age < clockInterval) return;
  clockAttempt = now;
  const cycle = clockCycle;
  const current = generation;
  const task = (async () => {
    const valid = [];
    const count = clock ? 3 : 5;
    for (let i = 0; i < count; i++) {
      if (cycle !== clockCycle || current !== generation || state !== 'open') return;
      try {
        const sample = await clockProbe();
        if (sample) valid.push(sample);
      } catch (e) {
        if (cycle !== clockCycle || current !== generation) return;
        if (e.status === 404 || e.status === 405) {
          clockSupported = false;
          clock = null;
          break;
        }
        // A disconnected network should not hold up the playback session.
        if (!valid.length && i >= 1) break;
      }
    }
    if (cycle !== clockCycle || current !== generation || state !== 'open') return;
    if (valid.length) {
      valid.sort((a, b) => a.rtt - b.rtt);
      clock = valid[0];
      clockSupported = true;
      // Restamp the owner's snapshot and recalibrate any displayed remote view
      // without changing its underlying cached position or queue.
      publish();
      const work = updates.catch(() => {}).then(async () => {
        if (cycle !== clockCycle || current !== generation || !session || session.transfer || session.owner === identity().id) return;
        const snapshot = snapshots.get(session.owner);
        if (!snapshot) return;
        for (const d of devices) {
          const view = Object.assign({}, snapshot);
          if (providers.has(d.id)) {
            delete view.queue;
            delete view.items;
          }
          await updateProvider(d, view);
        }
      });
      updates = work;
      await work.catch(() => {});
    }
    refresh();
  })();
  clockTask = task;
  try { await task; }
  finally { if (clockTask === task) clockTask = null; }
}

function clockStatus() {
  if (clockSupported === false) return '时钟同步：请升级服务端';
  const now = serverNow();
  if (now === null) return '时钟同步：' + (clockTask ? '正在校准' : '等待校准');
  const offset = Math.round(now - Date.now());
  return '时钟已校准 · RTT ' + Math.round(clock.rtt) + ' ms · 校正量 ' + (offset >= 0 ? '+' : '') + offset + ' ms';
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
  const now = serverNow();
  const sampleAge = Date.now() - s.at;
  if (now !== null && Number.isFinite(s.at) && sampleAge >= -100 && sampleAge <= 60000) {
    safe.sampleAt = Math.round(now - sampleAge);
  }
  return safe;
}

function presentationSnapshot(snapshot, advance) {
  if (!snapshot || !advance || !snapshot.playing || !Number.isFinite(snapshot.position)) return snapshot;
  const now = serverNow();
  const sampled = Number.isFinite(snapshot.serverAt) ? snapshot.serverAt : snapshot.sampleAt;
  if (now === null || !Number.isFinite(sampled)) return snapshot;
  const elapsed = Math.max(0, Math.min(60000, now - sampled));
  const position = snapshot.position + elapsed;
  // Copy instead of mutating: the cached position is the original sample and
  // must also remain usable for offline recovery and subsequent corrections.
  return Object.assign({}, snapshot, { position: Math.round(snapshot.duration > 0 ? Math.min(position, snapshot.duration) : position) });
}

function newerSnapshot(previous, next) {
  if (!previous || previous.sessionId !== next.sessionId) return true;
  if (previous.rev !== next.rev) return previous.rev < next.rev;
  if (Number.isFinite(previous.receivedAt) && Number.isFinite(next.receivedAt)) return previous.receivedAt <= next.receivedAt;
  const a = Number.isFinite(previous.serverAt) ? previous.serverAt : previous.sampleAt;
  const b = Number.isFinite(next.serverAt) ? next.serverAt : next.sampleAt;
  return !Number.isFinite(a) || !Number.isFinite(b) || a <= b;
}

async function publish() {
  if (recovering || state !== 'open' || !sessionReady || !session || session.transfer || session.owner !== identity().id) return;
  if (backgroundQueueActive()) {
    returnFromBackgroundQueue().catch(() => {});
    return;
  }
  dirty = true;
  if (publishing) return;
  publishing = true;
  const current = generation;
  try {
    while (dirty && !recovering && state === 'open' && current === generation && session && !session.transfer && session.owner === identity().id) {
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
  const isOwner = !!session && session.owner === key;
  const owner = devices.find(x => session && x.id === session.owner);
  const connected = !!d.online && !!d.control && (isOwner || !session || !session.owner || session.owner === identity().id || !!(owner && owner.online));
  const cast = isOwner && nk.host.has('player.remote@3');
  if (providers.has(key) && castProviders.has(key) !== cast) {
    // The host appends the name of the provider being removed, not the
    // destination device. Only describe the view that is being closed here.
    await nk.player.session.unregister(providers.get(key), {
      message: castProviders.has(key) ? '已关闭旧设备视图' : '正在更新设备视图'
    });
    providers.delete(key);
    castProviders.delete(key);
  }
  if (!snapshot) snapshot = { playing: false, queue: [], items: [], position: 0, duration: 0 };
  const ops = d.control ? ['play', 'pause', 'toggle', 'next', 'prev', 'seek', 'playItem', 'add', 'remove', 'move', 'clearUpcoming', 'replace', 'replacePage', 'mode'] : [];
  const info = { name: d.name, platform: d.platform, connected, error: connected ? '' : !d.online ? '设备离线' : !d.control ? '禁止远程控制' : '播放设备离线', ops, actions: [],
    snapshot: presentationSnapshot(snapshot, connected && state === 'open' && session && !session.transfer) };
  if (providers.has(key)) await nk.player.session.update(providers.get(key), info);
  else {
    providers.set(key, await nk.player.session.registerProvider(Object.assign({}, info, { cast })));
    if (cast) castProviders.add(key);
  }
}

async function fetchSnapshot(id) {
  const current = generation;
  const snapshot = await api('playback/' + id);
  if (current !== generation) return null;
  const previous = snapshots.get(id);
  if (!newerSnapshot(previous, snapshot)) return previous;
  snapshots.set(id, snapshot);
  return snapshot;
}

async function updateDevices(list) {
  const self = identity().id;
  devices = list.filter(d => d.id !== self);
  for (const [id, sid] of providers) {
    if (!devices.some(d => d.id === id)) {
      await nk.player.session.unregister(sid, { message: '已移除设备视图' });
      providers.delete(id);
      castProviders.delete(id);
      snapshots.delete(id);
    }
  }
  await reconcileSession();
  refresh();
}

async function incomingSnapshot(id, lite) {
  if (!session || session.owner !== id) return;
  const d = devices.find(x => x.id === id);
  if (id !== identity().id && (!d || !d.online)) return;
  let snapshot = snapshots.get(id);
  let update = lite;
  if (!snapshot || snapshot.sessionId !== lite.sessionId || snapshot.queueRev !== lite.queueRev) {
    snapshot = await fetchSnapshot(id);
    update = snapshot;
  } else if (newerSnapshot(snapshot, lite)) {
    snapshot = Object.assign({}, snapshot, lite);
    snapshots.set(id, snapshot);
  } else return;
  for (const device of devices) {
    await updateProvider(device, providers.has(device.id) ? update : snapshot);
  }
  refresh();
}

async function enforceSilence() {
  if (silencePending || !sessionReady || !session || !session.owner) return;
  const self = identity().id;
  const frozen = [...transactions.values()].some(t => t.frozen);
  if (session.owner === self && !frozen) return;
  const local = nk.player.snapshot({ queue: false });
  if (!local.playing && !(local.loading && local.want)) return;
  silencePending = true;
  try { await nk.player.execute({ op: 'pause' }); }
  finally { silencePending = false; }
}

async function reconcileSession(force) {
  if (!sessionReady || !session) return;
  const self = identity().id;
  await enforceSilence();
  const owner = devices.find(d => d.id === session.owner);
  const snapshotDevice = session.transfer ? session.source : session.owner;
  let snapshot = snapshotDevice === self ? wireSnapshot(nk.player.snapshot({ queue: true })) : snapshots.get(snapshotDevice);
  if (snapshotDevice && (snapshotDevice !== self || session.transfer)) {
    try { snapshot = await fetchSnapshot(snapshotDevice); } catch (_) {}
  }
  const ownerChanged = lastSelectedOwner !== session.owner;
  if (ownerChanged || force) {
    const target = await nk.player.session.target();
    const selected = [...providers].find(([, sid]) => target.kind === 'remote' && sid === target.session);
    // Registering a cast provider selects it automatically. Keep the selected
    // owner intact after a successful handoff: unregistering emits "投放已结束".
    if (selected && session.owner === self) {
      await nk.player.session.unregister(selected[1], { message: '已关闭旧设备视图' });
      providers.delete(selected[0]);
      castProviders.delete(selected[0]);
    }
    if (owner && castProviders.has(owner.id) && (!selected || selected[0] !== owner.id)) {
      await nk.player.session.unregister(providers.get(owner.id), { message: '正在刷新设备视图' });
      providers.delete(owner.id);
      castProviders.delete(owner.id);
    }
    lastSelectedOwner = session.owner;
  }
  for (const d of devices.filter(d => d.id !== session.owner)) await updateProvider(d, snapshot);
  if (owner) await updateProvider(owner, snapshot);
  refresh();
}

async function applySession(value) {
  if (!value || session && value.epoch < session.epoch) return;
  if (!value.owner && !leaving && state === 'open') {
    try { value = await api('session', 'POST', { op: 'claim' }); }
    catch (_) { value = await api('session'); }
  }
  const previous = session;
  const changed = !previous || value.owner !== previous.owner;
  session = value;
  sessionReady = true;
  if ((changed || !value.transfer) && value.owner === identity().id) {
    publishedQueue = '';
    publish();
  }
  await reconcileSession();
  const finished = previous && previous.transfer && previous.phase === 'committing' && !value.transfer && previous.owner === value.owner;
  const recovered = previous && previous.owner && changed && !previous.transfer && !value.transfer;
  // The initiating device reports its own result after the handoff returns.
  // Other devices report the confirmed owner only after the transaction ends.
  if (!transferring && !recovering && (finished || recovered)) nk.ui.toast(playbackOwnerMessage());
}

async function syncOp(op, data) {
  const result = await api('session', 'POST', Object.assign({ op }, data));
  await queueSession(result);
  return result;
}

function queueSession(value) {
  const current = generation;
  const work = updates.catch(() => {}).then(() => current === generation ? applySession(value) : null);
  updates = work;
  return work;
}

async function executeCommand(cmd, from) {
  await returnFromBackgroundQueue();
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
  await returnFromBackgroundQueue();
  if (data.kind === 'command') {
    if (!sessionReady || !session || session.owner !== identity().id || session.transfer || transactions.size) return failure('本机不是当前播放设备或正在接力');
    return executeCommand(data.command, from);
  }
  const live = await api('session');
  if (!live.transfer || live.transfer !== data.transfer || live.actor !== from) return failure('接力事务已失效');
  if (data.kind === 'prepare') {
    if (live.phase !== 'preparing' || live.target !== identity().id) return failure('接力目标不匹配');
    if (transactions.size) return failure('目标设备存在未确认的接力事务');
    const snapshot = await fetchSnapshot(live.source);
    if (!snapshot || snapshot.sessionId !== data.sessionId || snapshot.queueRev !== data.queueRev || snapshot.itemId !== data.itemId) return failure('当前曲目或队列已变化');
    if (!snapshot.track) {
      const txId = 'idle:' + live.transfer;
      preparations.set(live.transfer, txId);
      return { ok: true, txId };
    }
    let tracks = refs(snapshot);
    let p = tracks[snapshot.index] && await nk.player.handoff.prepareTx({ tracks, index: snapshot.index, ttl: 120000 });
    if (!p || !p.ok || p.warning === 'trial_only') {
      if (p && p.ok) await nk.player.handoff.abort({ txId: p.txId });
      tracks = await playableRefs(snapshot);
      if (!tracks[snapshot.index]) return failure('目标设备无法解析这首歌');
      p = await nk.player.handoff.prepareTx({ tracks, index: snapshot.index, ttl: 120000 });
    }
    if (!p.ok) return p;
    if (p.warning === 'trial_only') {
      await nk.player.handoff.abort({ txId: p.txId });
      return failure('目标设备只能试听这首歌');
    }
    preparations.set(live.transfer, p.txId);
    return { ok: true, txId: p.txId };
  }
  if (data.kind === 'commit' || data.kind === 'cancelTarget') {
    const txId = preparations.get(live.transfer);
    if (live.target !== identity().id || !txId || txId !== data.txId) return failure('目标事务不存在');
    if (data.kind === 'cancelTarget') {
      if (txId.startsWith('idle:')) {
        preparations.delete(live.transfer);
        return { ok: true };
      }
      const status = await nk.player.handoff.status(txId, 'target');
      if (status.state === 'committed' || status.state === 'committing') return { ok: false, uncertain: true, message: '目标设备可能已开始播放' };
      const result = await nk.player.handoff.abort({ txId, role: 'target' });
      if (result.ok) preparations.delete(live.transfer);
      return result;
    }
    if (live.phase !== 'committing' || live.owner !== identity().id) return failure('服务器尚未授权播放');
    await queueSession(live);
    if (txId.startsWith('idle:')) {
      const result = await nk.player.execute({ op: 'pause' });
      preparations.delete(live.transfer);
      return { ok: result.ok, message: result.message };
    }
    const result = await nk.player.handoff.commit({ txId, snapshot: data.snapshot });
    if (result.ok) {
      preparations.delete(live.transfer);
      return { ok: true };
    }
    const status = await nk.player.handoff.status(txId, 'target');
    if (status.state === 'committed') return { ok: true };
    return { ok: false, uncertain: !['failed', 'aborted', 'expired'].includes(status.state), message: result.message || result.reason || '目标播放失败' };
  }
  const txId = data.txId;
  if (data.kind === 'freeze') {
    if (live.phase !== 'preparing' || live.source !== identity().id) return failure('原播放设备不匹配');
    const before = nk.player.snapshot({ queue: false });
    if (before.sessionId !== data.sessionId || before.itemId !== data.itemId || before.queueRev !== data.queueRev) return failure('播放队列已经变化，请重试');
    const existing = transactions.get(txId);
    if (existing && existing.from !== from) return failure('事务不匹配');
    if (!existing && [...transactions.values()].some(t => t.frozen)) return failure('已有待确认的播放接力，请在插件页面解除接力锁定');
    transactions.set(txId, { from, frozen: true });
    if (txId === 'idle:' + live.transfer && !before.track) {
      transactions.set(txId, { from, frozen: true, item: data.itemId, queueRev: data.queueRev });
      return { ok: true, wasPlaying: false, position: 0, index: 0 };
    }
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
    if (live.phase !== 'rolling_back' || live.owner !== identity().id) return failure('尚未恢复原设备的播放授权');
    await queueSession(live);
    const current = nk.player.snapshot({ queue: false });
    const resume = current.itemId === tx.item && current.queueRev === tx.queueRev && !current.playing;
    transactions.delete(txId);
    if (txId.startsWith('idle:')) return { ok: true };
    const r = await nk.player.handoff.abort({ txId, role: 'source', resume });
    publish();
    return r;
  }
  if (data.kind === 'complete') {
    if (live.phase !== 'committing' || live.source !== identity().id) return failure('事务尚未提交');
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
  } else if (m.type === 'session.update') {
    const current = generation;
    const work = updates.catch(() => {}).then(() => current === generation ? applySession(m.data) : null);
    updates = work;
    await work;
  }
}

async function connect() {
  if (!supported || !config.url || config.localOnly || ws) return;
  token = await nk.secureStorage.get('connectToken');
  if (!token) return;
  const current = ++generation;
  const socket = nk.net.session(config.url.replace(/^http/, 'ws') + '/api/v1/ws', {
    protocols: [protocol], headers: { Authorization: 'Bearer ' + token }
  });
  ws = socket;
  if (backgroundSupported) {
    const initial = nk.player.snapshot({ queue: false });
    lastLocalPlaying = initial.playing || initial.loading && initial.want;
    setBackgroundHold(true);
  }
  socket.onOpen = () => {
    if (current !== generation) return;
    state = 'open';
    publishedQueue = '';
    lastError = '';
    setBackgroundHold(true);
    resetClock();
    syncClock(true).catch(() => {});
    (async () => {
      await api('devices/' + identity().id, 'PATCH', identity());
      let value = await api('session');
      if (!value.owner) {
        try { value = await api('session', 'POST', { op: 'claim' }); }
        catch (_) { value = await api('session'); }
      }
      if (current !== generation) return;
      await queueSession(value);
      const list = await api('devices');
      const work = updates.catch(() => {}).then(() => current === generation ? updateDevices(list) : null);
      updates = work;
      await work;
      publish();
    })().catch(e => { lastError = '需要支持统一播放会话的新版 Connect 服务端：' + errorText(e); refresh(); });
    refresh();
  };
  socket.onMessage = (data, binary) => {
    if (current !== generation || binary) return;
    receive(data).catch(e => { lastError = errorText(e); refresh(); });
  };
  socket.onState = value => {
    if (current !== generation) return;
    state = value;
    if (value === 'closed') {
      ws = null;
      setBackgroundHold(false);
    } else setBackgroundHold(true);
    if (value !== 'open') {
      resetClock();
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
      resetClock();
      setBackgroundHold(false);
    }
    refresh();
  };
  if (timer === null) timer = setInterval(() => {
    syncClock(false).catch(() => {});
    publish();
  }, 5000);
}

async function disconnect() {
  ++generation;
  if (ws) ws.close();
  ws = null;
  publishedQueue = '';
  sessionReady = false;
  session = null;
  lastSelectedOwner = '';
  state = 'closed';
  resetClock();
  await setBackgroundHold(false);
  settlePending('连接已关闭');
  queueTransfers.clear();
  if (timer !== null) clearInterval(timer);
  timer = null;
  if (selectionTimer !== null) clearTimeout(selectionTimer);
  selectionTimer = null;
  await updates.catch(() => {});
  session = null;
  sessionReady = false;
  lastSelectedOwner = '';
  for (const sid of providers.values()) await nk.player.session.unregister(sid, { message: '已关闭同步设备视图' });
  providers.clear();
  castProviders.clear();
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
  const previousLocalOnly = config.localOnly;
  await disconnect();
  config.url = url;
  try {
    const info = await api('info', 'GET', undefined, true);
    if (info.protocol !== protocol || !info.syncSession) throw new Error('需要新版 Connect 服务端（统一播放会话）');
    const result = await api('pair', 'POST', Object.assign(identity(), { code: code.trim() }), true);
    await nk.secureStorage.set('connectToken', result.token);
    config.localOnly = false;
    save();
  } catch (e) {
    config.url = previousUrl;
    config.localOnly = previousLocalOnly;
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

async function callDevice(id, data) {
  if (id !== identity().id) return request(id, data, 45000);
  try { return await handleRequest(data, id); }
  catch (e) { return { ok: false, uncertain: true, message: errorText(e) }; }
}

async function refreshSessionState() {
  const value = await api('session');
  const list = await api('devices');
  await queueSession(value);
  const current = generation;
  const work = updates.catch(() => {}).then(() => current === generation ? updateDevices(list) : null);
  updates = work;
  await work;
}

function ownerOffline() {
  return session && session.owner && session.owner !== identity().id &&
    !devices.some(d => d.id === session.owner && d.online);
}

async function localPlayback() {
  if (config.localOnly) return { ok: true };
  if (!await nk.ui.confirm('切回本机独立播放？', '当前无法连接同步服务器。确认原设备已停止播放后，可以暂时使用本机，之后重新连接即可恢复多端同步。', { danger: true })) return failure('已取消');
  config.localOnly = true;
  save();
  await disconnect();
  transactions.clear();
  preparations.clear();
  lastError = '';
  refresh();
  return { ok: true, message: '当前播放设备：本机（独立播放）' };
}

async function handoff(target) {
  const self = identity().id;
  if (target === self && state !== 'open') return localPlayback();
  if (!sessionReady || !session || state !== 'open') return failure('服务器未连接或需要更新');
  if (transferring) return failure('已有播放接力正在进行');
  transferring = true;
  let transfer = null;
  let txId = null;
  let activated = false;
  try {
    // Online/offline notifications can arrive just after the user's selection.
    // Get authoritative state before deciding between normal and offline handoff.
    await refreshSessionState();
    if (target === session.owner) return { ok: true, message: playbackOwnerMessage() };
    if (target === self && ownerOffline()) return await recoverSession();
    if (session.transfer) return failure('已有播放接力正在进行');
    const source = session.owner;
    if (ownerOffline()) return failure('当前播放设备已离线，请先切回本机');
    if (target !== self && !devices.some(d => d.id === target && d.online && d.control)) return failure('目标设备离线或禁止控制');
    if (source === self) await publish();
    const s = await fetchSnapshot(source);
    if (!s) return failure('尚未收到当前设备的播放状态');
    transfer = await syncOp('begin', { target, epoch: session.epoch });
    const expected = { transfer: transfer.transfer, sessionId: s.sessionId, itemId: s.itemId, queueRev: s.queueRev };
    const prepared = await callDevice(target, Object.assign({ kind: 'prepare' }, expected));
    if (!prepared.ok) throw new Error(prepared.message || '目标设备准备失败');
    txId = prepared.txId;
    const frozen = await callDevice(source, Object.assign({ kind: 'freeze', txId }, expected));
    if (!frozen.ok) throw new Error(frozen.message || '原设备未确认停止');
    // From this moment on, never resume the source unless the target is confirmed stopped.
    activated = true;
    await syncOp('activate', { transfer: transfer.transfer });
    const committed = await callDevice(target, { kind: 'commit', txId, transfer: transfer.transfer, snapshot: frozen });
    if (!committed.ok) {
      if (committed.uncertain) return failure('接力结果未知，保留目标设备的播放权限，请检查设备状态');
      activated = false;
      throw new Error(committed.message || '目标设备播放失败');
    }
    await callDevice(source, { kind: 'complete', txId, transfer: transfer.transfer });
    await syncOp('finish', { transfer: transfer.transfer });
    return { ok: true, message: playbackOwnerMessage() };
  } catch (e) {
    if (transfer && !activated) {
      try {
        if (txId) await callDevice(transfer.target, { kind: 'cancelTarget', txId, transfer: transfer.transfer });
        await syncOp('rollback', { transfer: transfer.transfer });
        if (txId) await callDevice(transfer.source, { kind: 'abort', txId, transfer: transfer.transfer });
        await syncOp('finish', { transfer: transfer.transfer });
      } catch (_) { return failure('接力中断，无法确认事务状态，请检查设备'); }
    }
    if (!activated && target === self) {
      if (state !== 'open') return await localPlayback();
      // A device can disappear in the interval between refresh and begin.
      // Retry only the offline recovery path, never replay a normal transfer.
      try {
        await refreshSessionState();
        if (session.owner === self) return { ok: true, message: playbackOwnerMessage() };
        if (ownerOffline()) return await recoverSession();
        if (session.transfer) return failure('已有播放接力正在进行');
      } catch (_) {}
    }
    if (e.status === 409) return failure('播放会话已变化，请重新选择播放设备');
    return failure(errorText(e));
  } finally {
    transferring = false;
    const work = updates.catch(() => {}).then(() => reconcileSession(true));
    updates = work;
    await work.catch(() => {});
    refresh();
  }
}

async function recoverSession() {
  if (!session || session.owner === identity().id) return failure('本机已经是播放设备');
  if (!ownerOffline()) return failure('原播放设备已恢复在线，请重新切换');
  const previous = session.owner;
  if (!await nk.ui.confirm('切回本机播放？', '原播放设备已离线。请确认原设备已停止播放，本机将尝试从最后同步的进度续播。', { danger: true })) return failure('已取消');
  if (session.owner !== previous || !ownerOffline()) return failure('播放设备已变化，请重新切换');
  // The existing server only permits recovery when the old owner is offline
  // and no live transfer actor can still activate a different device.
  if (session.transfer && session.actor === identity().id) await syncOp('resolve', { epoch: session.epoch });
  if (session.transfer && devices.some(d => d.id === session.actor && d.online)) return failure('另一台设备仍在处理接力，请在该设备结束接力后重试');
  const epoch = session.epoch;
  let snapshot;
  try { snapshot = await fetchSnapshot(previous); } catch (_) {}
  let prepared;
  let claimed = false;
  recovering = true;
  try {
    try {
      if (snapshot && snapshot.track) {
        let tracks = refs(snapshot);
        if (tracks[snapshot.index]) prepared = await nk.player.handoff.prepareTx({ tracks, index: snapshot.index, ttl: 120000 });
        if (!prepared || !prepared.ok || prepared.warning === 'trial_only') {
          if (prepared && prepared.ok) await nk.player.handoff.abort({ txId: prepared.txId, role: 'target' });
          prepared = null;
          tracks = await playableRefs(snapshot);
          if (tracks[snapshot.index]) prepared = await nk.player.handoff.prepareTx({ tracks, index: snapshot.index, ttl: 120000 });
        }
        if (prepared && prepared.warning === 'trial_only') {
          await nk.player.handoff.abort({ txId: prepared.txId, role: 'target' });
          prepared = null;
        }
      }
    } catch (_) {
      if (prepared && prepared.ok) {
        try { await nk.player.handoff.abort({ txId: prepared.txId, role: 'target' }); } catch (_) {}
      }
      prepared = null;
    }
    if (!session || session.epoch !== epoch || session.owner !== previous || !ownerOffline()) throw new Error('播放设备已变化，请重新切换');
    await syncOp('recover', { epoch });
    claimed = true;
    transactions.clear();
    preparations.clear();
    if (prepared && prepared.ok) {
      const result = await nk.player.handoff.commit({ txId: prepared.txId, snapshot: {
        wasPlaying: !!(snapshot.playing || snapshot.loading && snapshot.want), position: snapshot.position, index: snapshot.index, mode: snapshot.mode
      } });
      if (result.ok) return { ok: true, message: playbackOwnerMessage() + '，已恢复播放进度' };
      return { ok: true, message: playbackOwnerMessage() + '，暂时无法恢复原歌曲' };
    }
    return { ok: true, message: playbackOwnerMessage() + (snapshot && snapshot.track ? '，原歌曲无法播放，请重新选择歌曲' : '') };
  } catch (e) {
    if (!claimed && prepared && prepared.ok) {
      try { await nk.player.handoff.abort({ txId: prepared.txId, role: 'target' }); } catch (_) {}
    }
    if (claimed) return { ok: true, message: playbackOwnerMessage() + '，原播放进度恢复失败' };
    throw e;
  } finally {
    recovering = false;
    if (claimed) {
      publishedQueue = '';
      publish();
    }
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
  queues: backgroundSupported ? [{
    id: backgroundSlot, title: '互联状态', route: backgroundSlot, visibleWhen: '$store.connectHoldVisible'
  }] : [],
  render(ctx) {
    if (!supported) return { type: 'text', text: '需要更新 NEKOPLAY：当前版本缺少多设备互联接口。' };
    if (ctx && ctx.route === backgroundSlot) return { type: 'column', gap: 8, children: [
      { type: 'text', text: '此状态页用于 Android 后台同步，不用于播放音乐。', tone: 'sub' },
      { type: 'button', text: '返回原播放队列', action: 'leaveBackground' }
    ] };
    const children = [
      { type: 'text', text: 'NEKOPLAY Connect', size: 26, weight: 800 },
      { type: 'text', text: config.localOnly ? '本机独立播放 · 多端同步已暂停' : state === 'open' ? '已连接 · ' + config.url : '未连接 · ' + (config.url || '请先配对服务器'), tone: 'sub' },
      { type: 'row', gap: 8, children: [
        { type: 'button', text: '配对服务器', primary: true, action: 'pair' },
        { type: 'button', text: config.localOnly ? '恢复多端同步' : '重新连接', action: 'reconnect' },
        { type: 'button', text: '解除配对', action: 'unpair' }
      ] },
      { type: 'switch', label: '允许其他设备控制本机', value: config.control, action: 'control' },
      { type: 'button', text: '修改本机名称', action: 'rename' },
      { type: 'button', text: '添加设备', action: 'code' },
      { type: 'divider' },
      { type: 'text', text: '我的设备', size: 19, weight: 700 }
    ];
    if (lastError) children.push({ type: 'text', text: lastError, tone: 'sub' });
    if (state === 'open') children.push({ type: 'text', text: clockStatus(), tone: 'sub' });
    if (backgroundSupported) {
      children.push({ type: 'switch', label: 'Android 后台保持同步', sub: '使用宿主前台服务和常驻通知；不播放音频时最多保持 30 分钟', value: config.keepBackground, action: 'background' });
      if (backgroundError) children.push({ type: 'text', text: '后台同步：' + backgroundError, tone: 'sub' });
      else if (backgroundHolding) children.push({ type: 'text', text: '已请求宿主保持后台同步', tone: 'sub' });
    } else if (android) children.push({ type: 'text', text: '后台同步需要支持 player.queues@2 的 NEKOPLAY 版本', tone: 'sub' });
    if (config.url && state !== 'open' && !config.localOnly) children.push({ type: 'button', text: '切回本机独立播放', action: 'local' });
    if (nk.host.has('ui.qr')) children.push({ type: 'button', text: '读取配对二维码', action: 'scan' });
    if (state === 'open') {
      if (nk.host.has('backup.snapshot')) children.push({ type: 'button', text: '发送配置快照', action: 'snapshot' });
      if (nk.host.has('accounts.migrate')) children.push({ type: 'button', text: '迁移音源账号', action: 'account' });
      children.push({ type: 'button', text: '同步文件', action: 'files' });
    }
    if (session && session.transfer) children.push({ type: 'text', text: '正在切换播放设备 · ' + session.phase, tone: 'sub' });
    if (session && session.transfer && !transferring && (session.actor === identity().id || session.owner === identity().id)) children.push({ type: 'button', text: '处理未完成接力', action: 'resolve' });
    if (ownerOffline()) children.push({ type: 'button', text: '切回本机播放', action: 'recover' });
    if (transactions.size && !(session && session.transfer)) children.push({ type: 'button', text: '解除接力锁定', action: 'unlock' });
    const current = session && session.owner === identity().id ? nk.player.snapshot({ queue: false }) : session && snapshots.get(session.owner);
    if (current && current.track) children.push({ type: 'text', text: current.track.title + ' · ' + (current.playing ? '播放中' : '暂停'), size: 18 });
    for (const d of [Object.assign(identity(), { online: state === 'open' }), ...devices]) {
      const owner = session && session.owner === d.id;
      const item = { type: 'item', title: d.name, sub: !d.online ? '离线' : owner ? '当前播放设备' : '在线',
        trailing: owner ? '当前设备' : transferring ? '接力中' : d.online ? '切换到此设备' : '离线' };
      if (d.online && !owner) Object.assign(item, { action: 'handoff', payload: { id: d.id } });
      children.push(item);
    }
    return { type: 'column', gap: 12, children };
  },
  async onAction(action, payload) {
    if (!supported) return { toast: '请更新 NEKOPLAY' };
    try {
      if (action === 'pair') await pair();
      else if (action === 'scan') await pair(true);
      else if (action === 'reconnect') {
        await disconnect();
        config.localOnly = false;
        save();
        await connect();
      }
      else if (action === 'unpair') {
        if (!await nk.ui.confirm('解除配对？', '将撤销本机的服务器凭证。')) return {};
        leaving = true;
        if (session && session.owner === identity().id && !session.transfer && state === 'open') {
          await nk.player.execute({ op: 'pause' });
          await syncOp('release');
        }
        if (token) {
          try { await api('devices/' + identity().id, 'DELETE'); }
          catch (e) {
            if (e.status !== 401 && !await nk.ui.confirm('服务器无法撤销凭证', '是否仍清除本机配对？之后可在服务器管理页面移除旧设备。')) { leaving = false; return {}; }
          }
        }
        await disconnect();
        await nk.secureStorage.remove('connectToken');
        await nk.net.unpair(config.url);
        token = '';
        config.url = '';
        config.localOnly = false;
        save();
        leaving = false;
      } else if (action === 'control' || action === 'rename') {
        if (action === 'control') config.control = !!payload.value;
        else {
          const name = await nk.ui.prompt('设备名称', { value: identity().name });
          if (name && name.trim()) config.name = name.trim().slice(0, 40);
        }
        save();
        if (token) await api('devices/' + identity().id, 'PATCH', identity());
      } else if (action === 'background') {
        config.keepBackground = !!payload.value;
        save();
        await setBackgroundHold(!!ws);
      } else if (action === 'leaveBackground') {
        await returnFromBackgroundQueue();
      } else if (action === 'unlock') {
        if (await nk.ui.confirm('解除接力锁定？', '请先确认另一台设备的播放状态。解除后不会自动恢复本机播放。')) transactions.clear();
      } else if (action === 'resolve') {
        if (await nk.ui.confirm('结束未完成的接力？', '保留服务器当前授权的播放设备。请先确认其他设备已停止播放。', { danger: true })) {
          await syncOp('resolve', { epoch: session.epoch });
          transactions.clear();
        }
      } else if (action === 'recover') {
        const result = await handoff(identity().id);
        return { toast: result.message || (result.ok ? '已接管播放会话' : result.reason || '接管失败') };
      } else if (action === 'local') {
        const result = await localPlayback();
        return { toast: result.message || (result.ok ? '已切回本机独立播放' : '切换失败') };
      } else if (action === 'code') {
        const r = await api('pair/code', 'POST');
        if (nk.host.has('ui.qr')) await nk.ui.qr.show(config.url + '?code=' + r.code, { title: '添加设备', code: r.code, sub: '五分钟内有效' });
        else await nk.ui.confirm('配对码', r.code);
      } else if (action === 'snapshot') await sendSnapshot();
      else if (action === 'account') await sendAccount();
      else if (action === 'files') await receiveFile();
      else if (action === 'handoff') {
        const result = await handoff(payload.id);
        return { toast: result.message || (result.ok ? '播放接力完成' : result.reason || '接力失败') };
      }
      return {};
    } catch (e) { leaving = false; return { toast: errorText(e) }; }
  },
  onPlayerChange() {
    if (!supported) return;
    if (backgroundQueueActive()) {
      returnFromBackgroundQueue().catch(() => {});
      return;
    }
    if (backgroundSupported) {
      const local = nk.player.snapshot({ queue: false });
      lastLocalPlaying = local.playing || local.loading && local.want;
    }
    enforceSilence().catch(e => { lastError = errorText(e); refresh(); });
    publish();
  },
  onSessionTarget() {
    if (!supported || !sessionReady || transferring || !session) return;
    if (selectionTimer !== null) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(async () => {
      selectionTimer = null;
      try {
        const target = await nk.player.session.target();
        const entry = [...providers].find(([, sid]) => sid === target.session);
        const id = target.kind === 'local' ? identity().id : entry && entry[0];
        if (!id || id === session.owner) return;
        const result = await handoff(id);
        if (result.ok && result.message) nk.ui.toast(result.message);
        else if (!result.ok) {
          nk.ui.toast(result.message || '播放设备切换失败');
          const work = updates.catch(() => {}).then(() => reconcileSession(true));
          updates = work;
          await work;
        }
      } catch (e) { nk.ui.toast(errorText(e)); }
    }, 150);
  },
  onLifecycle(e) {
    if (!supported) return;
    if (e.type === 'disable' || e.type === 'uninstall') return disconnect();
    if (e.type === 'foreground' || (e.type === 'network' && e.online)) {
      if (config.localOnly) return;
      if (!ws) return connect();
      if (e.type === 'foreground') setBackgroundHold(true);
      syncClock(true).catch(() => {});
      publish();
    }
  },
  async onRemoteCommand(cmd) {
    if (!sessionReady || !session || session.transfer || state !== 'open') return failure('播放会话未连接或正在切换');
    const entry = [...providers].find(([, sid]) => sid === cmd.session);
    if (!entry) return failure('设备不存在');
    const command = Object.assign({}, cmd);
    delete command.session;
    const owner = session.owner;
    const s = owner === identity().id ? nk.player.snapshot({ queue: false }) : snapshots.get(owner);
    if (s && !command.expect) command.expect = { item: s.itemId, queueRev: s.queueRev };
    const result = owner === identity().id ? await executeCommand(command, identity().id) : await request(owner, { kind: 'command', command });
    if (!result || !result.snapshot) return result;
    const response = Object.assign({}, result);
    if (!session || session.owner !== owner || session.transfer || !newerSnapshot(snapshots.get(owner), result.snapshot)) {
      delete response.snapshot;
    } else {
      response.snapshot = presentationSnapshot(result.snapshot, state === 'open');
    }
    return response;
  }
});

if (supported && config.url) connect().catch(e => { lastError = errorText(e); refresh(); });
