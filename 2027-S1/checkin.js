/* 報到頁（工作人員用）：通行碼登入 → 選場次 → 相機掃描 QR Code 或搜尋姓名報到
 * 另有「自助報到模式」：報到者自行掃描，隱藏名單、取消、強制報到與場次切換，離開需輸入通行碼 */
(function () {
  const $ = id => document.getElementById(id);
  const { esc } = App;
  const store = {
    get(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* 無痕模式等情況：只是不記住 */ } },
    del(k) { try { sessionStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  if (!App.hasApi) $('setup-note').classList.remove('hidden');

  let pass = '';
  let session = '';
  let kiosk = false;

  // 12/22 台北場：後端都有完成，但回應沒有傳回裝置，畫面就一直停在「查詢中」。
  // 所有呼叫都限時並真正中斷連線；報到逾時或斷線時自動重送一次，仍失敗就放開畫面讓下一位繼續。
  const TIMEOUT_MS = 12000; // 正常約 2～7 秒
  async function post(p, ms) {
    const ac = window.AbortController ? new AbortController() : null;
    let timer = 0;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(lost('系統沒有回應，請再試一次。')); if (ac) ac.abort(); }, ms || TIMEOUT_MS);
    });
    const send = async () => {
      let res;
      try {
        // 不設定 Content-Type，避免 Apps Script 不支援的 CORS 預檢（與 common.js 相同）
        res = await fetch(window.APP_CONFIG.API_URL, { method: 'POST', body: JSON.stringify(p), cache: 'no-store', signal: ac ? ac.signal : undefined });
      } catch (e) { throw lost('連線失敗，請檢查網路後再試一次。'); }
      try { return await res.json(); } catch (e) { throw lost('伺服器回應異常，請稍後再試。'); }
    };
    try { return await Promise.race([send(), limit]); } finally { clearTimeout(timer); }
  }
  /** 沒收到結果的錯誤：後端可能已經寫入，也可能沒有 */
  function lost(text) { const e = new Error(text); e.lost = true; return e; }

  async function api(p, ms) {
    const r = await post(Object.assign({ passcode: pass, session }, p), ms);
    if (!r.ok && (r.code === 'BAD_PASSCODE' || r.code === 'NO_PASSCODE')) logout(r.error);
    return r;
  }

  // 沒收到結果的報到（QR 或序號）→ 第一次送出的時間。後端對已報到者只回「已報到」、不會重複寫入，所以重送是安全的；
  // 重送後若回「已報到」且報到時間在第一次送出之後，代表先前那次其實有寫入，直接顯示報到成功。
  const lostAt = new Map();
  async function checkin(p) {
    const local = await localCheckin(p);
    if (local) return local;
    const r = await checkinOnline(p);
    if (r.ok && (r.result === 'ok' || r.result === 'forced' || r.result === 'already')) markLocal(r.person);
    if (r.lost && roster) return { ok: false, error: '這台裝置的名單中找不到這筆報名，目前也連不上網路，無法查詢。' };
    return r;
  }

  /* ---------- 斷網報到（V8）：名單在裝置上就直接比對，報到先存待上傳清單，再於背景補傳 ---------- */
  let roster = null;          // 目前場次的名單 { session, date, people, at }
  let online = true;          // 最近一次連線是否成功
  let syncing = false, retryAt = 0, retryMs = 0, undoVer = 0, rosterBusy = false, storeFail = false, rosterErr = '';
  const RETRY_MIN_MS = 5000, RETRY_MAX_MS = 60000, SYNC_TIMEOUT_MS = 45000;
  const synced = new Map();   // 序號 → 補傳完成時間：避免較早送出的名單更新把剛補傳的人蓋回「未報到」
  const taipei = (ms, opt) => new Intl.DateTimeFormat('zh-TW', Object.assign({ timeZone: 'Asia/Taipei', hourCycle: 'h23' }, opt)).format(ms);
  const hhmm = ms => taipei(ms, { hour: '2-digit', minute: '2-digit' });
  const ymd = ms => taipei(ms, { year: 'numeric', month: '2-digit', day: '2-digit' });
  const localStats = () => ({ ok: roster.people.filter(x => x.status === '正取').length, checked: roster.people.filter(x => x.checkedInAt).length });
  const findLocal = serial => roster && roster.people.find(x => x.serial === serial);
  const saveLocal = () => { if (roster) Offline.saveRoster(roster).catch(() => {}); };

  async function localCheckin(p) {
    if (!roster || roster.session !== session) return null;
    let person;
    if (p.qr !== undefined) {
      const m = /^SMCK1:([0-9a-f]{32})$/.exec(String(p.qr).trim());
      if (!m) return { ok: false, error: '這不是本報名系統的報到 QR Code。' };
      const th = await Offline.sha256(m[1]);
      person = roster && roster.people.find(x => x.th === th);
    } else person = findLocal(p.serial);
    if (!person) return null; // 名單下載後才報名，或是其他場次的人：連線查詢
    const done = result => ({ ok: true, result, person, stats: localStats() });
    if (person.checkedInAt) return done('already');
    if (person.status !== '正取' && !p.force) {
      // 名單下載後可能已遞補為正取：先連線確認，連不上才以裝置上的名單為準
      const r = online ? await safe(() => api(Object.assign({ action: 'checkin' }, p), 6000)) : { lost: true };
      if (r.ok && (r.result === 'ok' || r.result === 'already')) markLocal(r.person);
      return r.lost ? done({ '取消': 'cancelled', '待確認': 'pending', '未核可': 'rejected' }[person.status] || 'waitlist') : r;
    }
    const at = Date.now();
    if (!Offline.enqueue({ session, serial: person.serial, at, force: p.force === true })) {
      storeFail = true; renderOffline();
      return null; // 裝置存不進去：改用連線報到
    }
    person.checkedInAt = hhmm(at); person.checkedInDate = ymd(at);
    saveLocal(); renderOffline();
    setTimeout(sync, 0);
    return done(p.force ? 'forced' : 'ok');
  }
  function markLocal(p) {
    const x = p && findLocal(p.serial);
    if (!x) return;
    x.status = p.status || x.status; x.checkedInAt = p.checkedInAt; x.checkedInDate = p.checkedInDate;
    synced.set(x.serial, Date.now()); saveLocal();
  }

  async function undoCheckin(serial) {
    for (let i = 0; syncing && i < 100; i++) await new Promise(ok => setTimeout(ok, 500)); // 正在補傳：等結果確定再取消
    const x = findLocal(serial), wasQueued = Offline.supported && Offline.queue().some(q => q.serial === serial && q.session === session);
    // 還在清單中也可能是「已送達但沒收到回應」，所以有網路時一律再向後端取消
    const r = await safe(() => api({ action: 'checkinUndo', serial }));
    if (r.lost && wasQueued) return { ok: false, error: '目前沒有網路，無法取消報到。請連上網路後再試一次。' };
    if (!r.ok) return r;
    undoVer++;
    if (wasQueued) Offline.dequeue(session, [serial]);
    synced.delete(serial);
    if (x) { x.checkedInAt = ''; x.checkedInDate = ''; saveLocal(); r.stats = localStats(); }
    renderOffline();
    return r;
  }

  /** 補傳：每次最多 5 筆；沒收到回應就保留在清單中稍後重送（後端不會重複記錄） */
  async function sync() {
    if (syncing || !pass || !Offline.supported) return;
    const q = Offline.queue();
    if (!q.length) return;
    syncing = true;
    try {
      const code = q.some(x => x.session === session) ? session : q[0].session;
      const items = q.filter(x => x.session === code).slice(0, 5);
      const r = await safe(() => api({ action: 'checkinBatch', session: code, now: Date.now(), items: items.map(x => ({ serial: x.serial, at: x.at, force: x.force })) }, SYNC_TIMEOUT_MS));
      if (!r.ok) { online = !r.lost; backoff(); return; }
      online = true; retryAt = 0; retryMs = 0;
      const finished = [];
      r.results.forEach(x => {
        if (x.result === 'error') return; // 後端暫時寫不進去：留著重送
        finished.push(x.serial); synced.set(x.serial, Date.now());
        const why = { review: '已報到，但名單狀態已改為非正取', undone: '報到後已被取消，未寫回', not_found: '試算表找不到這個序號' }[x.result];
        if (why) addReview(x.serial, why);
      });
      Offline.dequeue(code, finished);
      if (finished.length < items.length) backoff();
    } finally {
      syncing = false; renderOffline();
      if (Offline.queue().length && !retryAt) setTimeout(sync, 200);
    }
  }
  function backoff() { retryMs = Math.min(RETRY_MAX_MS, retryMs ? retryMs * 2 : RETRY_MIN_MS); retryAt = Date.now() + retryMs; }

  /** 下載名單；失敗就沿用裝置上已有的 */
  async function refreshRoster(first) {
    if (!pass || !session || rosterBusy || !Offline.supported) return;
    rosterBusy = true;
    const code = session, started = Date.now(), ver = undoVer;
    try {
      const r = await safe(() => api({ action: 'roster', session: code, first: first === true }, 20000));
      online = !r.lost; rosterErr = r.ok || r.lost ? '' : r.error;
      if (r.ok && code === session && ver === undoVer) {
        const queued = new Map(Offline.queue().filter(x => x.session === code).map(x => [x.serial, x.at]));
        r.people.forEach(x => {
          const old = findLocal(x.serial);
          if (x.checkedInAt) return;
          if (queued.has(x.serial)) { x.checkedInAt = hhmm(queued.get(x.serial)); x.checkedInDate = ymd(queued.get(x.serial)); }
          else if (old && old.checkedInAt && synced.get(x.serial) >= started) { x.checkedInAt = old.checkedInAt; x.checkedInDate = old.checkedInDate; }
        });
        roster = { session: code, date: r.date, people: r.people, at: Date.now() };
        await Offline.saveRoster(roster).then(ok => { storeFail = !ok; });
        showCount(localStats());
      }
    } finally {
      rosterBusy = false; lastCountAt = Date.now(); renderOffline();
      if (code !== session) openRoster();
    }
  }
  /** 換場次或登入後：先載入裝置上的名單，再嘗試更新 */
  async function openRoster() {
    const code = session;
    roster = null; renderOffline();
    if (!Offline.supported || !code) return;
    const saved = await Offline.loadRoster(code);
    if (code !== session || !pass) return;
    if (saved && !roster) {
      roster = saved;
      Offline.queue().filter(x => x.session === code).forEach(x => { const p = findLocal(x.serial); if (p && !p.checkedInAt) { p.checkedInAt = hhmm(x.at); p.checkedInDate = ymd(x.at); } });
      showCount(localStats());
    }
    renderOffline();
    await refreshRoster(!saved);
  }
  function renderOffline() {
    const n = Offline.supported ? Offline.queue().length : 0, bar = $('offline-bar');
    bar.classList.toggle('hidden', !pass);
    const parts = [];
    if (!Offline.supported) parts.push('這個瀏覽器不支援斷網報到，請保持網路連線');
    else if (!roster && rosterErr) parts.push('名單下載失敗（' + rosterErr + '），目前改為逐筆連線報到');
    else if (!roster) parts.push(rosterBusy || online ? '正在下載名單，完成前請保持網路連線' : '名單尚未下載，目前無法斷網報到');
    else parts.push((online ? '名單已下載 ' : '目前沒有網路，仍可報到。名單 ') + roster.people.length + ' 人（' + hhmm(roster.at) + ' 更新）');
    if (n) parts.push('尚有 ' + n + ' 筆未上傳，請勿清除瀏覽器資料');
    else if (roster) parts.push('報到資料已全部上傳');
    if (storeFail) parts.push('裝置儲存空間不足，請改用其他裝置');
    $('offline-text').textContent = parts.join('・');
    bar.className = 'ck-offline' + (pass ? '' : ' hidden') + (!Offline.supported || !roster ? ' off' : (n || !online || storeFail) ? ' warn' : '');
  }
  function addReview(serial, why) {
    const p = findLocal(serial), list = JSON.parse(store.get('ck-review') || '[]').filter(x => x.serial !== serial);
    list.push({ serial, name: p ? p.name : '', why }); store.set('ck-review', JSON.stringify(list)); renderReview();
  }
  function renderReview() {
    const list = JSON.parse(store.get('ck-review') || '[]');
    $('review').classList.toggle('hidden', !list.length);
    $('review').innerHTML = list.length ? '<h2>補傳後需要確認（' + list.length + '）</h2><ul class="ck-list">' + list.map(x =>
      '<li><div><div class="n">' + esc(x.name || x.serial) + '</div><div class="s">' + esc(x.serial + '・' + x.why) + '</div></div></li>').join('') + '</ul><button type="button" class="linkbtn" id="review-ok">已確認，關閉</button>' : '';
  }
  $('review').addEventListener('click', e => { if (e.target.id === 'review-ok') { store.del('ck-review'); renderReview(); } });
  $('offline-refresh').onclick = () => { retryAt = 0; sync(); refreshRoster(); };
  $('offline-clear').onclick = () => {
    const n = Offline.queue().length;
    if (n) return App.msg($('offline-msg'), '還有 ' + n + ' 筆報到沒有上傳，請連上網路等上傳完成後再清除。');
    if (!window.confirm('確定要清除這台裝置上的名單並登出嗎？\n報到紀錄都已上傳，不受影響。下次使用需要重新下載名單。')) return;
    Offline.clearRosters(); roster = null; store.del('ck-session'); clearPending(); store.del('ck-review'); renderReview(); logout('這台裝置上的名單已清除。');
  };
  window.addEventListener('online', () => { retryAt = 0; retryMs = 0; sync(); refreshRoster(); });
  window.addEventListener('storage', () => { if (pass) renderOffline(); }); // 另一個分頁上傳後，同步顯示筆數
  window.addEventListener('offline', () => { online = false; renderOffline(); });
  setInterval(() => { if (Offline.supported && pass && Date.now() >= retryAt && Offline.queue().length) sync(); }, 2000);

  async function checkinOnline(p) {
    const key = p.qr || p.serial;
    const startedAt = Date.now();
    let r = await safe(() => api(Object.assign({ action: 'checkin' }, p)));
    if (r.lost) {
      if (!lostAt.has(key)) lostAt.set(key, startedAt);
      if (!pass) return r;
      r = await safe(() => api(Object.assign({ action: 'checkin' }, p)));
      if (r.lost) return r;
    }
    const first = lostAt.get(key);
    lostAt.delete(key);
    if (first === undefined || !r.ok || r.result !== 'already') return r;
    const at = new Date(String(r.person.checkedInDate).replace(/\//g, '-') + 'T' + r.person.checkedInAt + ':00+08:00').getTime();
    // 報到時間只到分鐘，並容許裝置時鐘誤差 1 分鐘
    return at >= Math.floor(first / 60000) * 60000 - 60000 ? Object.assign({}, r, { result: p.force ? 'forced' : 'ok' }) : r;
  }

  /* ---------- 登入 ---------- */
  async function login(p, silent) {
    const box = $('login-msg');
    box.classList.add('hidden');
    const btn = $('login-btn');
    btn.disabled = true; btn.textContent = '登入中…';
    try {
      const openKey = Offline.open(p).catch(() => {});
      let r = await safe(() => post({ action: 'staffLogin', passcode: p }));
      await openKey;
      if (r.lost) { // 連不上：能解開裝置上的資料就代表通行碼正確，可斷網登入
        const meta = await Offline.loadMeta();
        if (!meta) { if (!silent) App.msg(box, r.error + (Offline.supported ? '這台裝置沒有可用的名單，或通行碼錯誤。' : '')); return; }
        r = meta; r.today = ymd(Date.now()).replace(/\//g, '-'); online = false;
      } else if (r.ok) { online = true; Offline.saveMeta({ ok: true, title: r.title, sessions: r.sessions }).catch(() => {}); }
      if (!r.ok) { if (!silent) App.msg(box, r.error); store.del('ck-pass'); return; }
      pass = p;
      store.set('ck-pass', p);
      $('event-title').textContent = r.title;
      const saved = store.get('ck-session');
      const today = r.sessions.find(s => s.date === r.today);
      $('session').innerHTML = r.sessions.map(s =>
        '<option value="' + esc(s.code) + '">' + esc(s.name + ' ' + s.dateText) + '</option>').join('');
      session = (r.sessions.find(s => s.code === saved) || today || r.sessions[0] || {}).code || '';
      $('session').value = session;
      $('login').classList.add('hidden');
      $('desk').classList.remove('hidden');
      $('logout').classList.remove('hidden');
      loadPending();
      renderReview();
      if (Offline.supported) { openRoster(); sync(); } else { renderOffline(); refreshCount(); }
      if (store.get('ck-kiosk') === '1') enterKiosk(); // 重新整理後仍停留在自助模式
    } catch (err) {
      if (!silent) App.msg(box, err.message);
    } finally {
      btn.disabled = false; btn.textContent = '登入';
    }
  }
  $('login').addEventListener('submit', e => {
    e.preventDefault();
    unlockAudio();
    const p = $('passcode').value.trim();
    if (!p) return App.msg($('login-msg'), '請輸入報到通行碼。');
    login(p);
  });
  function logout(reason) {
    exitKiosk();
    closeBig();
    clearPending();
    stopCam();
    pass = ''; roster = null; Offline.close(); renderOffline();
    store.del('ck-pass');
    $('desk').classList.add('hidden');
    $('logout').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('passcode').value = '';
    if (reason) App.msg($('login-msg'), reason);
  }
  $('logout').onclick = () => logout();
  Offline.supported && Offline.clearExpired(ymd(Date.now()).replace(/\//g, '-'));
  if (navigator.serviceWorker) navigator.serviceWorker.register('sw.js').catch(() => {}); // 斷網時仍能重新開啟本頁

  $('session').addEventListener('change', () => {
    session = $('session').value;
    store.set('ck-session', session);
    $('result').innerHTML = '';
    $('list').innerHTML = '';
    clearPending();
    if (Offline.supported) openRoster(); else refreshCount();
  });

  let countVer = 0, countBusy = false, lastCountAt = 0;
  function showCount(stats) {
    if (!stats) return;
    countVer++; lastCountAt = Date.now();
    $('count').innerHTML = esc(stats.checked) + ' <small>人已報到・正取 ' + esc(stats.ok) + ' 人</small>';
  }
  async function refreshCount() {
    if (Offline.supported) return refreshRoster(); // 名單更新時一併更新人數
    if (!pass || !session || countBusy || busy) return; // 正在處理掃描時不另外查人數
    countBusy = true;
    const ver = countVer, sess = session;
    try {
      const r = await api({ action: 'staffSearch', q: '__count_only__' });
      // 等待期間若已有報到／取消回傳較新的人數，或已切換場次，就不覆蓋
      if (r.ok && ver === countVer && sess === session) showCount(r.stats);
    } catch (e) {
      lastCountAt = Date.now() + COUNT_BACKOFF_MS; // 後端忙碌時暫緩更新人數，不增加負擔
    } finally { countBusy = false; }
  }
  // 自動更新已報到人數（兩台平板同時報到時彼此同步）：畫面顯示中每 45 秒一次；
  // 切回此分頁立即更新（距上次超過 10 秒）；背景時暫停。只更新人數，不影響結果畫面與掃描。
  const COUNT_MS = 45000, COUNT_FOCUS_MIN_MS = 10000, COUNT_BACKOFF_MS = 120000;
  setInterval(() => {
    if (!document.hidden && Date.now() - lastCountAt >= COUNT_MS - 1000) refreshCount();
  }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastCountAt >= COUNT_FOCUS_MIN_MS) refreshCount();
  });

  /* ---------- 分頁 ---------- */
  function tab(which) {
    $('tab-scan').setAttribute('aria-selected', which === 'scan');
    $('tab-find').setAttribute('aria-selected', which === 'find');
    $('pane-scan').classList.toggle('hidden', which !== 'scan');
    $('pane-find').classList.toggle('hidden', which !== 'find');
    if (which !== 'scan') stopCam();
    if (which === 'find') $('q').focus();
  }
  $('tab-scan').onclick = () => tab('scan');
  $('tab-find').onclick = () => tab('find');

  /* ---------- 結果顯示 ---------- */
  const TITLES = {
    ok: ['ok', '報到成功'],
    forced: ['ok', '報到成功（工作人員確認）'],
    already: ['warn', '已經報到過'],
    wrong_session: ['warn', '場次不符'],
    waitlist: ['warn', '此人目前為候補'],
    pending: ['warn', '報名資格尚未確認'],
    rejected: ['err', '報名未獲核可'],
    cancelled: ['err', '此筆報名已取消']
  };
  function showResult(r, via, opts) {
    const quiet = opts && opts.quiet; // quiet：只顯示結果卡（重看待處理項目），不跳全畫面、不出聲
    if (kiosk) return showKiosk(r);
    if (!r.ok) {
      $('result').innerHTML = '<div class="ck-result err"><h2>無法報到</h2><p style="margin:0">' + esc(r.error) + '</p></div>';
      if (!quiet) {
        signal('bad');
        showBig({ kind: 'err', title: '無法報到', body: '<p>' + esc(r.error) + '</p>' });
      }
      return;
    }
    showCount(r.stats);
    const p = r.person;
    const t = TITLES[r.result] || ['warn', r.result];
    let note = '';
    if (r.result === 'already') note = '報到時間 ' + esc(p.checkedInDate) + ' ' + esc(p.checkedInAt) + '，請確認是否為本人。';
    if (r.result === 'wrong_session') note = '此人報名的是「' + esc(p.sessionName) + '」，不是目前選擇的場次。';
    if (r.result === 'waitlist') note = '尚未遞補為正取。若現場有空位並經主辦單位同意，可按「仍要報到」。';
    if (r.result === 'pending') note = '此人的報名還沒有核可。請先聯絡主辦單位確認資格，經同意入場時，可按「仍要報到」。';
    if (r.result === 'rejected') note = '主辦單位未核可這筆報名。若現場經主辦單位同意入場，可按「仍要報到」。';
    if (r.result === 'cancelled') note = '此人已取消報名。若現場經主辦單位同意入場，可按「仍要報到」。';
    const veg = /素/.test(p.meal) ? '<span class="meal-veg">素食</span>' : '';
    const canForce = ['wrong_session', 'waitlist', 'pending', 'rejected', 'cancelled'].includes(r.result);
    const canUndo = r.result === 'ok' || r.result === 'forced' || r.result === 'already';
    $('result').innerHTML = '<div class="ck-result ' + t[0] + '"><h2>' + t[1] + '</h2>' +
      '<div class="who">' + esc(p.name) + veg + '</div>' +
      '<div class="meta">' + esc([p.unit, p.title].filter(Boolean).join('・')) + '</div>' +
      '<div class="meta">報名序號 ' + esc(p.serial) + '・' + esc(p.sessionName) + '・餐飲 ' + esc(p.meal || '—') +
      (p.checkedInAt && r.result !== 'already' ? '・' + esc(p.checkedInAt) + ' 報到' : '') + '</div>' +
      (note ? '<p style="margin:8px 0 0">' + note + '</p>' : '') +
      '<div class="actions">' +
      (canForce ? '<button type="button" class="btn small" data-force="' + esc(p.serial) + '">仍要報到</button>' : '') +
      (canUndo ? '<button type="button" class="linkbtn" data-undo="' + esc(p.serial) + '">取消這筆報到（掃錯人時）</button>' : '') +
      '</div></div>';
    if (!quiet) {
      signal(t[0] === 'ok' ? 'ok' : 'bad');
      showBig({
        kind: t[0], title: t[1],
        body: personHtml(p) + (note ? '<p class="note">' + note + '</p>' : ''),
        force: canForce ? p.serial : '',
        ms: t[0] === 'ok' ? 1800 : 0 // 成功自動關閉；異常停留到工作人員按下按鈕
      });
    }
    if (via === 'find') runFind(true);
  }
  const personHtml = p => '<div class="who">' + esc(p.name) + '</div>' +
    (/素/.test(p.meal) ? '<div><span class="veg">素食</span></div>' : '') +
    '<div class="meta">' + esc([p.unit, p.title].filter(Boolean).join('・')) + '</div>' +
    '<div class="meta">' + esc(p.serial + '・' + p.sessionName) + '</div>';

  /* ---------- 全畫面大字結果 ---------- */
  let bigOpen = false, bigTimer = 0;
  const ICONS = { ok: '✓', warn: '！', err: '✕' };
  function showBig(o) {
    clearTimeout(bigTimer);
    bigOpen = true;
    $('big').className = 'ck-big ' + o.kind;
    $('big-icon').textContent = ICONS[o.kind];
    $('big-title').textContent = o.title;
    $('big-body').innerHTML = o.body || '';
    $('big-actions').innerHTML = kiosk ? '' :
      (o.force ? '<button type="button" class="btn big ghost" data-force="' + esc(o.force) + '">仍要報到</button>' : '') +
      '<button type="button" class="btn big" data-close>' + (o.ms ? '下一位' : '關閉，繼續報到') + '</button>';
    const close = $('big-actions').querySelector('[data-close]');
    if (close) close.focus();
    if (o.ms) bigTimer = setTimeout(closeBig, o.ms);
  }
  function closeBig() {
    clearTimeout(bigTimer);
    if (!bigOpen) return;
    bigOpen = false;
    $('big').className = 'ck-big hidden';
    lastSeen = Date.now(); // 同一張 QR Code 還在鏡頭前時，不立刻重掃（從結果關閉起重新計算「移開」時間）
  }
  $('big').addEventListener('click', async e => {
    const f = e.target.closest('[data-force]');
    if (f) {
      f.disabled = true;
      const via = currentVia();
      showResult(await checkin({ serial: f.dataset.force, force: true }), via);
      return;
    }
    if (!kiosk && (e.target.closest('[data-close]') || $('big').classList.contains('ok'))) closeBig();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !kiosk) closeBig(); });

  /* ---------- 提示音與震動 ---------- */
  let audio = null, soundOn = store.get('ck-sound') !== 'off';
  function unlockAudio() { // 瀏覽器規定：需在使用者點按後才能發聲
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audio) audio = new AC();
      if (audio.state === 'suspended') audio.resume().then(soundHint, () => {});
      soundHint();
    } catch (e) { audio = null; }
  }
  function soundHint() { $('sound-hint').classList.toggle('hidden', !soundOn || !!(audio && audio.state === 'running')); }
  function tone(freq, at, dur, type) {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + at;
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(type === 'square' ? 0.25 : 0.5, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(audio.destination);
    o.start(t); o.stop(t + dur);
  }
  /** ok：兩聲上揚高音；bad：三聲低沉蜂鳴 */
  function signal(kind) {
    buzz(kind === 'ok' ? 120 : [80, 60, 80]);
    $('big').dataset.sound = kind;
    if (!soundOn || !audio || audio.state !== 'running') return;
    try {
      if (kind === 'ok') { tone(880, 0, 0.14, 'sine'); tone(1320, 0.15, 0.22, 'sine'); }
      else { tone(220, 0, 0.18, 'square'); tone(220, 0.25, 0.18, 'square'); tone(165, 0.5, 0.35, 'square'); }
    } catch (e) { /* 無法發聲時仍有畫面提示 */ }
  }
  function soundLabel() {
    $('sound-btn').textContent = '提示音：' + (soundOn ? '開' : '關');
    $('sound-btn').setAttribute('aria-pressed', soundOn);
  }
  soundLabel();
  $('sound-btn').onclick = () => { soundOn = !soundOn; store.set('ck-sound', soundOn ? 'on' : 'off'); soundLabel(); unlockAudio(); };
  $('sound-test').onclick = () => { unlockAudio(); signal('ok'); setTimeout(() => signal('bad'), 700); };
  document.addEventListener('pointerdown', unlockAudio);

  /* ---------- 自助報到模式 ---------- */
  let pending = [], selfDone = loadSelfDone(), facingBefore = 'environment';
  // 自助模式已報到名單改存 sessionStorage：重新整理頁面後，再掃同一張仍會顯示「您已完成報到」
  function loadSelfDone() { try { return new Set(JSON.parse(store.get('ck-selfdone')) || []); } catch (e) { return new Set(); } }
  function saveSelfDone() { store.set('ck-selfdone', JSON.stringify(Array.from(selfDone))); }
  function showKiosk(r) {
    if (r.lost) {
      signal('bad');
      return showBig({ kind: 'warn', title: '請再掃一次', body: '<p>連線較慢，這次沒有收到結果。</p><p class="note">重掃不會重複報到；若仍無法完成，請洽工作人員</p>', ms: 3000 });
    }
    if (!r.ok) {
      signal('bad');
      return showBig({ kind: 'err', title: '無法報到', body: '<p>' + esc(r.error) + '</p><p class="note">請洽工作人員</p>', ms: 5000 });
    }
    showCount(r.stats);
    const p = r.person;
    if (r.result === 'already' && selfDone.has(p.serial)) {
      // 本次自助模式內已報到過、又掃一次：顯示黃色警示（不列入待處理）
      signal('bad');
      return showBig({
        kind: 'warn', title: '您已經報到過',
        body: personHtml(p) + '<p class="note">報到時間 ' + esc(p.checkedInDate || '') + ' ' + esc(p.checkedInAt || '') + '</p>',
        ms: 2500
      });
    }
    if (r.result === 'ok' || r.result === 'forced') {
      selfDone.add(p.serial);
      saveSelfDone();
      signal('ok');
      return showBig({ kind: 'ok', title: '報到成功', body: personHtml(p) + '<p class="note">請入場</p>', ms: 2500 });
    }
    const t = TITLES[r.result] || ['warn', r.result];
    addPending(r, t[1]);
    signal('bad');
    showBig({ kind: t[0], title: '請洽工作人員', body: '<div class="who">' + esc(p.name) + '</div><p class="note">' + esc(t[1]) + '</p>', ms: 5000 });
  }
  function addPending(r, reason) {
    pending = pending.filter(x => x.r.person.serial !== r.person.serial);
    pending.push({ r, reason, at: new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }) });
    savePending();
  }
  function savePending() { store.set('ck-pending', JSON.stringify(pending)); renderPending(); }
  function loadPending() {
    try { pending = JSON.parse(store.get('ck-pending')) || []; } catch (e) { pending = []; }
    renderPending();
  }
  function clearPending() { pending = []; selfDone = new Set(); store.del('ck-pending'); store.del('ck-selfdone'); renderPending(); }
  function renderPending() {
    $('pending').classList.toggle('hidden', !pending.length);
    $('pending').innerHTML = pending.length ? '<h2>自助模式待處理（' + pending.length + '）</h2><ul class="ck-list">' + pending.map((x, i) =>
      '<li><div><div class="n">' + esc(x.r.person.name) + '</div><div class="s">' + esc(x.reason + '・' + x.r.person.serial + '・' + x.at) + '</div></div>' +
      '<button type="button" class="btn small" data-pending="' + i + '">處理</button></li>').join('') + '</ul>' : '';
  }
  $('pending').addEventListener('click', e => {
    const b = e.target.closest('[data-pending]');
    if (!b) return;
    const item = pending.splice(Number(b.dataset.pending), 1)[0];
    savePending();
    showResult(item.r, 'scan', { quiet: true });
    $('result').scrollIntoView({ block: 'nearest' });
  });

  function enterKiosk() {
    if (kiosk) return;
    closeBig();
    kiosk = true;
    store.set('ck-kiosk', '1');
    tab('scan');
    $('result').innerHTML = '';
    $('list').innerHTML = '';
    $('q').value = '';
    const o = $('session').selectedOptions[0];
    $('kiosk-session').textContent = o ? o.textContent : '';
    document.body.classList.add('kiosk');
    facingBefore = facing;
    setFacing('user'); // 自助模式預設用面向報到者的鏡頭（筆電只有一顆鏡頭時不受影響）
    soundHint();
    window.scrollTo(0, 0);
  }
  function exitKiosk() {
    $('unlock').classList.add('hidden');
    if (!kiosk) return;
    closeBig();
    kiosk = false;
    store.del('ck-kiosk');
    document.body.classList.remove('kiosk');
    $('result').innerHTML = '';
    $('sound-hint').classList.add('hidden');
    if (pass) setFacing(facingBefore);
  }
  $('kiosk-on').onclick = () => { unlockAudio(); enterKiosk(); };
  let wrong = 0, lockedUntil = 0;
  $('kiosk-off').onclick = () => {
    $('unlock-pass').value = '';
    $('unlock-msg').classList.add('hidden');
    $('unlock').classList.remove('hidden');
    $('unlock-pass').focus();
  };
  $('unlock-cancel').onclick = () => { $('unlock').classList.add('hidden'); lastSeen = Date.now(); };
  $('unlock-form').addEventListener('submit', e => {
    e.preventDefault();
    if (Date.now() < lockedUntil) return App.msg($('unlock-msg'), '輸入錯誤次數過多，請稍候 30 秒。');
    const v = $('unlock-pass').value.trim();
    $('unlock-pass').value = '';
    if (v !== pass) {
      if (++wrong >= 5) { wrong = 0; lockedUntil = Date.now() + 30000; }
      return App.msg($('unlock-msg'), '通行碼錯誤。');
    }
    wrong = 0;
    exitKiosk();
  });
  $('result').addEventListener('click', async e => {
    if (kiosk) return;
    const f = e.target.closest('[data-force]'), u = e.target.closest('[data-undo]');
    if (f) { f.disabled = true; showResult(await checkin({ serial: f.dataset.force, force: true }), currentVia()); }
    if (u) {
      u.disabled = true;
      const r = await undoCheckin(u.dataset.undo);
      if (r.ok) {
        showCount(r.stats);
        selfDone.delete(u.dataset.undo); saveSelfDone();
        $('result').innerHTML = '<div class="ck-result warn"><h2>已取消報到</h2><p style="margin:0">' + esc(r.person.name) + '（' + esc(r.person.serial) + '）的報到紀錄已清除。</p></div>';
        if (currentVia() === 'find') runFind(true);
      } else showResult(r);
    }
  });
  const currentVia = () => ($('pane-find').classList.contains('hidden') ? 'scan' : 'find');
  async function safe(fn) {
    try { return await fn(); } catch (err) { return { ok: false, error: err.message, lost: !!err.lost }; }
  }
  function buzz(pattern) { try { const ua = navigator.userActivation; if (navigator.vibrate && (!ua || ua.hasBeenActive)) navigator.vibrate(pattern); } catch (e) { /* ignore */ } }

  /* ---------- 相機掃描 ---------- */
  // 重複掃描判斷：以「QR 是否離開鏡頭」為準。同一張持續在鏡頭前不重複處理；
  // 移開超過 ABSENT_MS（從結果畫面關閉起算）後再掃，視為新的一次。
  const ABSENT_MS = 1500;
  let stream = null, raf = 0, busy = false, last = '', lastSeen = 0, starting = false, facing = 'environment';
  let detector = null, detecting = false, lastTry = 0, scanN = 0;
  const video = $('video'), canvas = $('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });

  // 優先使用瀏覽器內建的 BarcodeDetector（原生、速度快）；不支援時退回 jsQR
  try {
    if ('BarcodeDetector' in window) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch (e) { detector = null; }

  $('start-cam').onclick = () => { unlockAudio(); last = ''; startCam(); }; // 手動開啟相機時，同一張可重新掃描
  $('flip-cam').onclick = () => setFacing(facing === 'user' ? 'environment' : 'user');
  function setFacing(f) {
    facing = f;
    $('pane-scan').classList.toggle('mirror', f === 'user');
    if (stream || kiosk) { stopCam(); startCam(); }
  }
  function camError(title, text) {
    $('result').innerHTML = '<div class="ck-result err"><h2>' + title + '</h2><p style="margin:0">' + text + '</p></div>';
    if (kiosk) showBig({ kind: 'err', title: title, body: '<p class="note">請洽工作人員</p>', ms: 5000 });
  }
  async function startCam() {
    if (starting) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      camError('無法使用相機', '此瀏覽器不支援相機，或網址不是 https。請改用「搜尋姓名／單位／序號」。');
      return;
    }
    starting = true;
    try {
      // 要求 1920x1080：預設解析度常只有 640x480，手機螢幕上的 QR 太小、辨識慢
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
      if (stream) stopCam();
      stream = s;
      // 盡量啟用連續自動對焦（不支援的裝置會忽略）
      try {
        const track = s.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      } catch (e) { /* 對焦設定失敗不影響掃描 */ }
    } catch (err) {
      camError('相機未啟用', '請在瀏覽器允許相機權限後再試一次，或改用搜尋報到。');
      return;
    } finally {
      starting = false;
    }
    if (!pass) return stopCam(); // 等待授權期間已登出
    video.srcObject = stream;
    await video.play().catch(() => {});
    $('idle').classList.add('hidden');
    $('frame').classList.remove('hidden');
    raf = requestAnimationFrame(tick);
  }
  function stopCam() {
    cancelAnimationFrame(raf);
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
    video.srcObject = null;
    $('idle').classList.remove('hidden');
    $('frame').classList.add('hidden');
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCam();
    else if (kiosk) startCam();
  });

  /** 解出目前影像中的 QR 文字；沒有則回傳空字串 */
  async function decodeFrame() {
    if (detector) {
      try {
        const codes = await detector.detect(video);
        return codes && codes.length ? codes[0].rawValue : '';
      } catch (e) { detector = null; /* 失敗就改用 jsQR */ }
    }
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return '';
    // 多數時候只解「畫面中央」並保持原始解析度（QR 在鏡頭裡通常很小，整張縮小後反而解不出來）；
    // 每 4 次改解整張畫面（縮到 800 寬），讓偏離中央的 QR 也掃得到
    let sx = 0, sy = 0, sw = vw, sh = vh, w, h;
    if (++scanN % 4 !== 0) {
      sh = Math.round(vh * 0.8); sw = Math.min(vw, sh);
      sx = Math.round((vw - sw) / 2); sy = Math.round((vh - sh) / 2);
      w = sw; h = sh;
    } else {
      w = Math.min(800, vw); h = Math.round(vh * (w / vw));
    }
    canvas.width = w; canvas.height = h;
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
    const code = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
    return code && code.data ? code.data : '';
  }
  async function tick() {
    if (!stream) return;
    const now = Date.now();
    // jsQR 較吃效能，限制約每 60ms 解一次；BarcodeDetector 每幀都可解
    if (video.readyState >= 2 && !busy && !detecting && !bigOpen && $('unlock').classList.contains('hidden') &&
        (detector || now - lastTry >= 60)) {
      detecting = true; lastTry = now;
      let text = '';
      try { text = await decodeFrame(); } catch (e) { text = ''; }
      detecting = false;
      if (!stream) return; // 解碼期間相機已關閉
      if (text) {
        const t = Date.now();
        const fresh = text !== last || t - lastSeen > ABSENT_MS;
        last = text; lastSeen = t; // 持續停在鏡頭前的同一張不重複處理
        if (fresh) handleScan(text);
      }
    }
    raf = requestAnimationFrame(tick);
  }
  async function handleScan(text) {
    busy = true;
    buzz(30); // 一掃到就有回饋，不用等後端回應
    $('result').innerHTML = '<div class="ck-result"><h2>查詢中…</h2></div>';
    $('kiosk-session').classList.add('busy');
    const r = await checkin({ qr: text });
    $('kiosk-session').classList.remove('busy');
    if (pass || !r.ok) showResult(r, 'scan');
    lastSeen = Date.now();
    if (r.lost) last = ''; // 沒收到結果：結果畫面關閉後，同一張不必移開就能重掃
    busy = false; // 全畫面結果開啟期間不會掃描
  }

  /* ---------- 搜尋報到 ---------- */
  $('find').addEventListener('submit', e => { e.preventDefault(); runFind(); });
  function localSearch(text) {
    if (!roster || roster.session !== session) return null;
    const norm = v => String(v).toUpperCase().replace(/\s+/g, ''), q = norm(text);
    const items = roster.people.filter(p => !q || [p.serial, p.name, p.unit].some(v => norm(v).indexOf(q) >= 0))
      .sort((a, b) => a.unit.localeCompare(b.unit, 'zh-Hant') || a.name.localeCompare(b.name, 'zh-Hant'));
    if (!items.length && online) return null; // 可能是剛報名的人：連線再查一次
    return { ok: true, total: items.length, items: items.slice(0, 50), stats: localStats() };
  }
  async function runFind(keepResult) {
    const btn = $('find-btn');
    btn.disabled = true;
    if (!keepResult) $('result').innerHTML = '';
    const r = localSearch($('q').value) || await safe(() => api({ action: 'staffSearch', q: $('q').value.trim() }));
    btn.disabled = false;
    if (!r.ok) { $('list').innerHTML = ''; return showResult(r); }
    showCount(r.stats);
    $('find-hint').textContent = r.total ? '找到 ' + r.total + ' 筆' + (r.total > 50 ? '，只顯示前 50 筆，請輸入更多字縮小範圍。' : '。') : '查無符合的報名者。現場報名者請另行登記。';
    $('list').innerHTML = r.items.map(p => {
      const tag = p.status === '正取' ? '' : '（' + esc(p.status) + '）';
      // 已報到（含「出席＝是但報到時間未記錄」）：顯示時間＋「取消報到」，供工作人員更正誤報到
      const right = p.checkedInAt
        ? '<span class="ck-right"><span class="done">✓ ' + esc(p.checkedInAt) + ' 已報到</span>' +
          (kiosk ? '' : '<button type="button" class="linkbtn" data-list-undo="' + esc(p.serial) + '" data-name="' + esc(p.name) + '">取消報到</button>') + '</span>'
        : '<button type="button" class="btn small" data-checkin="' + esc(p.serial) + '">報到</button>';
      return '<li><div><div class="n">' + esc(p.name) + tag + (/素/.test(p.meal) ? '<span class="meal-veg">素食</span>' : '') + '</div>' +
        '<div class="s">' + esc([p.unit, p.title, p.serial].filter(Boolean).join('・')) + '</div></div>' + right + '</li>';
    }).join('');
  }
  $('list').addEventListener('click', async e => {
    const u = e.target.closest('[data-list-undo]');
    if (u) {
      if (kiosk) return; // 自助模式不提供取消
      const who = u.dataset.name + '（' + u.dataset.listUndo + '）';
      if (!window.confirm('確定要取消「' + who + '」的報到嗎？\n報到時間與出席紀錄將被清除。')) return;
      u.disabled = true;
      const r = await undoCheckin(u.dataset.listUndo);
      if (r.ok) {
        showCount(r.stats);
        selfDone.delete(u.dataset.listUndo); saveSelfDone();
        $('result').innerHTML = '<div class="ck-result warn"><h2>已取消報到</h2><p style="margin:0">' + esc(r.person.name) + '（' + esc(r.person.serial) + '）的報到紀錄已清除。</p></div>';
        runFind(true);
      } else { u.disabled = false; showResult(r); }
      return;
    }
    const b = e.target.closest('[data-checkin]');
    if (!b) return;
    b.disabled = true;
    showResult(await checkin({ serial: b.dataset.checkin }), 'find');
    $('result').scrollIntoView({ block: 'nearest' });
  });

  const remembered = store.get('ck-pass');
  if (remembered && App.hasApi) login(remembered, true);
})();
