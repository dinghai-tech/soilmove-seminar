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
    if (!App.hasApi) { $('setup-note').classList.remove('hidden'); $('cores').innerHTML = ''; return; }
    try {
      data = await App.get({ action: 'config' });
      if (!data.ok) throw new Error(data.error);
    } catch (e) {
      $('cores').innerHTML = '<p class="msg err">' + esc(e.message || '場次資訊載入失敗') + '，請重新整理頁面。</p>';
      return;
    }
    lastLoad = Date.now();
    seatsSig = seatSignature(data.sessions);
    renderSite(data.site);
    renderCores(data.sessions);
    renderAgenda(data.sessions, data.agenda);
    renderSpeakers(data.speakers);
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
  const seatSignature = list => JSON.stringify(list.map(s => [s.code, s.state, s.notYet, s.capacity, s.remaining, s.waitRemaining, s.approval]));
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
      renderCores(d.sessions);
      renderSessionChoices(d.sessions);
    } catch (e) { /* 更新失敗不影響頁面，下次再試 */ }
    finally { refreshing = false; }
  }
  setInterval(() => { if (Date.now() - lastActive < IDLE_STOP_MS) refreshSeats(); }, REFRESH_MS);
  const onBack = () => { if (document.visibilityState === 'visible' && Date.now() - lastLoad > FOCUS_MIN_MS) { lastActive = Date.now(); refreshSeats(); } };
  document.addEventListener('visibilitychange', onBack);
  window.addEventListener('focus', onBack);

  function renderSite(s) {
    const m = (s.title || '').match(/^(\d+年度)(.+)$/);
    $('hero-year').textContent = m ? m[1] : '';
    $('hero-title').textContent = m ? m[2] : s.title;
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

  /* ---------- 上午／下午場 ---------- */
  const HALVES = [{ key: 'am', code: '上午', label: '上午場' }, { key: 'pm', code: '下午', label: '下午場' }];
  /** 取字串中第一個時間，回傳當日分鐘數；沒有時間回 null */
  const minutes = text => { const m = String(text || '').match(/(\d{1,2})[:：](\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const halfOf = text => { const t = minutes(text); return t === null ? '' : (t < 720 ? 'am' : 'pm'); };
  /** 場次屬於半天時回傳 am（13:00 前結束）或 pm（12:00 後開始）；全天或時間不完整回 '' */
  const sessionHalf = text => {
    const t = String(text || '').match(/\d{1,2}[:：]\d{2}/g) || [];
    if (t.length < 2) return '';
    return minutes(t[1]) <= 780 ? 'am' : (minutes(t[0]) >= 720 ? 'pm' : '');
  };
  const shiftTime = (text, diff) => String(text || '').replace(/(\d{1,2})[:：](\d{2})/g, (_, h, m) => {
    const t = (Number(h) * 60 + Number(m) + diff + 1440) % 1440;
    return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  });

  function renderCores(sessions) {
    $('cores').innerHTML = sessions.map(s => {
      const used = s.capacity ? (s.capacity - s.remaining) / s.capacity : 0;
      // V7：一律顯示預設正取名額，報名中加上剩餘席次、候補中加上候補剩餘
      let seats = '<span class="cap">正取 <b>' + s.capacity + '</b> 席</span>';
      if (s.state === 'open') seats += '<span class="left">剩餘 <b>' + s.remaining + '</b> 席</span>';
      else if (s.state === 'waitlist') seats += '<span class="left">候補剩 <b>' + s.waitRemaining + '</b> 位</span>';
      const half = sessionHalf(s.time);
      return '<article class="core" data-state="' + (s.notYet ? 'soon' : esc(s.state)) + '">' +
        '<div class="info"><div class="head"><h3 class="city">' + esc(s.name) + '</h3>' +
        '<span class="state">' + stateLabel(s) + '</span></div>' +
        '<div class="date">' + esc(s.dateText.replace(/^\d+年/, '')) + '</div>' +
        (s.time ? '<div class="when">' + (half ? '<span class="half ' + half + '">' + (half === 'am' ? '上午' : '下午') + '</span>' : '') +
          '<span>' + esc(s.time) + '</span></div>' : '') +
        '<div class="where">' + esc(s.venue) + '</div>' +
        '<div class="seats">' + seats + '</div>' + '</div>' +
        '<div class="tube" role="img" aria-label="已報名 ' + (s.capacity - s.remaining) + ' 人，名額 ' + s.capacity + ' 人">' +
        '<div class="fill" data-h="' + Math.min(100, Math.round(used * 100)) + '"></div></div></article>';
    }).join('');
    requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelectorAll('.tube .fill').forEach(f => { f.style.height = f.dataset.h + '%'; });
    }));
  }

  /** 議程只分上午／下午，不依場次切換。來源優先順序：
   *  1.「議程」工作表中場次代碼填「上午」「下午」的列
   *  2. 填一般場次代碼的列：依第一個時間判斷上午或下午，各取第一組
   *  3. 只有其中一個時段有資料時：沿用相同內容，時間依兩時段場次開始時間的差距平移 */
  function halfAgendas(sessions, agenda) {
    const out = {};
    HALVES.forEach(h => { if ((agenda[h.code] || []).length) out[h.key] = agenda[h.code]; });
    sessions.map(s => s.code).concat(Object.keys(agenda)).forEach(code => {
      if (HALVES.some(h => h.code === code)) return;
      const rows = agenda[code] || [];
      const first = rows.find(a => minutes(a.time) !== null);
      const key = first ? halfOf(first.time) : '';
      if (key && !out[key]) out[key] = rows;
    });
    const starts = key => sessions.filter(s => sessionHalf(s.time) === key).map(s => minutes(s.time));
    const am = starts('am'), pm = starts('pm');
    if (am.length && pm.length) {
      const diff = Math.min(...pm) - Math.min(...am);
      const copy = (rows, d) => rows.map(a => Object.assign({}, a, { time: shiftTime(a.time, d) }));
      if (out.am && !out.pm) out.pm = copy(out.am, diff);
      else if (out.pm && !out.am) out.am = copy(out.pm, -diff);
    }
    return out;
  }

  /** 全部場次都是半天 → 上午／下午並列；有全天場次或未填時間 → 各場次分頁 */
  function renderAgenda(sessions, agenda) {
    const halfDay = sessions.length > 0 && sessions.every(s => sessionHalf(s.time));
    $('agenda-halves').classList.toggle('hidden', !halfDay);
    $('agenda-tabs').classList.toggle('hidden', halfDay);
    $('agenda-list').classList.toggle('hidden', halfDay);
    const shown = halfDay ? renderHalves(sessions, agenda) : renderTabs(sessions, agenda);
    $('agenda').classList.toggle('hidden', !shown);
  }

  /** 回傳是否有內容可顯示 */
  function renderHalves(sessions, agenda) {
    const byHalf = halfAgendas(sessions, agenda);
    // 只顯示本次活動實際有場次的時段
    const shown = HALVES.filter(h => byHalf[h.key] && sessions.some(s => sessionHalf(s.time) === h.key));
    $('agenda-halves').innerHTML = shown.map(h => {
      // 該時段所有場次時間一致時，標題一併顯示時間
      const times = Array.from(new Set(sessions.filter(s => sessionHalf(s.time) === h.key).map(s => s.time)));
      return '<div class="half-agenda"><h3><span class="half ' + h.key + '">' + h.label + '</span>' +
        (times.length === 1 ? '<span class="range">' + esc(times[0]) + '</span>' : '') + '</h3>' +
        '<ol class="agenda">' + agendaItems(byHalf[h.key]) + '</ol></div>';
    }).join('');
    return shown.length > 0;
  }

  function renderTabs(sessions, agenda) {
    const withAgenda = sessions.filter(s => (agenda[s.code] || []).length);
    if (!withAgenda.length) return false;
    $('agenda-tabs').innerHTML = withAgenda.map((s, i) =>
      '<button type="button" role="tab" aria-selected="' + (i === 0) + '" data-code="' + esc(s.code) + '">' +
      esc(s.name) + '　' + esc(s.dateText) + '</button>').join('');
    const show = code => {
      document.querySelectorAll('#agenda-tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.code === code)));
      $('agenda-list').innerHTML = agendaItems(agenda[code] || []);
    };
    $('agenda-tabs').onclick = e => { const b = e.target.closest('button'); if (b) show(b.dataset.code); };
    show(withAgenda[0].code);
    return true;
  }

  const agendaItems = rows => rows.map(a =>
    '<li class="' + (a.time ? '' : 'notime') + '">' + (a.time ? '<span class="t">' + esc(a.time) + '</span>' : '') +
    '<div>' + esc(a.topic) + (a.speaker ? '<div class="s">' + esc(a.speaker) + '</div>' : '') + '</div></li>').join('');

  function renderSpeakers(list) {
    if (!list.length) return;
    $('speakers-sec').classList.remove('hidden');
    $('nav-speakers').classList.remove('hidden');
    $('speakers').innerHTML = list.map(p => '<div><h3>' + esc(p.name) + '</h3><p class="muted">' + esc(p.title) + '</p><p>' + esc(p.bio) + '</p></div>').join('');
  }

  /** 報名表的場次選項（名額更新時單獨重畫，保留已選的場次） */
  function renderSessionChoices(sessions) {
    const prev = val('session');
    $('session-choices').innerHTML = sessions.map(s => {
      const disabled = s.state === 'full' || s.state === 'closed';
      const extra = '正取 ' + s.capacity + ' 席，' + (s.state === 'open' ? '剩餘 ' + s.remaining + ' 席' : stateLabel(s));
      return '<label class="choice"><input type="radio" name="session" value="' + esc(s.code) + '"' + (disabled ? ' disabled' : '') + '>' +
        '<span><strong>' + esc(s.name) + '</strong>　' + esc(s.dateText) + (s.time ? ' ' + esc(s.time) : '') +
        '<span class="sub">' + esc(s.venue) + (s.address ? '（' + esc(s.address) + '）' : '') + '</span>' +
        '<span class="sub">' + esc(extra) + (s.deadlineText && (!disabled || s.notYet) ? '，報名截止 ' + esc(s.deadlineText) : '') + '</span>' +
        (s.approval ? '<span class="sub">本場次限指定的機關人員參加，報名後需由主辦單位確認參加資格，確認後會寄信通知</span>' : '') + '</span></label>';
    }).join('');
    if (prev) {
      const el = document.querySelector('[name="session"][value="' + CSS.escape(prev) + '"]');
      if (el && !el.disabled) el.checked = true;
    }
    const allShut = sessions.every(s => s.state === 'full' || s.state === 'closed');
    if (allShut) {
      App.msg($('form-msg'), sessions.some(s => s.notYet) ? '目前沒有開放報名的場次，請留意後續公告。' : '目前所有場次皆已截止或額滿。', 'warn');
      $('submit-btn').disabled = true;
    } else if ($('submit-btn').disabled && $('submit-btn').textContent === '送出報名') {
      $('submit-btn').disabled = false;
      $('form-msg').classList.add('hidden');
    }
  }

  function renderForm(d) {
    // 重新整理名額時保留使用者已選的項目
    const prev = { orgType: val('orgType'), meal: val('meal') };
    renderSessionChoices(d.sessions);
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
      session: val('session'), orgType: val('orgType'), meal: val('meal'),
      unit: $('individual').checked ? unitRule.personal : $('unit').value, individual: $('individual').checked,
      name: $('name').value, title: $('title').value,
      email: $('email').value.trim(), phone: $('phone').value.trim(), note: $('note').value,
      website: $('website').value, consent: $('consent').checked
    };
    const missing = [];
    if (!p.session) missing.push('報名場次');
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
    const ok = r.status === '正取', pending = r.status === '待確認';
    const info = '<dl><dt>場次</dt><dd>' + esc(r.sessionName) + '</dd><dt>日期</dt><dd>' + esc(r.dateText) + '</dd><dt>地點</dt><dd>' + esc(r.venue) + '</dd></dl>';
    $('result').innerHTML = ok
      ? '<div class="msg ok">報名成功！確認信已寄至 ' + esc(email) + '（如未收到，請檢查垃圾郵件匣）。</div>' +
        '<div class="ticket' + (r.qr ? '' : ' waiting') + '">' +
        (r.qr ? '<div class="qr">' + App.qrSvg(r.qr) + '</div>' : '') +
        '<div><span class="muted">報名序號</span>' +
        '<div class="serial">' + esc(r.serial) + '</div>' + info + '</div></div>' +
        '<p class="hint">活動當天請於報到處出示這個 QR Code（確認信中也有）完成報到。忘記帶時，可到「查詢報名資料」頁面重新顯示，或提供報名序號。</p>'
      : pending
      ? '<div class="msg warn">已收到您的報名申請，並保留名額，但尚未完成報名。主辦單位確認參加資格後，會寄信到 ' + esc(email) + ' 通知結果。</div>' +
        '<div class="ticket waiting"><div><span class="muted">申請序號（待確認）</span><div class="serial">' + esc(r.serial) + '</div>' + info + '</div></div>' +
        '<p class="hint">收到報名成功通知前，請先不要前往會場。目前狀態可到「<a href="lookup.html">查詢報名資料</a>」頁面查看。</p>'
      : '<div class="msg warn">正取名額已滿，您已登記為候補。' + (r.approval ? '有名額釋出時會依序遞補，並由主辦單位確認參加資格後寄信通知您。' : '有名額釋出時，系統會依序自動遞補並寄信通知您。') + '</div>' +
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
