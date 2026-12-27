/* 斷網報到（V8）：名單加密後存在這台裝置，掃描時直接在裝置上比對，報到先存進待上傳清單，有網路時自動補傳。
 * - 名單以報到通行碼衍生的金鑰加密（PBKDF2 + AES-GCM），沒有通行碼就讀不出來；斷網時能解開也代表通行碼正確。
 * - 待上傳清單只有報名序號與時間，不含姓名，不加密，避免更換通行碼後無法補傳。
 * - 需要 https 與 localStorage；不支援時 supported = false，報到頁照舊逐筆連線。 */
window.Offline = (function () {
  const NS = 'ckoff:' + location.pathname.replace(/[^/]*$/, '') + ':';
  const enc = new TextEncoder(), dec = new TextDecoder();
  const supported = (function () {
    try { localStorage.setItem(NS + 't', '1'); localStorage.removeItem(NS + 't'); return !!(window.crypto && crypto.subtle && window.TextEncoder); } catch (e) { return false; }
  })();
  const read = k => { try { return JSON.parse(localStorage.getItem(NS + k)); } catch (e) { return null; } };
  const write = (k, v) => { try { localStorage.setItem(NS + k, JSON.stringify(v)); return true; } catch (e) { return false; } };
  const b64 = u => btoa(String.fromCharCode.apply(null, u));
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  let key = null;
  /** 由通行碼產生金鑰（每台裝置各自的隨機鹽值） */
  async function open(pass) {
    if (!supported) return;
    let salt = read('salt');
    if (!salt) { salt = b64(crypto.getRandomValues(new Uint8Array(16))); write('salt', salt); }
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(salt), iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  function close() { key = null; }
  async function put(name, obj) {
    if (!key) return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
    let s = ''; for (let i = 0; i < data.length; i += 8192) s += String.fromCharCode.apply(null, data.subarray(i, i + 8192));
    return write(name, { iv: b64(iv), d: btoa(s) });
  }
  /** 解不開（通行碼不同）或沒有資料時回傳 null */
  async function get(name) {
    const x = read(name);
    if (!x || !key) return null;
    try { return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(x.iv) }, key, unb64(x.d)))); } catch (e) { return null; }
  }
  async function sha256(s) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /* 待上傳清單：每次都重新讀取，避免同一台裝置開兩個分頁時互相覆蓋 */
  const queue = () => read('queue') || [];
  function enqueue(item) { return write('queue', queue().filter(q => !(q.serial === item.serial && q.session === item.session)).concat([item])); }
  function dequeue(session, serials) { write('queue', queue().filter(q => !(q.session === session && serials.indexOf(q.serial) >= 0))); }

  /** 刪除這台裝置上的全部名單（待上傳清單不在此刪除） */
  function clearRosters() {
    Object.keys(localStorage).filter(k => k.indexOf(NS + 'roster:') === 0 || k === NS + 'meta').forEach(k => localStorage.removeItem(k));
    Object.keys(localStorage).filter(k => k.indexOf(NS + 'day:') === 0).forEach(k => localStorage.removeItem(k));
  }
  /** 活動日已過的名單自動刪除 */
  function clearExpired(today) {
    Object.keys(localStorage).filter(k => k.indexOf(NS + 'day:') === 0).forEach(k => {
      const day = read(k.slice(NS.length));
      if (day && day < today) { localStorage.removeItem(k); localStorage.removeItem(NS + 'roster:' + k.slice((NS + 'day:').length)); }
    });
  }
  async function saveRoster(r) { write('day:' + r.session, r.date || ''); return put('roster:' + r.session, r); }

  return { supported, open, close, sha256, queue, enqueue, dequeue, clearRosters, clearExpired, saveRoster,
    loadRoster: code => get('roster:' + code), saveMeta: m => put('meta', m), loadMeta: () => get('meta') };
})();
