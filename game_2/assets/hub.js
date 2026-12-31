// The game owns the snapshot. This bridge only handles identity, transport and storage.
(() => {
  'use strict';

  const SAVE_KEY = 'merge-progress-v1';
  const events = [];
  let session, starting, loading = false, initialized = false;

  function identity() {
    const user = window.__HUB_USER__;
    const id = user?.id || user?.username;
    return {
      account: String(id || 'guest'),
      player: String(user?.name || user?.username || 'Guest'),
      username: String(user?.username || ''),
      signed: !!id,
      scope: id ? 'user:' + id : 'guest',
      canLoad: !!id && typeof window.HubGame?.load === 'function'
    };
  }

  const current = s => s === session && s.scope === identity().scope;
  const usable = s => s?.delivered && current(s);
  const validKey = key => key === 'best' || /^daily-\d{4}-\d{2}-\d{2}$/.test(key);
  const today = () => 'daily-' + new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const validGrid = grid => Array.isArray(grid) && grid.length === 7 &&
    grid.every(row => Array.isArray(row) && row.length === 5 && row.every(Number.isInteger));
  const object = value => value && typeof value === 'object' && !Array.isArray(value);

  function read(key, raw = false) {
    try {
      const value = localStorage.getItem(key);
      return raw ? value : JSON.parse(value);
    } catch { return null; }
  }

  function forestTitle() {
    const scope = identity().scope;
    const data = session?.scope === scope ? session.data : read('merge-to-god:v1:' + scope);
    return data?.save?.forest === true;
  }

  function persist(s) {
    try { localStorage.setItem(s.key, JSON.stringify(s.data)); }
    catch { /* Storage may be disabled. Keep this session playable in memory. */ }
  }

  function guestMigration() {
    const old = read('mergeSave');
    const run = validGrid(old?.grid) ? old : {};
    const best = read('mergeBestState');
    const alias = read('mergePlayerId', true) || old?.playerId || '';
    const bestScore = Math.max(Number(read('mergeBestScore')) || 0, Number(old?.bestScore) || 0);
    if (!run.grid && !alias && !bestScore) return null;
    return { alias, run, manual: run, forest: false, bestScore, bestGrid: validGrid(best) ? best : [] };
  }

  // Check the account on both sides of each await. A previous login's pending
  // requests must never produce a subsequent save, score, or UI update for a new login.
  async function request(s, operation) {
    if (!current(s) || !window.HubGame) throw new Error('Hub unavailable');
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Hub timeout')), 5500);
      });
      const value = await Promise.race([operation(window.HubGame), timeout]);
      if (!current(s) || value === false) throw new Error('Hub request failed');
      return value;
    } finally { clearTimeout(timer); }
  }

  async function loadGame(s) {
    const d = s.data;
    if (!s.signed && !d.save) d.save = guestMigration();
    if (s.canLoad) {
      try {
        const result = await request(s, hub => hub.load(SAVE_KEY));
        if (object(result) && (!result._hub || result._hub.account === s.account)) {
          const { _hub, ...snapshot } = result;
          // Prefer the server unless a newer local checkpoint failed to upload.
          if (!d.dirty || (_hub?.stamp || 0) >= d.stamp) {
            d.save = snapshot;
            d.stamp = _hub?.stamp || 0;
            d.dirty = false;
          }
        }
      } catch { /* Restore the last checkpoint for this account only. */ }
    }
    return d.save || null;
  }

  // Only one write per profile at a time. Intermediate turns already have an
  // immediate local checkpoint, so a slow connection can send the newest next.
  function flushSave(s) {
    if (!s.signed || !s.data.dirty || !window.HubGame?.save) return;
    if (s.writer) return s.writer;
    s.writer = (async () => {
      while (current(s) && s.data.dirty) {
        const { save, stamp } = s.data;
        const payload = { ...save, _hub: { account: s.account, stamp } };
        try { await request(s, hub => hub.save(SAVE_KEY, payload)); }
        catch { return; }
        if (s.data.stamp === stamp) {
          s.data.dirty = false;
          persist(s);
        }
      }
    })().finally(() => { s.writer = null; });
    return s.writer;
  }

  async function saveGame(json) {
    const s = session;
    if (!usable(s)) return;
    let snapshot;
    try { snapshot = JSON.parse(json); } catch { return; }
    if (!object(snapshot)) return;
    s.data.save = snapshot;
    s.data.stamp = Math.max(Date.now(), (s.data.stamp || 0) + 1);
    s.data.dirty = s.signed;
    persist(s);
    await flushSave(s);
  }

  function flushScore(s, key) {
    if (!s.signed || !s.data.scores[key]?.pending || !window.HubGame?.submitScore) return;
    if (s.jobs.has(key)) return s.jobs.get(key);
    const job = (async () => {
      while (current(s) && s.data.scores[key].pending) {
        const row = s.data.scores[key];
        try {
          const prev = Number((await request(s, hub => hub.load(key))) ?? 0);
          if (row !== s.data.scores[key]) continue;
          if (!Number.isFinite(prev)) return;
          if (row.value > prev) {
            if (!row.published) {
              await request(s, hub => hub.submitScore(key, row.value));
              row.published = true;
              persist(s);
            }
            await request(s, hub => hub.save(key, row.value));
          } else {
            row.value = prev;
          }
          row.pending = false;
          persist(s);
        } catch { return; } // Never overwrite a score if its previous value is unknown.
      }
    })().finally(() => { s.jobs.delete(key); });
    s.jobs.set(key, job);
    return job;
  }

  async function submitScore(value) {
    const s = session;
    if (!usable(s) || !Number.isSafeInteger(value) || value <= 0) return;
    const keys = ['best', today()];
    for (const key of keys) {
      if (value <= (s.data.scores[key]?.value || 0)) continue;
      s.data.scores[key] = {
        username: s.username || s.data.save?.alias || s.player,
        value, updated_at: new Date().toISOString(), pending: s.signed
      };
    }
    persist(s);
    await Promise.all(keys.map(key => flushScore(s, key)));
  }

  function displayRow(s, key, row, local) {
    const username = String(row.username || '플레이어');
    const value = Number(row.value);
    const result = { username, value, updated_at: String(row.updated_at || '') };
    let grid = row.grid || row.state;
    if (typeof grid === 'string') {
      try { grid = JSON.parse(grid); } catch { grid = null; }
    }
    if (!validGrid(grid) && key === 'best' && (local || username === s.username) &&
        s.data.save?.bestScore === value) grid = s.data.save.bestGrid;
    if (validGrid(grid)) result.grid = grid;
    return result;
  }

  async function getLeaderboard(key, count) {
    const s = session;
    if (!usable(s) || !validKey(key)) return;
    const limit = Math.min(100, Math.max(1, Math.trunc(count) || 10));
    let rows, local_only = false;
    try {
      // The result popup can open in the same frame as the score submission.
      await s.jobs.get(key);
      rows = await request(s, hub => hub.getLeaderboard(key, limit));
      if (!Array.isArray(rows)) throw new Error('Invalid leaderboard');
    } catch {
      local_only = true;
      const local = s.data.scores[key];
      rows = local ? [local] : [];
    }
    if (!current(s)) return;
    rows = rows.filter(r => r && Number.isFinite(Number(r.value)))
      .map(r => displayRow(s, key, r, local_only))
      .sort((a, b) => b.value - a.value || Date.parse(a.updated_at) - Date.parse(b.updated_at))
      .slice(0, limit);
    events.push({ type: 'ranking', key, rows, local_only });
  }

  function retry() {
    const s = session;
    if (!s || !current(s) || !s.signed || loading) return;
    flushSave(s);
    for (const key of Object.keys(s.data.scores)) {
      if (validKey(key)) flushScore(s, key);
    }
  }

  async function refresh() {
    if (loading) return;
    const id = identity();
    if (session?.scope === id.scope && session.canLoad === id.canLoad &&
        session.player === id.player && session.username === id.username) return;
    loading = true;
    events.length = 0;
    const key = 'merge-to-god:v1:' + id.scope;
    const data = session?.scope === id.scope ? session.data : read(key);
    const s = session = { ...id, key, data: object(data) ? data : {}, jobs: new Map() };
    if (!object(s.data.scores)) s.data.scores = {};
    const save = await loadGame(s);
    loading = false;
    if (!current(s)) return refresh();
    if (save?.bestScore > (s.data.scores.best?.value || 0)) {
      s.data.scores.best = {
        value: save.bestScore, username: s.username || save.alias || s.player, updated_at: ''
      };
    }
    persist(s);
    events.push({ type: initialized ? 'identity' : 'ready', account: s.account, player: s.player, save });
    retry();
  }

  async function initialize() {
    // The platform may inject both globals after the document has loaded.
    for (let i = 0; i < 10 && !identity().canLoad; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await refresh();
    setInterval(refresh, 600);
    setInterval(retry, 20000);
    window.addEventListener('online', retry);
  }

  function poll() {
    if (!session || !current(session) || !events.length) return '[]';
    session.delivered = true;
    initialized = true;
    return JSON.stringify(events.splice(0));
  }

  window.MergeHub = { boot: () => starting ||= initialize(), forestTitle, poll, saveGame, submitScore, getLeaderboard };
})();
