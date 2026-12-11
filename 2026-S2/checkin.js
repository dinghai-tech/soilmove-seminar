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

  async function api(p) {
    const r = await App.post(Object.assign({ passcode: pass, session }, p));
    if (!r.ok && (r.code === 'BAD_PASSCODE' || r.code === 'NO_PASSCODE')) logout(r.error);
    return r;
  }

  /* ---------- 登入 ---------- */
  async function login(p, silent) {
    const box = $('login-msg');
    box.classList.add('hidden');
    const btn = $('login-btn');
    btn.disabled = true; btn.textContent = '登入中…';
    try {
      const r = await App.post({ action: 'staffLogin', passcode: p });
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
      refreshCount();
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
    pass = '';
    store.del('ck-pass');
    $('desk').classList.add('hidden');
    $('logout').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('passcode').value = '';
    if (reason) App.msg($('login-msg'), reason);
  }
  $('logout').onclick = () => logout();
  const remembered = store.get('ck-pass');
  if (remembered && App.hasApi) login(remembered, true);

  $('session').addEventListener('change', () => {
    session = $('session').value;
    store.set('ck-session', session);
    $('result').innerHTML = '';
    $('list').innerHTML = '';
    clearPending();
    refreshCount();
  });

  function showCount(stats) {
    if (stats) $('count').innerHTML = esc(stats.checked) + ' <small>人已報到・正取 ' + esc(stats.ok) + ' 人</small>';
  }
  async function refreshCount() {
    try { const r = await api({ action: 'staffSearch', q: '__count_only__' }); if (r.ok) showCount(r.stats); } catch (e) { /* 只影響人數顯示 */ }
  }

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
    if (r.result === 'cancelled') note = '此人已取消報名。若現場經主辦單位同意入場，可按「仍要報到」。';
    const veg = /素/.test(p.meal) ? '<span class="meal-veg">素食</span>' : '';
    const canForce = r.result === 'wrong_session' || r.result === 'waitlist' || r.result === 'cancelled';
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
      showResult(await safe(() => api({ action: 'checkin', serial: f.dataset.force, force: true })), via);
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
    if (f) { f.disabled = true; showResult(await safe(() => api({ action: 'checkin', serial: f.dataset.force, force: true })), currentVia()); }
    if (u) {
      u.disabled = true;
      const r = await safe(() => api({ action: 'checkinUndo', serial: u.dataset.undo }));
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
    try { return await fn(); } catch (err) { return { ok: false, error: err.message }; }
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
    const r = await safe(() => api({ action: 'checkin', qr: text }));
    $('kiosk-session').classList.remove('busy');
    if (pass || !r.ok) showResult(r, 'scan');
    lastSeen = Date.now();
    busy = false; // 全畫面結果開啟期間不會掃描
  }

  /* ---------- 搜尋報到 ---------- */
  $('find').addEventListener('submit', e => { e.preventDefault(); runFind(); });
  async function runFind(keepResult) {
    const btn = $('find-btn');
    btn.disabled = true;
    if (!keepResult) $('result').innerHTML = '';
    const r = await safe(() => api({ action: 'staffSearch', q: $('q').value.trim() }));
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
      const r = await safe(() => api({ action: 'checkinUndo', serial: u.dataset.listUndo }));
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
    showResult(await safe(() => api({ action: 'checkin', serial: b.dataset.checkin })), 'find');
    $('result').scrollIntoView({ block: 'nearest' });
  });
})();
