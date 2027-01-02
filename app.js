'use strict';
const $ = id => document.getElementById(id);
const STORE = 'matomete-douji-chat';
const MAX_COLS = 6, TIMEOUT = 300000, MAX_OUT = 16000;

const bearer = k => ({ Authorization: 'Bearer ' + k });
const claudeHead = k => ({ 'x-api-key': k, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' });
const chatApi = (url, extra) => ({
  request: (key, model, system, hist) => [url, bearer(key), {
    model, ...extra,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...hist.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.images
      ? [...m.images.map(i => ({ type: 'image_url', image_url: { url: dataUrl(i) } })), { type: 'text', text: m.text }] : m.text }))],
  }],
  parse: d => {
    const c = d.choices && d.choices[0];
    return { text: (c && c.message && c.message.content) || '', out: d.usage && d.usage.completion_tokens, cut: !!c && c.finish_reason === 'length' };
  },
});

const dataUrl = i => `data:${i.type};base64,${i.data}`;
const sight = new Set();   // OpenRouterで画像を読めるモデル（一覧を取ったときに入る）

// 各社の違いはここだけ。sees は、そのモデルに画像を送ってよいか。会社を足すときは index.html の connect-src にも接続先を足す
const P = {
  gemini: {
    name: 'Gemini', model: 'gemini-flash-lite-latest', keyUrl: 'https://aistudio.google.com/apikey', sees: () => true,
    request: (key, model, system, hist) => [
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': key },
      { contents: hist.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [...(m.images || []).map(i => ({ inline_data: { mime_type: i.type, data: i.data } })), { text: m.text }] })),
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
    name: 'Claude', model: 'claude-haiku-5-5', keyUrl: 'https://platform.claude.com/settings/keys', sees: () => true,
    request: (key, model, system, hist, effort) => ['https://api.anthropic.com/v1/messages', claudeHead(key), {
      model, max_tokens: MAX_OUT, messages: hist.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.images
        ? [...m.images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } })), { type: 'text', text: m.text }] : m.text })),
      ...(system ? { system } : {}), ...(effort ? { output_config: { effort } } : {}) }],
    parse: d => ({ text: (d.content || []).filter(b => b.type === 'text').map(b => b.text).join(''),
      out: d.usage && d.usage.output_tokens, cut: d.stop_reason === 'max_tokens' }),
    list: ['https://api.anthropic.com/v1/models?limit=1000', claudeHead, d => d.data.map(m => m.id)],
  },
  openai: {
    name: 'OpenAI', model: '', keyUrl: 'https://platform.openai.com/api-keys', sees: () => true,
    ...chatApi('https://api.openai.com/v1/chat/completions', {}),
    list: ['https://api.openai.com/v1/models', bearer,
      d => d.data.map(m => m.id).filter(i => /^(gpt|o\d|chatgpt)/.test(i) && !/audio|image|realtime|transcribe|tts|search/.test(i)).sort().reverse()],
  },
  deepseek: {
    name: 'DeepSeek', model: '', keyUrl: 'https://platform.deepseek.com/api_keys',
    sees: m => /flash/i.test(m),   // 画像に対応しているのは Flash 系（2027年1月時点の公式の説明）
    ...chatApi('https://api.deepseek.com/chat/completions', {}),
    list: ['https://api.deepseek.com/models', bearer, d => d.data.map(m => m.id)],
  },
  openrouter: {
    name: 'OpenRouter', model: 'z-ai/glm-5.3:free', keyUrl: 'https://openrouter.ai/settings/keys', sees: m => sight.has(m),
    ...chatApi('https://openrouter.ai/api/v1/chat/completions', { max_tokens: MAX_OUT }),
    list: ['https://openrouter.ai/api/v1/models', null,
      d => d.data.filter(m => { if (((m.architecture || {}).input_modalities || []).includes('image')) sight.add(m.id); return true; }).filter(m => !/:batch$/.test(m.id) && ((m.architecture || {}).output_modalities || ['text']).includes('text'))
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
  // 画像は大きくて保存しきれないので、枚数だけ残す
  const slim = ({ images, ...m }) => images ? { ...m, lost: images.length } : m;
  const lay = LAY.map(x => ({ h: x.h, p: x.p.map(p => ({ i: cols.indexOf(p.c), f: p.f })) }));
  const ok = write(SS, ':chat', { round, cols: cols.map(({ p, model, hist }) => ({ p, model, hist: hist.map(slim) })) })
    & write(LS, ':set', { lay, cols: cols.map(({ p, model }) => ({ p, model })), system: $('system').value, effort: $('effort').value, cont: $('cont').checked });
  if (!ok) $('hint').textContent = '会話を保存できません。「会話をリセット」で空けてください';
}

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

// ---- 返事の見た目（太字・見出し・箇条書き・表）。要素を1つずつ作り、innerHTML は使わない ----
function inline(text) {
  const out = [], re = /`([^`\n]+)`|\*\*(.+?)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) out.push(text.slice(at, m.index));
    if (m[1]) out.push(el('code', '', m[1]));
    else if (m[2]) { const b = el('b'); b.append(...inline(m[2])); out.push(b); }
    else { const a = el('a', '', m[3]); a.href = m[4]; a.target = '_blank'; a.rel = 'noopener noreferrer'; out.push(a); }
    at = re.lastIndex;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
function pretty(src) {
  const L = src.split('\n'), out = [], LI = /^(\s*)(?:[-*・]|(\d+)[.)])\s+(.*)$/, SEP = /^\s*\|?\s*:?-{2,}[-:|\s]*$/;
  const put = (tag, text) => { const e = el(tag); e.append(...inline(text)); return e; };
  const row = (l, tag) => { const tr = el('tr'); l.trim().replace(/^\||\|$/g, '').split('|').forEach(c => tr.appendChild(put(tag, c.trim()))); return tr; };
  for (let i = 0; i < L.length;) {
    let m;
    if (/^\s*```/.test(L[i])) {
      const b = []; i++;
      while (i < L.length && !/^\s*```/.test(L[i])) b.push(L[i++]);
      i++; const pre = el('pre'); pre.appendChild(el('code', '', b.join('\n'))); out.push(pre);
    } else if (!L[i].trim()) i++;
    else if ((m = L[i].match(/^#{1,6}\s+(.*)$/))) { out.push(put('h3', m[1])); i++; }
    else if (/^\s*([-*_])\1{2,}\s*$/.test(L[i])) { out.push(el('hr')); i++; }
    else if (L[i].includes('|') && (L[i + 1] || '').includes('|') && SEP.test(L[i + 1])) {
      const t = el('table'); t.appendChild(row(L[i], 'th')); i += 2;
      while (i < L.length && L[i].includes('|')) t.appendChild(row(L[i++], 'td'));
      const w = el('div', 'tablewrap'); w.appendChild(t); out.push(w);
    } else if ((m = L[i].match(LI))) {
      const tag = m[2] ? 'ol' : 'ul', list = el(tag);
      if (m[2]) list.start = +m[2];
      while (i < L.length && (m = L[i].match(LI)) && (m[2] ? 'ol' : 'ul') === tag) {
        const li = put('li', m[3]); li.style.marginLeft = Math.min(3, m[1].length >> 1) * 16 + 'px'; list.appendChild(li); i++;
      }
      out.push(list);
    } else {
      const p = put('p', L[i++]);
      while (i < L.length && L[i].trim() && !/^\s*```|^#{1,6}\s/.test(L[i]) && !LI.test(L[i]) && !L[i].includes('|')) p.append(el('br'), ...inline(L[i++]));
      out.push(p);
    }
  }
  return out;
}

// ---- 画像（スクショの貼り付け） ----
const MAX_IMG = 5;       // 1回に付けられる枚数。続きの質問でも、新しい順にこの枚数まで一緒に送る
const MAX_SIDE = 2000;   // 長い辺がこれより大きければ縮める
let pics = [];
const canSee = c => P[c.p].sees(c.model);

function picture(i) {
  const im = el('img');
  im.src = dataUrl(i); im.alt = '付けた画像'; im.title = 'クリックで拡大';
  im.onclick = () => { $('zoom').firstElementChild.src = im.src; $('zoom').showModal(); };
  return im;
}
async function shrink(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = el('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(bmp, 0, 0, c.width, c.height);   // 描き直すので、写真の位置情報（Exif）は残らない
  let url = c.toDataURL('image/png');                          // 文字がにじまないよう、まずPNG
  if (url.length > 3e6) url = c.toDataURL('image/jpeg', 0.9);   // 大きすぎる写真はJPEG
  return { type: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1) };
}
async function addFiles(files) {
  let note = '';
  for (const f of files) {
    if (pics.length >= MAX_IMG) { note = `画像は1回に${MAX_IMG}枚までです`; break; }
    try { pics.push(await shrink(f)); } catch (e) { note = '読み込めない画像がありました：' + (f.name || '貼り付けた画像'); }
  }
  showPics(); $('input').focus();
  if (note) $('hint').textContent = note;
}
function showPics() {
  $('thumbs').replaceChildren(...pics.map(i => {
    const d = el('div'), b = el('button', '', '×');
    b.title = 'この画像を外す'; b.setAttribute('aria-label', b.title);
    b.onclick = () => { pics = pics.filter(p => p !== i); showPics(); };
    d.append(picture(i), b); return d;
  }));
  refresh();
}
// 送る履歴に画像を付ける。新しいものから MAX_IMG 枚まで。画像を読めないモデルには付けない
function withImages(hist, sees) {
  let left = MAX_IMG;
  return [...hist].reverse().map(m => {
    const n = m.images ? m.images.length : m.lost || 0;
    if (!n) return m;
    if (sees && m.images && n <= left) { left -= n; return m; }
    return { role: m.role, text: m.text + '\n（ここに付いていた画像は省略）' };
  }).reverse();
}
const hasFiles = e => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
const onlyImages = list => [...list].filter(f => f.type.startsWith('image/'));
document.addEventListener('paste', e => {
  const files = onlyImages(e.clipboardData.files);
  // 表計算ソフトなど、文字も一緒に入っているときは文字を貼る
  if (!files.length || e.clipboardData.getData('text/plain') || document.querySelector('dialog[open]')) return;
  e.preventDefault(); addFiles(files);
});
document.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.add('drag'); } });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
document.addEventListener('drop', e => {
  document.body.classList.remove('drag');
  if (hasFiles(e)) { e.preventDefault(); addFiles(onlyImages(e.dataTransfer.files)); }
});
$('zoom').onclick = () => $('zoom').close();
$('addImg').onclick = () => $('file').click();
$('file').onchange = () => { const f = onlyImages($('file').files); $('file').value = ''; addFiles(f); };

// ---- ウィンドウの配置（⠿ をつまんで移動・境目をドラッグで大きさ変更） ----
const PHONE = matchMedia('(max-width: 700px)');   // スマホの幅では、今までどおり横にスワイプ
let LAY = [];   // 上から順の段 [{h, p:[{c: 列, f: 幅の割合}]}]
const where = (lay, c) => { const row = lay.find(x => x.p.some(p => p.c === c)); return { row, i: row.p.findIndex(p => p.c === c) }; };

// 新しい列の置き場所。狭くなりすぎるときは下に段を足す
function place(c) {
  const room = Math.max(1, Math.floor($('cols').clientWidth / 300));
  const row = [...LAY].sort((a, b) => a.p.length - b.p.length)[0];
  if (row && (row.p.length < room || LAY.length > 1)) row.p.push({ c, f: row.p.reduce((n, p) => n + p.f, 0) / row.p.length });
  else LAY.push({ h: row ? row.h : 1, p: [{ c, f: 1 }] });
}
function drawLayout() {
  const pos = cols.map(c => c.log.scrollTop), parts = [];
  if (PHONE.matches) cols.forEach(c => { c.el.style.flex = ''; parts.push(c.el); });
  else LAY.forEach((x, n) => {
    const row = el('div', 'row'); row.style.flex = x.h + ' 1 0';
    if (n) parts.push(splitter('h', LAY[n - 1], x, 'h'));
    x.p.forEach((p, k) => {
      if (k) row.appendChild(splitter('v', x.p[k - 1], p, 'f'));
      p.c.el.style.flex = p.f + ' 1 0'; row.appendChild(p.c.el);
    });
    parts.push(row);
  });
  $('cols').replaceChildren(...parts);
  cols.forEach((c, i) => { c.log.scrollTop = pos[i]; });
  $('layTurn').textContent = LAY.some(x => x.p.length > 1) ? '縦に並べる' : '横に並べる';
}
PHONE.addEventListener('change', drawLayout);

// 境目。a と b は両どなりの段（h）か列（f）
function splitter(dir, a, b, key) {
  const d = el('div', 'split ' + dir); d.title = 'ドラッグで大きさを変える（ダブルクリックで同じ大きさ）';
  const apply = () => { d.previousElementSibling.style.flex = a[key] + ' 1 0'; d.nextElementSibling.style.flex = b[key] + ' 1 0'; };
  d.onpointerdown = e => {
    if (e.button) return;
    e.preventDefault(); d.setPointerCapture(e.pointerId); d.classList.add('on'); document.body.classList.add('sizing');
    const v = dir === 'v', size = n => n.getBoundingClientRect()[v ? 'width' : 'height'];
    const p0 = v ? e.clientX : e.clientY, pa = size(d.previousElementSibling), all = pa + size(d.nextElementSibling), sum = a[key] + b[key];
    const min = Math.min(v ? 180 : 110, all / 2);
    d.onpointermove = m => {
      const x = Math.max(min, Math.min(all - min, pa + (v ? m.clientX : m.clientY) - p0));
      a[key] = sum * x / all; b[key] = sum - a[key]; apply();
    };
    d.onpointerup = d.onpointercancel = () => {
      d.onpointermove = d.onpointerup = d.onpointercancel = null;
      d.classList.remove('on'); document.body.classList.remove('sizing'); save();
    };
  };
  d.ondblclick = () => { a[key] = b[key] = (a[key] + b[key]) / 2; apply(); save(); };
  return d;
}
// me を to の左右・上下へ動かす、または入れ替えた配置を作る（元の配置は変えない）
function moved(me, to, side) {
  const lay = LAY.map(x => ({ h: x.h, p: x.p.map(p => ({ ...p })) })), a = where(lay, me), b = where(lay, to);
  if (side === 'swap') { a.row.p[a.i].c = to; b.row.p[b.i].c = me; return lay; }
  const row = b.row, [item] = a.row.p.splice(a.i, 1);
  if (side === 'left' || side === 'right') {
    if (a.row !== row) item.f = row.p.reduce((n, p) => n + p.f, 0) / row.p.length;
    row.p.splice(row.p.findIndex(p => p.c === to) + (side === 'right' ? 1 : 0), 0, item);
  } else lay.splice(lay.indexOf(row) + (side === 'bottom' ? 1 : 0), 0, { h: row.h, p: [{ c: me, f: 1 }] });
  return lay.filter(x => x.p.length);
}
// その配置にしたとき、各列が画面のどこに来るか
function places(lay) {
  const q = $('cols').getBoundingClientRect(), G = 8, out = new Map();
  const H = q.height - G * 2 - G * (lay.length - 1), sh = lay.reduce((n, x) => n + x.h, 0);
  let y = q.top + G;
  for (const x of lay) {
    const W = q.width - G * 2 - G * (x.p.length - 1), sf = x.p.reduce((n, p) => n + p.f, 0), h = H * x.h / sh;
    let l = q.left + G;
    for (const p of x.p) { const w = W * p.f / sf; out.set(p.c, { left: l, top: y, width: w, height: h }); l += w + G; }
    y += h + G;
  }
  return out;
}
const shape = lay => lay.map(x => x.p.map(p => p.c.id).join()).join('/');
// カーソルの位置から、離したときの配置を決める。dx・dy はつまんでから動かした量
function dropAt(me, mx, my, dx, dy) {
  const now = places(LAY), all = $('cols').getBoundingClientRect();
  const x = Math.max(all.left + 9, Math.min(all.right - 9, mx)), y = Math.max(all.top + 9, Math.min(all.bottom - 9, my));
  const far = c => { const q = now.get(c); return Math.hypot(Math.max(q.left - x, 0, x - q.left - q.width), Math.max(q.top - y, 0, y - q.top - q.height)); };
  const over = [...cols].sort((a, b) => far(a) - far(b))[0];
  const q = now.get(over), rx = (x - q.left) / q.width, ry = (y - q.top) / q.height;
  let to = over, sides = [];
  if (over === me) {   // 自分の枠の中：下（上）へ引けば別の段へ、横へ引けばとなりの段の横へ
    const n = LAY.findIndex(r => r.p.some(p => p.c === me)), mates = LAY[n].p.filter(p => p.c !== me);
    if (mates.length) {
      to = mates[0].c;
      if (dy > 70 && dy > Math.abs(dx) * .6) sides = ['bottom'];
      else if (my < all.top - 10) sides = ['top'];
    } else if (LAY.length > 1 && Math.abs(dx) > 100 && Math.abs(dx) > Math.abs(dy)) {
      const near = (LAY[n + 1] || LAY[n - 1]).p;
      to = near[dx > 0 ? near.length - 1 : 0].c; sides = [dx > 0 ? 'right' : 'left'];
    }
  } else if (my < all.top - 10) sides = ['top'];
  else if (y - q.top < 45) sides = ['swap'];          // 見出しどうしを重ねたら入れ替え
  else if (ry > .6) sides = ['bottom', 'swap'];
  else if (rx < .3) sides = ['left', 'swap'];
  else if (rx > .7) sides = ['right', 'swap'];
  else if (ry < .3) sides = ['top', 'swap'];
  else sides = ['swap'];
  for (const side of sides) {
    const lay = moved(me, to, side);
    if (shape(lay) !== shape(LAY)) return { lay, r: places(lay).get(me), text: side === 'swap' ? P[to.p].name + ' と入れ替え' : 'ここに入ります' };
  }
  return null;
}
function holdable(c, grip) {
  grip.onpointerdown = e => {
    if (e.button || PHONE.matches) return;
    e.preventDefault(); grip.setPointerCapture(e.pointerId);
    const q = c.el.getBoundingClientRect(), box = $('drop');
    let on = false, hit = null;
    const end = go => {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
      document.removeEventListener('keydown', esc);
      document.body.classList.remove('moving'); c.el.classList.remove('held');
      c.el.style.transform = c.el.style.transformOrigin = ''; box.hidden = true;
      if (go && on && hit) { LAY = hit.lay; drawLayout(); save(); }
    };
    const esc = k => { if (k.key === 'Escape') end(false); };
    document.addEventListener('keydown', esc);
    grip.onpointermove = m => {
      const dx = m.clientX - e.clientX, dy = m.clientY - e.clientY;
      if (!on && Math.hypot(dx, dy) < 6) return;
      if (!on) {
        on = true; document.body.classList.add('moving'); c.el.classList.add('held');
        c.el.style.transformOrigin = (e.clientX - q.left) + 'px ' + (e.clientY - q.top) + 'px';
      }
      c.el.style.transform = `translate(${dx}px, ${dy}px) scale(.5)`;   // つまんだ所を中心に小さくして、カーソルに付ける
      hit = dropAt(c, m.clientX, m.clientY, dx, dy);
      box.hidden = !hit;
      if (!hit) return;
      for (const k in hit.r) box.style[k] = hit.r[k] + 'px';
      box.textContent = hit.text;
    };
    grip.onpointerup = () => end(true);
    grip.onpointercancel = () => end(false);
  };
}
// 縦並び・横並びを1回で切り替える（順番はそのまま）
$('layTurn').onclick = () => {
  const order = LAY.flatMap(x => x.p.map(p => p.c));
  LAY = LAY.some(x => x.p.length > 1) ? order.map(c => ({ h: 1, p: [{ c, f: 1 }] })) : [{ h: 1, p: order.map(c => ({ c, f: 1 })) }];
  drawLayout(); save();
};

async function loadModels(p) {
  const [url, head, pick] = P[p].list;
  if (models[p] || (head && !keys[p])) return;
  try {
    const r = await fetch(url, { headers: head ? head(keys[p]) : {}, redirect: 'error' });
    if (!r.ok) return;
    models[p] = pick(await r.json());
    fillLists(); refresh();
  } catch (e) { /* 一覧が取れなくても、モデル名は手で入力できる */ }
}
function fillLists() {
  for (const c of cols) c.list.replaceChildren(...(models[c.p] || []).map(m => { const o = el('option'); o.value = m; return o; }));
}

function addCol(p, model, hist) {
  const c = { id: nextId++, p, model: model == null ? P[p].model : model, hist: hist || [], busy: false };
  c.el = el('section', 'col ' + p);
  const head = el('div', 'head'), grip = el('span', 'grip', '⠿'), sel = el('select'), inp = el('input'), x = el('button', '', '×');
  for (const k in P) { const o = el('option', '', P[k].name); o.value = k; sel.appendChild(o); }
  c.list = el('datalist'); c.list.id = 'list' + c.id;
  sel.value = p; sel.setAttribute('aria-label', '会社');
  inp.value = c.model; inp.placeholder = 'モデルを選ぶ・入力する'; inp.setAttribute('list', c.list.id); inp.setAttribute('aria-label', 'モデル');
  inp.autocapitalize = 'off'; inp.spellcheck = false;
  x.title = 'この列を外す'; x.setAttribute('aria-label', 'この列を外す');
  sel.onchange = () => { c.p = sel.value; c.el.className = 'col ' + c.p; c.model = inp.value = P[c.p].model; loadModels(c.p); fillLists(); refresh(); save(); };
  inp.onchange = () => { c.model = inp.value.trim(); refresh(); save(); };
  // 候補は入力済みの文字で絞られるので、選ぶときは一度空にして全部見せる
  inp.onfocus = () => { inp.placeholder = c.model || 'モデルを選ぶ・入力する'; inp.value = ''; };
  inp.onblur = () => { if (!inp.value.trim()) inp.value = c.model; };
  x.onclick = () => {
    if (c.hist.length && !confirm('この列と、ここまでの会話を消しますか？')) return;
    cols = cols.filter(o => o !== c);
    for (const x of LAY) x.p = x.p.filter(p => p.c !== c);
    LAY = LAY.filter(x => x.p.length);
    drawLayout(); refresh(); save();
  };
  c.sel = sel; c.x = x;
  grip.title = 'つまんで移動'; holdable(c, grip);
  head.append(grip, sel, inp, x, c.list);
  c.log = el('div', 'log');
  c.el.append(head, c.log);
  cols.push(c); place(c); drawLayout();
  c.hist.forEach(m => bubble(c, m));
  loadModels(p); fillLists(); refresh();
}

function refresh() {
  const busy = cols.some(c => c.busy), send = $('send');
  const to = pics.length ? cols.filter(canSee) : cols;
  $('addBtn').disabled = cols.length >= MAX_COLS;
  send.textContent = busy ? '■' : '↑';
  send.title = busy ? '返事待ちを中止する' : 'まとめて送る';
  send.setAttribute('aria-label', send.title);
  send.disabled = !cols.length;
  $('cross').disabled = $('reset').disabled = busy || !cols.length;
  for (const c of cols) c.sel.disabled = c.x.disabled = c.busy;
  const names = a => [...new Set(a.map(c => P[c.p].name))].join('・');
  $('hint').textContent = busy ? names(cols.filter(c => c.busy)) + ' の返事待ち'
    : !cols.length ? '' : !to.length ? '画像を読めるモデルがありません'
      : to.length < cols.length ? `画像を読める${to.length}つに送ります（${names(to)}）` : `${to.length}つに送ります`;
}

const perSec = m => m.out && m.sec ? (m.out / m.sec).toFixed(1) : '';

function bubble(c, m) {
  const d = el('div', 'msg ' + m.role, m.role === 'ai' ? null : m.text);
  if (m.images) { const box = el('div', 'pics'); m.images.forEach(i => box.appendChild(picture(i))); d.appendChild(box); }
  else if (m.lost) d.appendChild(el('div', 'meta', `画像${m.lost}枚（画面を開き直したので、続きの質問には付きません）`));
  if (m.role === 'ai') {
    d.classList.add('md'); d.append(...pretty(m.text));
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
  c.log.appendChild(d);
  // 長い返事は、頭から読めるように先頭へ合わせる
  c.log.scrollTop = m.role === 'ai' ? d.offsetTop - c.log.offsetTop - 8 : c.log.scrollHeight;
  return d;
}

const BUSY = '混雑しています。少し待つか、別のモデルに替えてください';
function explain(status, msg) {
  const why = { 401: 'APIキーが正しくありません', 402: '残高が足りません', 403: 'このキーでは使えません', 404: 'このモデルは見つかりません', 429: '混雑しているか、利用上限に達しました', 503: BUSY, 529: BUSY }[status]
    || (/api key not valid/i.test(msg) ? 'APIキーが正しくありません' : status >= 500 ? 'AI側で問題が起きています' : 'エラー');
  return `${why}（HTTP ${status}）\n${msg}`.slice(0, 600);
}

async function ask(c, text, signal, images) {
  const mine = { role: 'user', text, round, ...(images && images.length ? { images } : {}) }, key = keys[c.p], model = c.model, p = P[c.p];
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
    const [url, head, body] = p.request(key, model, $('system').value.trim(), withImages([...past, mine], canSee(c)), $('effort').value);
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

async function run(jobs, images) {   // jobs: [[列, 文], ...] を同時に送る
  round++;
  const ctl = aborter = new AbortController();
  const t = setTimeout(() => ctl.abort('timeout'), TIMEOUT);
  await Promise.all(jobs.map(([c, text]) => ask(c, text, ctl.signal, images)));
  clearTimeout(t);
}

function go() {
  let text = $('input').value.trim();
  if (!cols.length || cols.some(c => c.busy) || (!text && !pics.length)) return;
  if (!cols.some(c => keys[c.p])) { openKeys(); return; }
  const to = pics.length ? cols.filter(canSee) : cols, images = pics;
  if (!to.length) return;
  text = text || 'この画像を確認して、写っている内容と気づいた点を教えてください。';
  pics = []; $('input').value = ''; showPics();
  run(to.map(c => [c, text]), images);
}
$('send').onclick = () => { if (cols.some(c => c.busy)) aborter.abort('user'); else go(); };
// スマホのキーボードには Shift+Enter がないので、Enter は改行のままにする
const TOUCH = matchMedia('(hover: none) and (pointer: coarse)').matches;
if (TOUCH) $('input').placeholder = 'メッセージを書く（↑で送信）';
$('input').onkeydown = e => {
  // 日本語変換を確定する Enter では送らない
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || (TOUCH && !e.ctrlKey && !e.metaKey)) return;
  e.preventDefault(); if (!e.repeat) go();
};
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
  addCol(p); save(); if (PHONE.matches) $('cols').scrollLeft = $('cols').scrollWidth;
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
const ok = n => typeof n === 'number' && n > 0 && isFinite(n);
if (Array.isArray(set.lay) && set.lay.every(x => x && ok(x.h) && Array.isArray(x.p) && x.p.length && x.p.every(p => p && ok(p.f)))
  && set.lay.flatMap(x => x.p.map(p => p.i)).sort().join() === cols.map((c, i) => i).join()) {
  LAY = set.lay.map(x => ({ h: x.h, p: x.p.map(p => ({ c: cols[p.i], f: p.f })) }));
  drawLayout();
}
refresh();
