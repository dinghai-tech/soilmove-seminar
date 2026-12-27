/* 回饋問卷頁：題目由後端提供（與 Google 表單相同）。
   現場提供 QR Code（feedback.html?s=場次代碼&v=qr），掃描後直接填寫；不需要報名身分或權杖，連到本頁的人都可填寫。
   只在各場次活動當天開放。沒有帶場次代碼時，由填寫者從「今天開放的場次」中選擇。 */
(function () {
  const $ = id => document.getElementById(id);
  const { esc } = App;
  const params = new URLSearchParams(location.search);
  let code = (params.get('s') || '').toUpperCase();
  const via = params.get('v') === 'qr' ? 'qr' : 'web';
  let form = null, session = null;

  // 同一台裝置的重複填寫提醒（無身分驗證，僅作提示；無法使用 localStorage 時略過）
  const doneKey = c => 'fb-done:' + c;
  const wasDone = c => { try { return !!localStorage.getItem(doneKey(c)); } catch (e) { return false; } };
  const markDone = c => { try { localStorage.setItem(doneKey(c), '1'); } catch (e) { /* ignore */ } };

  async function load() {
    if (!App.hasApi) { $('setup-note').classList.remove('hidden'); return; }
    try {
      form = await App.get({ action: 'feedbackForm' });
      if (!form.ok) throw new Error(form.error);
    } catch (e) {
      return App.msg($('load-msg'), (e.message || '問卷載入失敗') + '，請重新整理頁面。');
    }
    $('fb-title').textContent = form.title;
    document.title = form.title;
    $('fb-intro').textContent = form.intro;

    const open = form.sessions.filter(s => s.open);
    if (code) {
      session = form.sessions.find(s => s.code === code);
      if (!session) {
        App.msg($('load-msg'), '找不到這個場次，請重新掃描現場的 QR Code，或從下方選擇場次。', 'warn');
        code = '';
      } else if (!session.open) {
        return App.msg($('load-msg'), session.name + '的回饋問卷只在活動當天（' + session.dateText + '）開放填寫，目前無法填寫。', 'warn');
      }
    }
    if (!code) {
      if (!open.length) return App.msg($('load-msg'), '目前沒有開放填寫回饋問卷的場次。回饋問卷只在各場次活動當天開放填寫。', 'warn');
      $('fb-session').innerHTML = (open.length > 1 ? '<option value="">請選擇場次</option>' : '') +
        open.map(s => '<option value="' + esc(s.code) + '">' + esc(s.name) + '　' + esc(s.dateText) + '</option>').join('');
      $('fb-pick').classList.remove('hidden');
      return;
    }
    if (wasDone(code)) return done('這台裝置已填寫過' + session.name + '的回饋問卷，感謝您的協助！');
    showForm();
  }

  function showForm() {
    $('fb-pick').classList.add('hidden');
    $('load-msg').classList.add('hidden');
    $('fb-fixed').innerHTML = '場次：<b>' + esc(session.name) + '</b>　' + esc(session.dateText);
    $('fb-fixed').classList.remove('hidden');

    $('fb-questions').innerHTML = form.questions.map((q, i) => {
      const n = i + 1;
      if (q.type === 'text') {
        return '<div class="field fb-q"><label class="lbl req" for="' + esc(q.id) + '"><span class="fb-n">' + n + '</span>' + esc(q.text) + '</label>' +
          '<textarea id="' + esc(q.id) + '" name="' + esc(q.id) + '" maxlength="1000" required></textarea></div>';
      }
      return '<fieldset class="fb-q" id="set-' + esc(q.id) + '"><legend class="req"><span class="fb-n">' + n + '</span>' + esc(q.text) + '</legend>' +
        '<div class="scale">' + form.scale.map(v =>
          '<label class="choice"><input type="radio" name="' + esc(q.id) + '" value="' + esc(v) + '"><span>' + esc(v) + '</span></label>').join('') +
        '</div></fieldset>';
    }).join('');
    $('fb-form').classList.remove('hidden');
  }

  $('fb-pick-btn').addEventListener('click', () => {
    const c = $('fb-session').value;
    if (!c) return App.msg($('load-msg'), '請選擇您參加的場次。', 'warn');
    code = c;
    session = form.sessions.find(s => s.code === c);
    if (wasDone(code)) return done('這台裝置已填寫過' + session.name + '的回饋問卷，感謝您的協助！');
    showForm();
  });

  const val = name => { const el = document.querySelector('[name="' + name + '"]:checked'); return el ? el.value : ''; };

  $('fb-form').addEventListener('submit', async e => {
    e.preventDefault();
    const box = $('fb-msg');
    box.classList.add('hidden');
    document.querySelectorAll('.fb-q.missing').forEach(el => el.classList.remove('missing'));
    const answers = {}, missing = [];
    form.questions.forEach((q, i) => {
      answers[q.id] = q.type === 'text' ? $(q.id).value.trim() : val(q.id);
      if (!answers[q.id]) missing.push(i + 1);
    });
    if (missing.length) {
      missing.forEach(n => { const q = form.questions[n - 1]; ($('set-' + q.id) || $(q.id).closest('.fb-q')).classList.add('missing'); });
      App.msg(box, '請回答第 ' + missing.join('、') + ' 題。');
      const first = form.questions[missing[0] - 1];
      ($('set-' + first.id) || $(first.id)).scrollIntoView({ block: 'center' });
      return;
    }
    const btn = $('fb-btn');
    btn.disabled = true; btn.textContent = '送出中…';
    try {
      const r = await App.post({ action: 'feedback', session: code, via, answers, website: $('website').value });
      if (!r.ok) return App.msg(box, r.error);
      markDone(code);
      done('已收到您對' + r.sessionName + '的回饋，感謝您撥冗填寫！您的意見將作為往後辦理講習會的參考。');
    } catch (err) {
      App.msg(box, err.message);
    } finally {
      btn.disabled = false; btn.textContent = '送出問卷';
    }
  });

  function done(text) {
    $('fb-form').classList.add('hidden');
    $('fb-pick').classList.add('hidden');
    $('load-msg').classList.add('hidden');
    $('fb-done').innerHTML = '<div class="msg ok">' + esc(text) + '</div><p><a href="index.html">回活動首頁</a></p>';
    $('fb-done').classList.remove('hidden');
    $('fb-done').focus();
  }

  load();
})();
