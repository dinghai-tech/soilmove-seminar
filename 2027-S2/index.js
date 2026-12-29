(function () {
  const { esc } = App;
  const $ = id => document.getElementById(id);
  const STATE_LABEL = { open: '報名中', waitlist: '正取已滿，可登記候補', full: '已額滿', closed: '已截止' };
  const stateLabel = s => (s.notYet ? '尚未開放' : STATE_LABEL[s.state]);
  let data = null;

  /* ---------- 單位名稱檢核（規則與後端 unitError_ 相同，後端會再檢查一次） ---------- */
  const UNIT_BLOCK = /^(無|沒有|個人|自營|自僱|自雇|自由業|不詳|未知|測試|[0-9０-９]+|[A-Za-zＡ-Ｚａ-ｚ]+|[^0-9A-Za-z\u3400-\u9fff]+)$/;
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;
  const SHORT_MSG = '您填寫的名稱似乎過短，請確認是否已包含完整公司全銜';
  const cjkCount = s => (String(s || '').match(CJK) || []).length;
  const squash = s => String(s || '').replace(/[\s\u3000]+/g, '');
  let unitRule = { personal: '個人報名' };
  let unitTouched = false; // 離開過欄位後，才即時顯示紅色錯誤；輸入中只提示「過短」
  let savedUnit = '';

  /* ---------- 講義下載（清單在 handouts.js，不需連線後端；清單為空時不顯示） ---------- */
  (function renderHandouts() {
    const list = (Array.isArray(window.HANDOUTS) ? window.HANDOUTS : []).filter(h => h && h.title && h.file);
    if (!list.length) return;
    $('handouts').innerHTML = list.map(h =>
      '<li><a href="' + esc(encodeURI(String(h.file).trim())) + '" target="_blank" rel="noopener" download>' +
      '<span class="pdf">PDF</span><span class="t">' + esc(h.title) + '</span></a>' +
      (h.note ? '<span class="s">' + esc(h.note) + '</span>' : '') + '</li>').join('');
    $('handouts-sec').classList.remove('hidden');
    $('nav-handouts').classList.remove('hidden');
  })();

  function unitError(unit) {
    const u = squash(unit);
    if (!u || UNIT_BLOCK.test(u) || /^(.+?)\1+$/.test(u)) {
      return '請填寫完整的單位名稱（不可填「無」「個人」「自營」、純數字、純英文、符號或重複文字）。個人或自由接案者請勾選「我是個人／自由接案者」。';
    }
    if (cjkCount(u) < 4) return '單位名稱至少需 4 個中文字，請填寫完整公司全銜（請勿填寫簡稱）。';
    return '';
  }

  function unitNote(kind, text) {
    const el = $('unit-check');
    if (!kind) { el.classList.add('hidden'); $('unit').removeAttribute('aria-invalid'); return; }
    el.className = 'field-note ' + kind;
    el.textContent = text;
    if (kind === 'err') $('unit').setAttribute('aria-invalid', 'true'); else $('unit').removeAttribute('aria-invalid');
  }

  /** 回傳是否合格；輸入中（keyup）字數 < 4 顯示黃色警示，離開欄位（blur）後顯示完整檢核結果 */
  function checkUnit(strict) {
    if ($('individual').checked) { unitNote(); return true; }
    const u = squash($('unit').value);
    if (!u) { unitNote(); return false; }
    const err = unitError($('unit').value);
    if (u.length < 4) { unitNote('warn', SHORT_MSG); return false; }
    if (err && (strict || unitTouched)) { unitNote('err', err); return false; }
    unitNote();
    return !err;
  }

  function setIndividual(on) {
    const unit = $('unit');
    if (on) {
      if (unit.value !== unitRule.personal) savedUnit = unit.value;
      unit.value = unitRule.personal;
    } else if (unit.value === unitRule.personal) {
      unit.value = savedUnit;
    }
    unit.readOnly = on;
    unit.classList.toggle('locked', on);
    unit.setAttribute('aria-readonly', String(on));
    unitNote();
  }

  $('unit').addEventListener('keyup', () => checkUnit(false));
  $('unit').addEventListener('input', () => checkUnit(false));
  $('unit').addEventListener('blur', () => { if (squash($('unit').value)) { unitTouched = true; checkUnit(true); } });
  $('individual').addEventListener('change', e => { setIndividual(e.target.checked); if (!e.target.checked) $('unit').focus(); });

  async function load() {
    if (!App.hasApi) { $('setup-note').classList.remove('hidden'); $('event').innerHTML = ''; return; }
    try {
      data = await App.get({ action: 'config' });
      if (!data.ok) throw new Error(data.error);
    } catch (e) {
      $('event').innerHTML = '<p class="msg err">' + esc(e.message || '活動資訊載入失敗') + '，請重新整理頁面。</p>';
      return;
    }
    lastLoad = Date.now();
    seatsSig = seatSignature(data.sessions);
    renderSite(data.site);
    renderEvent(data.sessions[0]);
    renderAgenda(data.agenda);
    renderForm(data);
    renderFaq(data.faq);
    const fb = data.sessions.some(s => s.feedbackOpen);
    $('nav-feedback').classList.toggle('hidden', !fb);
    $('foot-feedback').classList.toggle('hidden', !fb);
  }

  /* ---------- V7：名額自動更新（頁面開著時，避免顯示過時的剩餘席次） ---------- */
  const REFRESH_MS = 90 * 1000;          // 頁面在前景時每 90 秒更新一次
  const FOCUS_MIN_MS = 20 * 1000;        // 切回分頁時，距上次更新超過 20 秒才更新
  const IDLE_STOP_MS = 30 * 60 * 1000;   // 30 分鐘沒有操作就停止定時更新（切回分頁仍會更新），節省 Apps Script 用量
  let lastLoad = 0, lastActive = Date.now(), seatsSig = '', refreshing = false;
  const seatSignature = list => JSON.stringify(list.map(s => [s.code, s.state, s.notYet, s.capacity, s.remaining, s.waitRemaining, s.dateText, s.time, s.venue, s.address, s.deadlineText]));
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(ev => window.addEventListener(ev, () => { lastActive = Date.now(); }, { passive: true }));

  async function refreshSeats() {
    if (refreshing || !data || !data.ok || document.visibilityState !== 'visible') return;
    if ($('submit-btn').textContent !== '送出報名') return; // 送出中不更新
    refreshing = true;
    try {
      const d = await App.get({ action: 'config' });
      if (!d || !d.ok) return;
      lastLoad = Date.now();
      const sig = seatSignature(d.sessions);
      if (sig === seatsSig) return; // 名額沒變就不重畫
      seatsSig = sig;
      data.sessions = d.sessions;
      renderEvent(d.sessions[0]);
    } catch (e) { /* 更新失敗不影響頁面，下次再試 */ }
    finally { refreshing = false; }
  }
  setInterval(() => { if (Date.now() - lastActive < IDLE_STOP_MS) refreshSeats(); }, REFRESH_MS);
  const onBack = () => { if (document.visibilityState === 'visible' && Date.now() - lastLoad > FOCUS_MIN_MS) { lastActive = Date.now(); refreshSeats(); } };
  document.addEventListener('visibilitychange', onBack);
  window.addEventListener('focus', onBack);

  function renderSite(s) {
    $('hero-year').textContent = s.program || '';
    $('hero-title').textContent = s.title;
    document.title = s.title + '｜線上報名';
    $('brand').textContent = s.host || $('brand').textContent;
    $('hosts').innerHTML = (s.host ? '<dt>主辦機關</dt><dd>' + esc(s.host) + '</dd>' : '') +
      (s.coHost ? '<dt>協辦單位</dt><dd>' + esc(s.coHost) + '</dd>' : '');
    $('hero-fee').textContent = s.fee || '';
    $('purpose').innerHTML = String(s.purpose || '').split(/\n+/).map(p => '<p>' + esc(p) + '</p>').join('');
    $('privacy').textContent = s.privacy || '';
    if (s.unitPersonal) unitRule.personal = s.unitPersonal;
    $('foot').innerHTML =
      '<div><h3>報名諮詢</h3><p>' + esc(s.contactName) + '</p>' +
      (s.contactPhone ? '<p>電話 <a href="tel:' + esc(s.contactPhone.replace(/[^\d+#]/g, '')) + '">' + esc(s.contactPhone) + '</a></p>' : '') +
      (s.contactEmail ? '<p>信箱 <a href="mailto:' + esc(s.contactEmail) + '">' + esc(s.contactEmail) + '</a></p>' : '') +
      (s.serviceHours ? '<p>服務時間 ' + esc(s.serviceHours) + '</p>' : '') + '</div>' +
      '<div><h3>主辦</h3><p>' + esc(s.host) + '</p>' + (s.coHost ? '<p>協辦：' + esc(s.coHost) + '</p>' : '') + '</div>' +
      '<div><h3>已經報名了？</h3><p><a href="lookup.html">查詢或取消報名</a></p>' +
      '<p class="hidden" id="foot-feedback"><a href="feedback.html">填寫回饋問卷</a></p></div>';
  }

  /* ---------- 活動資訊（只有一場，不必選擇） ---------- */
  function renderEvent(s) {
    if (!s) { $('event').innerHTML = '<p class="msg warn">活動資訊尚未公告。</p>'; $('submit-btn').disabled = true; return; }
    const used = s.capacity ? (s.capacity - s.remaining) / s.capacity : 0;
    const place = [s.address, s.venue].filter(Boolean).join(' ');
    // 正取名額一律顯示；報名中加上剩餘名額，候補中加上候補剩餘
    const left = s.state === 'open' ? '剩餘 <b>' + s.remaining + '</b> 席' : s.state === 'waitlist' ? '候補剩 <b>' + s.waitRemaining + '</b> 位' : '';
    $('event').innerHTML = '<article class="event" data-state="' + (s.notYet ? 'soon' : esc(s.state)) + '">' +
      '<div class="head"><h2>' + esc(s.name) + '</h2><span class="state">' + stateLabel(s) + '</span></div>' +
      '<dl><dt>日期</dt><dd class="date">' + esc(s.dateText) + '</dd>' +
      (s.time ? '<dt>時間</dt><dd>' + esc(s.time) + '</dd>' : '') +
      '<dt>地點</dt><dd>' + esc(s.venue) + (s.address ? '<span class="sub">' + esc(s.address) + '</span>' : '') +
      (place ? '<a class="sub" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(place) + '">在 Google 地圖查看</a>' : '') + '</dd>' +
      (s.deadlineText ? '<dt>報名截止</dt><dd>' + esc(s.deadlineText) + '</dd>' : '') + '</dl>' +
      '<div class="seats"><span>正取 <b>' + s.capacity + '</b> 席</span>' + (left ? '<span class="left">' + left + '</span>' : '') + '</div>' +
      '<div class="bar" role="img" aria-label="已報名 ' + (s.capacity - s.remaining) + ' 人，名額 ' + s.capacity + ' 人"><div style="width:' + Math.min(100, Math.round(used * 100)) + '%"></div></div>' +
      '</article>';
    $('picked').innerHTML = '<b>' + esc(s.dateText + (s.time ? ' ' + s.time : '')) + '</b><br>' + esc(s.venue);
    if (s.deadlineText) $('note-deadline').textContent = '線上報名至 ' + s.deadlineText + ' 截止';

    if (s.state === 'full' || s.state === 'closed') {
      App.msg($('form-msg'), s.notYet ? '目前尚未開放報名，請留意後續公告。' : s.state === 'full' ? '正取與候補名額都已額滿。' : '線上報名已截止。', 'warn');
      $('submit-btn').disabled = true;
    } else if ($('submit-btn').disabled && $('submit-btn').textContent === '送出報名') {
      $('submit-btn').disabled = false;
      $('form-msg').classList.add('hidden');
    }
  }

  function renderAgenda(rows) {
    $('agenda-list').innerHTML = rows.map(a =>
      '<li class="' + (a.time ? '' : 'notime') + '">' + (a.time ? '<span class="t">' + esc(a.time) + '</span>' : '') +
      '<div>' + esc(a.topic) + (a.speaker ? '<div class="s">' + esc(a.speaker) + '</div>' : '') + '</div></li>').join('');
    $('agenda').classList.toggle('hidden', !rows.length);
  }

  function renderForm(d) {
    // 重新整理名額時保留使用者已選的項目
    const prev = { orgType: val('orgType'), meal: val('meal') };
    const radios = (id, name, items) => {
      $(id).innerHTML = items.map(v => '<label class="choice"><input type="radio" name="' + name + '" value="' + esc(v) + '"><span>' + esc(v) + '</span></label>').join('');
    };
    radios('org-choices', 'orgType', d.site.orgTypes);
    radios('meal-choices', 'meal', d.site.meals);
    Object.keys(prev).forEach(name => {
      if (!prev[name]) return;
      const el = document.querySelector('[name="' + name + '"][value="' + CSS.escape(prev[name]) + '"]');
      if (el && !el.disabled) el.checked = true;
    });
  }

  function renderFaq(list) {
    $('faq-list').innerHTML = list.map(f => '<details class="faq"><summary>' + esc(f.q) + '</summary><p>' + esc(f.a) + '</p></details>').join('');
  }

  const val = name => { const el = document.querySelector('[name="' + name + '"]:checked'); return el ? el.value : ''; };

  /* ---------- Email 網域錯字：提示後由報名者選擇更正，或確認原本的 Email 正確 ---------- */
  const MAIL_DOMAINS = ['gmail.com', 'yahoo.com.tw', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com'];
  // 與上面的網域很像、但確實存在的網域，不提示
  const MAIL_REAL = ['ymail.com', 'mail.com', 'email.com', 'hotmail.com.tw', 'outlook.com.tw', 'gmx.com', 'yahoo.com.hk', 'yahoo.com.cn'];
  const MAIL_FIX = { 'gmail.com.tw': 'gmail.com', 'gmail.tw': 'gmail.com', 'gmail': 'gmail.com', 'yahoo.tw': 'yahoo.com.tw' };
  let emailOk = ''; // 報名者已確認正確的 Email

  /** 兩個字串是否只差一個字（多、少、不同，或相鄰兩字對調） */
  function oneOff(a, b) {
    if (a === b || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
    return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  }

  /** 看起來打錯時回傳建議的 Email，否則回傳空字串 */
  function emailSuggest(email) {
    const at = email.lastIndexOf('@');
    if (at < 1) return '';
    const d = email.slice(at + 1).toLowerCase();
    if (MAIL_DOMAINS.includes(d) || MAIL_REAL.includes(d)) return '';
    let to = MAIL_FIX[d];
    if (to === undefined) to = MAIL_DOMAINS.find(x => oneOff(d, x));
    if (!to) {
      const t = d.replace(/\.(gvo|gov|goc|ogv)\.(tw|te|rw|tww|w)$/, '.gov.tw').replace(/\.(com|cmo|ocm)\.(tw|te|rw|tww)$/, '.com.tw').replace(/\.(con|cmo|ocm|comm|vom)$/, '.com');
      if (t !== d) to = t;
    }
    return to ? email.slice(0, at + 1) + to : '';
  }

  /** 顯示或隱藏提示；需要報名者選擇時回傳 true */
  function checkEmail() {
    const email = $('email').value.trim(), to = email === emailOk ? '' : emailSuggest(email), n = $('email-note');
    n.classList.toggle('hidden', !to);
    n.innerHTML = to ? '您輸入的是 <b>' + esc(email) + '</b>，是否應為 <b>' + esc(to) + '</b>？<br>' +
      '<button type="button" class="linkbtn" id="email-fix">改為 ' + esc(to) + '</button><br><button type="button" class="linkbtn" id="email-keep">原本的 Email 正確</button>' : '';
    if (!to) return false;
    $('email-fix').onclick = () => { $('email').value = to; checkEmail(); $('email').focus(); };
    $('email-keep').onclick = () => { emailOk = email; checkEmail(); $('email').focus(); };
    return true;
  }
  $('email').addEventListener('change', checkEmail);

  $('reg-form').addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('form-msg');
    box.classList.add('hidden');
    const p = {
      action: 'register',
      session: data && data.sessions && data.sessions[0] ? data.sessions[0].code : '', orgType: val('orgType'), meal: val('meal'),
      unit: $('individual').checked ? unitRule.personal : $('unit').value, individual: $('individual').checked,
      name: $('name').value, title: $('title').value,
      email: $('email').value.trim(), phone: $('phone').value.trim(), note: $('note').value,
      website: $('website').value, consent: $('consent').checked
    };
    const missing = [];
    if (!p.session) return App.msg(box, '活動資訊還沒有載入，請重新整理頁面後再試。');
    if (!p.orgType) missing.push('機關類別');
    if (!p.unit.trim()) missing.push('單位名稱');
    if (!p.name.trim()) missing.push('姓名');
    if (!p.title.trim()) missing.push('職稱');
    if (!p.email) missing.push('Email');
    if (!p.phone) missing.push('聯絡電話');
    if (!p.meal) missing.push('餐飲需求');
    if (missing.length) return App.msg(box, '請填寫：' + missing.join('、') + '。');
    if (!p.individual) {
      const ue = unitError(p.unit);
      if (ue) {
        unitTouched = true;
        unitNote('err', ue);
        App.msg(box, '單位名稱：' + ue);
        $('unit').focus();
        return;
      }
    }
    if (checkEmail()) { App.msg(box, 'Email 可能打錯了，請在 Email 欄位下方選擇更正，或確認原本的 Email 正確。', 'warn'); $('email-fix').focus(); return; }
    if (!p.consent) return App.msg(box, '請先閱讀並勾選同意個人資料蒐集告知事項。');

    const btn = $('submit-btn');
    btn.disabled = true; btn.textContent = '送出中…';
    try {
      const r = await App.post(p);
      if (!r.ok) {
        App.msg(box, r.error || '報名未完成，請再試一次。', r.code === 'DUPLICATE' ? 'warn' : 'err');
        if (r.code === 'DUPLICATE') box.insertAdjacentHTML('beforeend', ' <a href="lookup.html">前往查詢</a>');
        if (r.code === 'FULL' || r.code === 'CLOSED') load();
        if (r.code === 'BAD_UNIT') { unitTouched = true; unitNote('err', r.error); $('unit').focus(); }
        return;
      }
      showResult(r, p.email);
      load();
    } catch (err) {
      App.msg(box, err.message);
    } finally {
      btn.disabled = false; btn.textContent = '送出報名';
    }
  });

  function showResult(r, email) {
    const ok = r.status === '正取';
    const info = '<dl><dt>場次</dt><dd>' + esc(r.sessionName) + '</dd><dt>日期</dt><dd>' + esc(r.dateText) + '</dd><dt>地點</dt><dd>' + esc(r.venue) + '</dd></dl>';
    $('result').innerHTML = ok
      ? '<div class="msg ok">報名成功！確認信已寄至 ' + esc(email) + '（如未收到，請檢查垃圾郵件匣）。</div>' +
        '<div class="ticket' + (r.qr ? '' : ' waiting') + '">' +
        (r.qr ? '<div class="qr">' + App.qrSvg(r.qr) + '</div>' : '') +
        '<div><span class="muted">報名序號</span>' +
        '<div class="serial">' + esc(r.serial) + '</div>' + info + '</div></div>' +
        '<p class="hint">活動當天請於報到處出示這個 QR Code（確認信中也有）完成報到。忘記帶時，可到「<a href="lookup.html">查詢／取消報名</a>」頁面重新顯示，或提供報名序號。</p>'
      : '<div class="msg warn">正取名額已滿，您已登記為候補。' + '有名額釋出時，系統會依序自動遞補並寄信通知您。</div>' +
        '<div class="ticket waiting"><div><span class="muted">候補序號</span><div class="serial">' + esc(r.serial) + '</div>' + info + '</div></div>';
    $('result').insertAdjacentHTML('beforeend', '<p><button type="button" class="btn ghost" id="again">再報名一位</button></p>');
    $('reg-form').classList.add('hidden');
    $('result').classList.remove('hidden');
    $('result').focus();
    $('again').onclick = () => {
      // 同單位的同事接著報名：保留機關類別與單位名稱
      const keep = { org: val('orgType'), unit: $('unit').value, individual: $('individual').checked, saved: savedUnit };
      $('reg-form').reset(); checkEmail();
      $('individual').checked = keep.individual;
      savedUnit = keep.saved;
      setIndividual(keep.individual);
      $('unit').value = keep.unit;
      const org = document.querySelector('[name="orgType"][value="' + CSS.escape(keep.org) + '"]');
      if (org) org.checked = true;
      $('result').classList.add('hidden');
      $('reg-form').classList.remove('hidden');
      $('register').scrollIntoView();
    };
  }

  load();
})();
