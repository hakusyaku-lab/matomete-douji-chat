'use strict';
const $ = id => document.getElementById(id);
const STORE = 'matomete-douji-chat';
const MAX_COLS = 6, TIMEOUT = 300000, MAX_OUT = 16000;

const bearer = k => ({ Authorization: 'Bearer ' + k });
const claudeHead = k => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' });
const chatApi = (url, extra) => ({
  request: (key, model, system, hist) => [url, bearer(key), {
    model, ...extra,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...hist.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }))],
  }],
  parse: d => {
    const c = d.choices && d.choices[0];
    return { text: (c && c.message && c.message.content) || '', out: d.usage && d.usage.completion_tokens, cut: !!c && c.finish_reason === 'length' };
  },
});

// 各社の違いはここだけ。会社を足すときは index.html の connect-src にも接続先を足す
const P = {
  gemini: {
    name: 'Gemini', model: 'gemini-flash-lite-latest', keyUrl: 'https://aistudio.google.com/apikey',
    request: (key, model, system, hist) => [
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': key },
      { contents: hist.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.text }] })),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}) }],
    parse: d => {
      const c = (d.candidates || [])[0], u = d.usageMetadata || {};
      return { text: ((c && c.content && c.content.parts) || []).filter(p => !p.thought).map(p => p.text || '').join(''),
        out: u.candidatesTokenCount == null ? null : u.candidatesTokenCount + (u.thoughtsTokenCount || 0),
        cut: !!c && c.finishReason === 'MAX_TOKENS' };
    },
    list: ['https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', k => ({ 'x-goog-api-key': k }),
      d => d.models.filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace('models/', ''))],
  },
  claude: {
    name: 'Claude', model: 'claude-haiku-5-5', keyUrl: 'https://platform.claude.com/settings/keys',
    request: (key, model, system, hist, effort) => ['https://api.anthropic.com/v1/messages', claudeHead(key), {
      model, max_tokens: MAX_OUT, messages: hist.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text })),
      ...(system ? { system } : {}), ...(effort ? { output_config: { effort } } : {}) }],
    parse: d => ({ text: (d.content || []).filter(b => b.type === 'text').map(b => b.text).join(''),
      out: d.usage && d.usage.output_tokens, cut: d.stop_reason === 'max_tokens' }),
    list: ['https://api.anthropic.com/v1/models?limit=1000', claudeHead, d => d.data.map(m => m.id)],
  },
  openai: {
    name: 'OpenAI', model: '', keyUrl: 'https://platform.openai.com/api-keys',
    ...chatApi('https://api.openai.com/v1/chat/completions', {}),
    list: ['https://api.openai.com/v1/models', bearer,
      d => d.data.map(m => m.id).filter(i => /^(gpt|o\d|chatgpt)/.test(i) && !/audio|image|realtime|transcribe|tts|search/.test(i)).sort().reverse()],
  },
  deepseek: {
    name: 'DeepSeek', model: '', keyUrl: 'https://platform.deepseek.com/api_keys',
    ...chatApi('https://api.deepseek.com/chat/completions', {}),
    list: ['https://api.deepseek.com/models', bearer, d => d.data.map(m => m.id)],
  },
  openrouter: {
    name: 'OpenRouter', model: 'z-ai/glm-5.3:free', keyUrl: 'https://openrouter.ai/settings/keys',
    ...chatApi('https://openrouter.ai/api/v1/chat/completions', { max_tokens: MAX_OUT }),
    list: ['https://openrouter.ai/api/v1/models', null,
      d => d.data.filter(m => !/:batch$/.test(m.id) && ((m.architecture || {}).output_modalities || ['text']).includes('text'))
        .map(m => m.id).sort((a, b) => b.endsWith(':free') - a.endsWith(':free') || a.localeCompare(b))],
  },
};

const TPL = {
  'メルカリのタイトル': 'メルカリに出す商品のタイトル案を5つ、各40文字以内で出してください。メーカー名と型番を先頭近くに入れ、検索されやすい語を選んでください。下に書いていない状態や付属品は作らないでください。\n\n商品：\n状態：\n付属品：',
  'メルカリの説明文': 'メルカリに出す商品の説明文を書いてください。下に書いていないことは作らず、確認していない点は「未確認」と書いてください。\n\n商品：\n状態：\n確認したこと：\n付属品：',
  '要約': '次の文章を、結論から3行で要約してください。書いていないことは足さないでください。\n\n',
  '文章を直す': '次の文章を、意味を変えずに自然で読みやすい日本語に直してください。直した文だけを出してください。\n\n',
};

let cols = [];      // {id, p, model, hist:[{role,text,round,...}], el, busy}
let round = 0, nextId = 1;
let keys = {};
const models = {};  // 会社ごとのモデル一覧
let aborter = null;

const read = (s, k) => { try { return JSON.parse(s.getItem(STORE + k) || 'null'); } catch (e) { return null; } };
const write = (s, k, v) => { try { s.setItem(STORE + k, JSON.stringify(v)); return true; } catch (e) { return false; } };
const drop = (s, k) => { try { s.removeItem(STORE + k); } catch (e) { /* 保存が使えないブラウザ */ } };
const store = n => { try { return window[n]; } catch (e) { return { getItem() {}, setItem() { throw 0; }, removeItem() {} }; } };
const LS = store('localStorage'), SS = store('sessionStorage');

function save() {
  const ok = write(SS, ':chat', { round, cols: cols.map(({ p, model, hist }) => ({ p, model, hist })) })
    & write(LS, ':set', { cols: cols.map(({ p, model }) => ({ p, model })), system: $('system').value, effort: $('effort').value, cont: $('cont').checked });
  if (!ok) $('hint').textContent = '会話を保存できません。「会話をリセット」で空けてください';
}

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

async function loadModels(p) {
  const [url, head, pick] = P[p].list;
  if (models[p] || (head && !keys[p])) return;
  try {
    const r = await fetch(url, { headers: head ? head(keys[p]) : {}, redirect: 'error' });
    if (!r.ok) return;
    models[p] = pick(await r.json());
    fillLists();
  } catch (e) { /* 一覧が取れなくても、モデル名は手で入力できる */ }
}
function fillLists() {
  for (const c of cols) c.list.replaceChildren(...(models[c.p] || []).map(m => { const o = el('option'); o.value = m; return o; }));
}

function addCol(p, model, hist) {
  const c = { id: nextId++, p, model: model == null ? P[p].model : model, hist: hist || [], busy: false };
  c.el = el('section', 'col ' + p);
  const head = el('div', 'head'), sel = el('select'), inp = el('input'), x = el('button', '', '×');
  for (const k in P) { const o = el('option', '', P[k].name); o.value = k; sel.appendChild(o); }
  c.list = el('datalist'); c.list.id = 'list' + c.id;
  sel.value = p; sel.setAttribute('aria-label', '会社');
  inp.value = c.model; inp.placeholder = 'モデルを選ぶ・入力する'; inp.setAttribute('list', c.list.id); inp.setAttribute('aria-label', 'モデル');
  inp.autocapitalize = 'off'; inp.spellcheck = false;
  x.title = 'この列を外す'; x.setAttribute('aria-label', 'この列を外す');
  sel.onchange = () => { c.p = sel.value; c.el.className = 'col ' + c.p; c.model = inp.value = P[c.p].model; loadModels(c.p); fillLists(); save(); };
  inp.onchange = () => { c.model = inp.value.trim(); save(); };
  // 候補は入力済みの文字で絞られるので、選ぶときは一度空にして全部見せる
  inp.onfocus = () => { inp.placeholder = c.model || 'モデルを選ぶ・入力する'; inp.value = ''; };
  inp.onblur = () => { if (!inp.value.trim()) inp.value = c.model; };
  x.onclick = () => {
    if (c.hist.length && !confirm('この列と、ここまでの会話を消しますか？')) return;
    cols = cols.filter(o => o !== c); c.el.remove(); refresh(); save();
  };
  c.sel = sel; c.x = x;
  head.append(sel, inp, x, c.list);
  c.log = el('div', 'log');
  c.el.append(head, c.log);
  $('cols').appendChild(c.el);
  cols.push(c);
  c.hist.forEach(m => bubble(c, m));
  loadModels(p); fillLists(); refresh();
}

function refresh() {
  const busy = cols.some(c => c.busy);
  $('addBtn').disabled = cols.length >= MAX_COLS;
  $('send').textContent = cols.length > 1 ? cols.length + 'つにまとめて送る' : '送る';
  $('send').disabled = $('cross').disabled = $('reset').disabled = busy || !cols.length;
  $('stop').hidden = !busy;
  for (const c of cols) c.sel.disabled = c.x.disabled = c.busy;
}

const perSec = m => m.out && m.sec ? (m.out / m.sec).toFixed(1) : '';

function bubble(c, m) {
  const d = el('div', 'msg ' + m.role, m.text);
  if (m.role === 'ai') {
    const meta = el('div', 'meta', `${m.model} ・ ${m.sec}秒 ・ 出力${m.out ?? '?'}トークン${perSec(m) ? '（' + perSec(m) + '/秒）' : ''}${m.cut ? ' ・ 上限で途中まで' : ''}`);
    const cp = el('button', '', 'コピー'), best = el('button', '', '☆ 一番良い');
    cp.onclick = async () => {
      try { await navigator.clipboard.writeText(m.text); cp.textContent = '済'; } catch (e) { cp.textContent = 'コピーできません'; }
      setTimeout(() => { cp.textContent = 'コピー'; }, 1000);
    };
    const show = () => { d.classList.toggle('best', !!m.best); best.textContent = (m.best ? '★' : '☆') + ' 一番良い'; best.setAttribute('aria-pressed', !!m.best); };
    m.show = show;
    best.onclick = () => {   // 同じ回で選べるのは1つだけ
      const on = !m.best;
      for (const o of cols) for (const n of o.hist) if (n.role === 'ai' && n.round === m.round && n.best) { n.best = false; n.show && n.show(); }
      m.best = on; show(); save();
    };
    show();
    meta.append(cp, best); d.appendChild(meta);
  }
  c.log.appendChild(d); c.log.scrollTop = c.log.scrollHeight;
  return d;
}

const BUSY = '混雑しています。少し待つか、別のモデルに替えてください';
function explain(status, msg) {
  const why = { 401: 'APIキーが正しくありません', 402: '残高が足りません', 403: 'このキーでは使えません', 404: 'このモデルは見つかりません', 429: '混雑しているか、利用上限に達しました', 503: BUSY, 529: BUSY }[status]
    || (/api key not valid/i.test(msg) ? 'APIキーが正しくありません' : status >= 500 ? 'AI側で問題が起きています' : 'エラー');
  return `${why}（HTTP ${status}）\n${msg}`.slice(0, 600);
}

async function ask(c, text, signal) {
  const mine = { role: 'user', text, round }, key = keys[c.p], model = c.model, p = P[c.p];
  // 失敗した質問は hist に残さないので、履歴は必ず質問と答えの組になる
  const past = $('cont').checked ? c.hist.slice(-10) : [];
  bubble(c, mine);
  const fail = t => { const d = el('div', 'msg err', t); c.log.appendChild(d); c.log.scrollTop = c.log.scrollHeight; };
  if (!key) return fail(`${p.name} のAPIキーが未登録です。上の「APIキー」から入れてください`);
  if (!model) return fail('モデルを選んでください');
  c.busy = true; refresh();
  const wait = el('div', 'msg wait', '考え中…'); c.log.appendChild(wait); c.log.scrollTop = c.log.scrollHeight;
  const t0 = performance.now();
  const timer = setInterval(() => { wait.textContent = '考え中… ' + Math.round((performance.now() - t0) / 1000) + '秒'; }, 1000);
  try {
    const [url, head, body] = p.request(key, model, $('system').value.trim(), [...past, mine], $('effort').value);
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...head }, body: JSON.stringify(body), signal, redirect: 'error' });
    const raw = await r.text();
    const sec = Math.round((performance.now() - t0) / 100) / 10;
    let d; try { d = JSON.parse(raw); } catch (e) { d = { error: { message: raw.slice(0, 300) } }; }
    if (!r.ok || d.error) fail(explain((!r.ok && r.status) || (d.error && d.error.code) || r.status, (d.error && d.error.message) || ''));
    else {
      const a = p.parse(d);
      if (!a.text) fail('返事が空でした' + (a.cut ? '（考えるだけで上限に達しました）' : '（AIが回答を断った可能性があります）'));
      else {
        const m = { role: 'ai', text: a.text, round: mine.round, who: p.name, model, sec, out: a.out, cut: a.cut };
        c.hist.push(mine, m); bubble(c, m);
      }
    }
  } catch (e) {
    fail(signal.aborted ? (signal.reason === 'timeout' ? '5分待っても返事がないため中止しました' : '中止しました') : 'つながりませんでした。ネット接続か、広告ブロックなどの拡張機能を確認してください');
  }
  clearInterval(timer); wait.remove();
  c.busy = false; refresh(); save();
}

async function run(jobs) {   // jobs: [[列, 文], ...] を同時に送る
  round++;
  const ctl = aborter = new AbortController();
  const t = setTimeout(() => ctl.abort('timeout'), TIMEOUT);
  $('hint').textContent = '';
  await Promise.all(jobs.map(([c, text]) => ask(c, text, ctl.signal)));
  clearTimeout(t);
}

$('send').onclick = () => {
  const text = $('input').value.trim();
  if (!text || $('send').disabled) return;
  if (!cols.some(c => keys[c.p])) { openKeys(); return; }
  $('input').value = '';
  run(cols.map(c => [c, text]));
};
$('input').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); $('send').click(); } };
$('stop').onclick = () => aborter && aborter.abort('user');
$('cross').onclick = () => {
  const ready = cols.map(c => [c, c.hist[c.hist.length - 1]]).filter(x => x[1]);
  const newest = Math.max(...ready.map(x => x[1].round));
  const same = ready.filter(x => x[1].round === newest);
  if (same.length < 2) { $('hint').textContent = '同じ質問への返事が2つ以上そろってから使えます'; return; }
  const extra = $('input').value.trim(); $('input').value = '';
  run(same.map(([c, me]) => {
    const own = $('cont').checked ? '' : `あなたの答えです。\n\n---\n${me.text}\n---\n\n`;
    const others = same.filter(x => x[0] !== c).map(([, m], i) => `同じ質問に対する別のAI（${i + 1}）の答えです。\n\n---\n${m.text}\n---\n\n`).join('');
    return [c, own + others + 'これを読んで、同意する点・違う点・自分の答えで直すべき点を短く述べてください。' + (extra ? '\n\n補足：' + extra : '')];
  }));
};
$('addBtn').onclick = () => {
  const p = Object.keys(P).find(k => !cols.some(c => c.p === k)) || 'openrouter';
  addCol(p); save(); $('cols').scrollLeft = $('cols').scrollWidth;
};
$('sysBtn').onclick = () => { $('system').hidden = !$('system').hidden; if (!$('system').hidden) $('system').focus(); };
$('reset').onclick = () => {
  if (!confirm('すべての会話を消して最初からにしますか？')) return;
  for (const c of cols) { c.hist = []; c.log.replaceChildren(); }
  round = 0; save();
};
for (const id of ['system', 'effort', 'cont']) $(id).onchange = save;

for (const [name, text] of Object.entries(TPL)) {
  const b = el('button', '', name);
  b.onclick = () => {
    const i = $('input'); i.value = text + i.value.trim(); i.focus();
    const at = text.indexOf('商品：'), pos = at < 0 ? i.value.length : at + 3;
    i.setSelectionRange(pos, pos);
  };
  $('tpl').appendChild(b);
}

// ---- APIキー ----
for (const k in P) {
  const row = el('div', 'keyrow'), lab = el('label', '', P[k].name), inp = el('input'), a = el('a', '', '取得する');
  inp.type = 'password'; inp.id = 'key-' + k; inp.autocomplete = 'off'; lab.htmlFor = inp.id;
  a.href = P[k].keyUrl; a.target = '_blank'; a.rel = 'noopener noreferrer';
  row.append(lab, inp, a); $('keyRows').appendChild(row);
}
function openKeys() {
  for (const k in P) $('key-' + k).value = keys[k] || '';
  $('remember').checked = !!read(LS, ':keys');
  $('keysDlg').showModal();
}
$('keysBtn').onclick = openKeys;
$('keysSave').onclick = () => {
  const old = keys; keys = {};
  for (const k in P) { const v = $('key-' + k).value.trim(); if (v) keys[k] = v; if (v !== old[k] && P[k].list[1]) delete models[k]; }
  const on = $('remember').checked;
  drop(LS, ':keys'); drop(SS, ':keys');
  write(on ? LS : SS, ':keys', keys);
  for (const k in P) $('key-' + k).value = '';
  $('keysDlg').close();
  new Set(cols.map(c => c.p)).forEach(loadModels);
};
$('keysClear').onclick = () => { keys = {}; drop(LS, ':keys'); drop(SS, ':keys'); for (const k in P) $('key-' + k).value = ''; $('remember').checked = false; };
$('keysCancel').onclick = () => $('keysDlg').close();

// ---- 結果の一覧 ----
function results() {
  const out = [];
  for (const c of cols) for (let i = 0; i < c.hist.length; i++) { const m = c.hist[i]; if (m.role === 'ai') out.push({ ...m, q: c.hist[i - 1].text }); }
  return out.sort((a, b) => a.round - b.round);
}
$('resultBtn').onclick = () => {
  const rs = results();
  $('rows').replaceChildren(...rs.map(m => {
    const tr = el('tr');
    for (const v of [m.round, `${m.who} ${m.model}`, m.sec, m.out ?? '?', perSec(m), [...m.text].length, m.best ? '★' : '']) tr.appendChild(el('td', '', v));
    return tr;
  }));
  $('csv').disabled = !rs.length;
  $('resultDlg').showModal();
};
$('resultClose').onclick = () => $('resultDlg').close();
$('csv').onclick = () => {
  // 先頭が = + - @ の文は、表計算ソフトで数式として動かないように ' を付ける
  const q = v => { let s = String(v ?? ''); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const lines = [['回', '会社', 'モデル', '秒', '出力トークン', 'トークン/秒', '文字数', '一番良い', '質問', '答え'],
    ...results().map(m => [m.round, m.who, m.model, m.sec, m.out, perSec(m), [...m.text].length, m.best ? '★' : '', m.q, m.text])];
  const a = el('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + lines.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
  a.download = 'ai-hikaku.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ---- 起動 ----
keys = read(LS, ':keys') || read(SS, ':keys') || {};
const set = read(LS, ':set') || {}, chat = read(SS, ':chat');
$('system').value = set.system || ''; $('system').hidden = !set.system;
$('effort').value = set.effort || ''; if (set.cont === false) $('cont').checked = false;
round = (chat && chat.round) || 0;
const first = ((chat && chat.cols) || set.cols || [{ p: 'gemini' }, { p: 'claude' }]).filter(c => P[c.p]);
first.forEach(c => addCol(c.p, c.model, c.hist));
refresh();
