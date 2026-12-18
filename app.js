(() => {
  'use strict';

  // 版本號：用 node tools/bump-version.js 更新，要和 version.txt 一致
  const APP_VERSION = '20261218-1656';
  const RECIPES = window.RECIPES || [];
  const byId = Object.fromEntries(RECIPES.map((r) => [r.id, r]));

  const app = document.getElementById('app');
  const chipsEl = document.getElementById('chips');
  const alarmEl = document.getElementById('alarm');
  const alarmKicker = document.getElementById('alarmKicker');
  const alarmTitle = document.getElementById('alarmTitle');
  const alarmNext = document.getElementById('alarmNext');
  const alarmOk = document.getElementById('alarmOk');
  const toastEl = document.getElementById('toast');

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const pad = (n) => String(n).padStart(2, '0');

  // 倒數顯示：用 ceil，剩 0.3 秒時顯示 00:01 而不是 00:00
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const x = s % 60;
    return h ? `${h}:${pad(m)}:${pad(x)}` : `${pad(m)}:${pad(x)}`;
  };
  const label = (sec) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return [h ? `${h} 小時` : '', m ? `${m} 分` : '', s ? `${s} 秒` : ''].filter(Boolean).join(' ') || '0 秒';
  };
  const timedSum = (r) => r.steps.reduce((a, s) => a + (s.seconds || 0), 0);

  // ---------- 人數與份量換算 ----------
  // 食譜的 serves 是原本的人數；畫面預設 1 人份，每道菜各自記住選的人數。
  // 材料的 amount 會自動換算（fixed 的不換）；文字裡用 {5 g} 包起來的份量也會換算。
  const MAX_SERVES = 12;
  const servesKey = (r) => 'recipe-timer:serves:' + r.id;
  function getServes(r) {
    let n = 1;
    try { n = parseInt(localStorage.getItem(servesKey(r)), 10); } catch (e) {}
    return n >= 1 && n <= MAX_SERVES ? n : 1;
  }
  function setServes(r, n) {
    try { localStorage.setItem(servesKey(r), String(n)); } catch (e) {}
  }
  const factorOf = (r) => (r.serves ? getServes(r) / r.serves : 1);

  const FRAC_IN = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125 };
  const FRAC_OUT = { 0.125: '⅛', 0.25: '¼', 0.375: '⅜', 0.5: '½', 0.625: '⅝', 0.75: '¾', 0.875: '⅞' };
  function parseQty(s) {
    const m = /^\s*(\d+(?:\.\d+)?)?\s*([¼½¾⅓⅔⅛])?\s*(.*)$/.exec(s);
    if (!m || (!m[1] && !m[2])) return null;
    return { n: (m[1] ? parseFloat(m[1]) : 0) + (m[2] ? FRAC_IN[m[2]] : 0), unit: m[3].trim() };
  }
  // 量成「整數＋分數符號」，例如 1¼、½
  function fracText(n, step) {
    const v = Math.max(step, Math.round(n / step) * step);
    const whole = Math.floor(v + 1e-9);
    const f = Math.round((v - whole) * 1000) / 1000;
    return (whole ? String(whole) : '') + (f ? FRAC_OUT[f] : '');
  }
  function fmtQty(n, unit) {
    let txt;
    if (/^(g|克|公克|ml|毫升|cc|大卡|kcal)$/i.test(unit)) {
      // 重量、容量、熱量：10 以上取整數，以下取到 0.5
      txt = n >= 10 ? String(Math.round(n)) : String(Math.max(0.5, Math.round(n * 2) / 2));
    } else if (/匙|杯/.test(unit)) {
      // 量匙：取到 ¼，不到 ¼ 時取到 ⅛
      txt = fracText(n, n < 0.25 ? 0.125 : 0.25);
    } else {
      // 片、顆、瓣、塊……：取到半個
      txt = fracText(n, 0.5);
    }
    return unit ? `${txt} ${unit}` : txt;
  }
  function scaleAmount(r, amount, fixed) {
    const f = factorOf(r);
    if (fixed || f === 1) return amount;
    const q = parseQty(amount);
    return q ? fmtQty(q.n * f, q.unit) : amount;
  }
  const scaleText = (r, text) => (text == null ? text : String(text).replace(/\{([^}]+)\}/g, (_, q) => scaleAmount(r, q)));
  // 畫面上跟著人數變的文字：改人數時只更新這些字，不重畫整頁（計時和捲動位置不受影響）
  let scaled = [];
  function sx(tag, cls, fn) {
    const e = el(tag, cls, fn());
    scaled.push({ e, fn });
    return e;
  }

  // ---------- 狀態 ----------
  // 每道食譜各自一份狀態，全部常駐在記憶體裡一起計時：
  // 在牛排頁按了計時、跑回列表或去看別道菜，時間到一樣會響。
  //
  // 計時的關鍵：跑的時候只存「結束時間 endAt」，畫面每次用 endAt - now 算剩多少。
  // 不要用 setInterval 每秒減 1：手機切到背景時 interval 會被節流，時間就會跑慢。
  const states = {};
  let current = null; // 畫面上的食譜；null = 列表頁
  let ui = []; // 目前食譜每一步的 DOM
  let listUi = {}; // 列表頁每張卡片的狀態列
  let pendingScroll = null; // 切換頁面後要捲到第幾步
  const alarmQueue = []; // { r, i }

  const key = (r) => 'recipe-timer:' + r.id;
  const S = (r) => states[r.id] || (states[r.id] = loadState(r));

  function loadState(r) {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(key(r))) || {};
    } catch (e) {
      saved = {};
    }
    const savedSteps = Array.isArray(saved.steps) && saved.steps.length === r.steps.length ? saved.steps : [];
    return {
      checked: saved.checked || {},
      steps: r.steps.map((st, i) => {
        const base = (st.seconds || 0) * 1000;
        let s = savedSteps[i] || {};
        // 還沒開始的步驟一律用食譜目前的秒數（之後改了 recipes.js 也會生效）
        if (!s.status || s.status === 'idle') s = { done: s.done };
        return {
          total: s.total || base,
          left: typeof s.left === 'number' ? s.left : base,
          endAt: s.endAt || 0,
          status: s.status || 'idle', // idle | running | paused | finished
          done: !!s.done,
          cue: s.cue || 0, // 已經提醒過幾次（途中提醒）
        };
      }),
    };
  }

  function save(r) {
    try {
      localStorage.setItem(key(r), JSON.stringify(S(r)));
    } catch (e) {
      /* 私密瀏覽可能存不了，不影響計時 */
    }
  }

  const remaining = (t, now = Date.now()) => (t.status === 'running' ? t.endAt - now : t.left);
  const baseMs = (r, i) => (r.steps[i].seconds || 0) * 1000;

  function start(r, i) {
    const t = S(r).steps[i];
    if (t.status === 'running') return;
    if (t.status === 'finished') {
      t.left = t.total = baseMs(r, i);
      t.done = false;
      t.cue = 0;
    }
    t.endAt = Date.now() + t.left;
    t.status = 'running';
    commit(r, i);
  }

  function pause(r, i) {
    const t = S(r).steps[i];
    if (t.status !== 'running') return;
    t.left = Math.max(0, t.endAt - Date.now());
    t.status = 'paused';
    commit(r, i);
  }

  function reset(r, i) {
    const t = S(r).steps[i];
    const base = baseMs(r, i);
    Object.assign(t, { total: base, left: base, endAt: 0, status: 'idle', done: false, cue: 0 });
    dismissAlarmFor(r, i);
    commit(r, i);
  }

  function addMinute(r, i) {
    const t = S(r).steps[i];
    const add = 60 * 1000;
    if (t.status === 'finished') {
      // 時間到了還沒好：直接再計 1 分鐘
      const cues = r.steps[i].cues || [];
      Object.assign(t, { total: add, left: add, endAt: Date.now() + add, status: 'running', done: false, cue: cues.length });
      dismissAlarmFor(r, i);
    } else if (t.status === 'running') {
      t.endAt += add;
      t.total += add;
    } else {
      t.left += add;
      t.total += add;
    }
    commit(r, i);
  }

  function finish(r, i) {
    const t = S(r).steps[i];
    Object.assign(t, { left: 0, endAt: 0, status: 'finished', done: true });
    commit(r, i);
    alarmQueue.push({ r, i });
    showAlarm();
  }

  function toggleDone(r, i) {
    const t = S(r).steps[i];
    t.done = !t.done;
    commit(r, i);
    if (t.done) scrollToNext();
  }

  function commit(r, i) {
    save(r);
    if (r === current) {
      if (i != null) updateStep(i);
      updateCurrent();
    }
    if (!current) updateList();
    updateChrome();
    updateBig();
    syncWakeLock();
  }

  // ---------- 路由：#食譜id = 食譜頁，沒有 = 列表頁 ----------
  function route() {
    const id = decodeURIComponent(location.hash.slice(1));
    current = byId[id] || null;
    if (current) renderRecipe();
    else renderList();
    updateChrome();
    updateBig();
    if (pendingScroll != null && current) {
      const target = ui[pendingScroll] && ui[pendingScroll].card;
      pendingScroll = null;
      if (target) target.scrollIntoView({ block: 'center' });
    } else {
      window.scrollTo(0, 0);
    }
  }

  // ---------- 列表頁 ----------
  function renderList() {
    app.replaceChildren();
    ui = [];
    listUi = {};

    const hero = el('section', 'hero');
    hero.append(el('h2', 'title', '我的食譜'));
    hero.append(el('p', 'intro', RECIPES.length ? `${RECIPES.length} 道菜，點進去看步驟和計時。` : '還沒有食譜，請在 recipes.js 加一道。'));
    app.append(hero);

    const grid = el('ul', 'recipe-grid');
    RECIPES.forEach((r, idx) => {
      const li = el('li');
      const a = el('a', 'rcard');
      a.href = '#' + encodeURIComponent(r.id);
      // 編號 = 在 recipes.js 裡的順序（從 0 開始），語音說「我要煮編號 0」用
      const top = el('div', 'rcard-top');
      top.append(el('span', 'rnum', `編號 ${idx}`));
      if (r.tag) top.append(el('span', 'kicker', r.tag));
      a.append(top);
      a.append(el('h3', 'rcard-title', r.title));
      if (r.intro) a.append(el('p', 'rcard-intro', r.intro));
      const meta = el('ul', 'meta');
      const timed = r.steps.filter((s) => s.seconds).length;
      meta.append(el('li', '', `${r.steps.length} 個步驟`), el('li', '', `${timed} 個計時`), el('li', '', `計時合計 ${label(timedSum(r))}`));
      a.append(meta);
      const status = el('p', 'rstatus');
      a.append(status);
      listUi[r.id] = status;
      li.append(a);
      grid.append(li);
    });
    app.append(grid);
    app.append(el('p', 'ver', `版本 ${APP_VERSION}`));
    updateList();
  }

  // 列表卡片上的狀態：有計時在跑就顯示最快到的那個，否則顯示進度
  function updateList(now = Date.now()) {
    RECIPES.forEach((r) => {
      const status = listUi[r.id];
      if (!status) return;
      const st = S(r);
      const active = st.steps
        .map((t, i) => ({ t, i, left: remaining(t, now) }))
        .filter((x) => x.t.status === 'running' || x.t.status === 'paused')
        .sort((a, b) => a.left - b.left);
      const done = st.steps.filter((t) => t.done).length;
      if (active.length) {
        const a = active[0];
        const more = active.length > 1 ? `（另有 ${active.length - 1} 個）` : '';
        status.textContent = `${a.t.status === 'paused' ? '⏸' : '⏱'} ${r.steps[a.i].title} ${fmt(a.left)}${more}`;
        status.className = 'rstatus live';
      } else if (done) {
        status.textContent = done === r.steps.length ? '✓ 全部完成' : `已完成 ${done}/${r.steps.length} 步`;
        status.className = 'rstatus';
      } else {
        status.textContent = '';
        status.className = 'rstatus';
      }
    });
  }

  // ---------- 食譜頁 ----------
  function renderRecipe() {
    const r = current;
    const st = S(r);
    app.replaceChildren();
    ui = [];
    listUi = {};
    scaled = [];

    const back = el('a', 'back', '← 全部食譜');
    back.href = '#';
    app.append(back);

    // 標題
    const hero = el('section', 'hero');
    const top = el('div', 'rcard-top');
    top.append(el('span', 'rnum', `編號 ${RECIPES.indexOf(r)}`));
    if (r.tag) top.append(el('span', 'kicker', r.tag));
    hero.append(top);
    hero.append(el('h2', 'title', r.title));
    if (r.intro) hero.append(el('p', 'intro', r.intro));
    const timed = r.steps.filter((s) => s.seconds);
    const meta = el('ul', 'meta');
    meta.append(el('li', '', `${r.steps.length} 個步驟`), el('li', '', `${timed.length} 個計時`), el('li', '', `計時合計 ${label(timedSum(r))}`));
    hero.append(meta);
    app.append(hero);

    // 材料
    const ing = el('details', 'panel');
    ing.open = true;
    ing.append(el('summary', '', '材料'));
    if (r.serves) {
      const row = el('div', 'serves');
      row.append(el('span', 'sv-label', '人數'));
      const minus = el('button', 'sv-btn', '−');
      minus.type = 'button';
      minus.setAttribute('aria-label', '少一人');
      const val = el('span', 'sv-val');
      val.setAttribute('aria-live', 'polite');
      const plus = el('button', 'sv-btn', '+');
      plus.type = 'button';
      plus.setAttribute('aria-label', '多一人');
      row.append(minus, val, plus);
      const hint = el('p', 'sv-hint');
      const show = () => {
        const n = getServes(r);
        val.textContent = `${n} 人份`;
        minus.disabled = n <= 1;
        plus.disabled = n >= MAX_SERVES;
        hint.textContent = n === r.serves
          ? '和原食譜的份量一樣。'
          : `原食譜是 ${r.serves} 人份，材料已依人數換算。烹調時間不變，鍋子放不下就分批。`;
        scaled.forEach((x) => { x.e.textContent = x.fn(); });
        if (bigOn) updateBig();
      };
      const change = (d) => {
        setServes(r, Math.min(MAX_SERVES, Math.max(1, getServes(r) + d)));
        show();
      };
      minus.addEventListener('click', () => change(-1));
      plus.addEventListener('click', () => change(1));
      show();
      ing.append(row, hint);
    }
    const list = el('ul', 'ingredients');
    r.ingredients.forEach((it, i) => {
      const li = el('li');
      const lab = el('label');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!st.checked[i];
      cb.addEventListener('change', () => {
        st.checked[i] = cb.checked;
        save(r);
      });
      const name = el('span', 'ing-name', it.name);
      if (it.note) name.append(el('small', '', `（${scaleText(r, it.note)}）`));
      lab.append(cb, name, sx('span', 'ing-amt', () => scaleAmount(r, it.amount, it.fixed)));
      li.append(lab);
      list.append(li);
    });
    ing.append(list);
    app.append(ing);

    // 步驟
    const stepsSec = el('section', 'steps');
    stepsSec.append(el('h3', 'sec-title', '步驟'));
    const ol = el('ol', 'step-list');
    r.steps.forEach((step, i) => {
      const card = el('li', 'step');
      card.id = 'step-' + (i + 1);

      const head = el('div', 'step-head');
      const h4 = el('h4', 'step-title', step.title);
      if (step.optional) h4.append(el('span', 'opt', '可省略'));
      head.append(el('span', 'num', String(i + 1)), h4);
      if (step.seconds) {
        head.append(el('span', 'dur', step.range ? `${label(step.seconds)}（${step.range}）` : label(step.seconds)));
      }
      card.append(head);
      card.append(sx('p', 'step-text', () => scaleText(r, step.text)));
      if (step.warn) card.append(sx('p', 'tip warn', () => scaleText(r, step.warn)));
      if (step.check) card.append(sx('p', 'tip check', () => '熟度：' + scaleText(r, step.check)));

      const refs = { card };
      if (step.seconds) {
        const timer = el('div', 'timer');
        const digits = el('div', 'digits');
        digits.setAttribute('role', 'timer');
        digits.setAttribute('aria-label', `${step.title}計時`);
        const track = el('div', 'track');
        const fill = el('div', 'fill');
        track.append(fill);
        const btns = el('div', 'btns');
        const main = el('button', 'btn primary');
        main.type = 'button';
        main.addEventListener('click', () => (st.steps[i].status === 'running' ? pause(r, i) : start(r, i)));
        const plus = el('button', 'btn', '+1 分');
        plus.type = 'button';
        plus.addEventListener('click', () => addMinute(r, i));
        const rst = el('button', 'btn ghost', '重設');
        rst.type = 'button';
        rst.addEventListener('click', () => reset(r, i));
        btns.append(main, plus, rst);
        const cueEl = el('p', 'cue');
        cueEl.hidden = !step.cues;
        timer.append(digits, cueEl, track, btns);
        card.append(timer);
        Object.assign(refs, { digits, fill, main, cueEl });
      }

      const doneBtn = el('button', 'btn done-btn');
      doneBtn.type = 'button';
      doneBtn.addEventListener('click', () => toggleDone(r, i));
      card.append(doneBtn);
      refs.doneBtn = doneBtn;

      ui.push(refs);
      ol.append(card);
    });
    stepsSec.append(ol);
    app.append(stepsSec);

    // 備註
    if (r.notes && r.notes.length) {
      const notes = el('details', 'panel');
      notes.open = true;
      notes.append(el('summary', '', '備註'));
      const ul = el('ul', 'notes');
      r.notes.forEach((n) => ul.append(sx('li', '', () => scaleText(r, n))));
      notes.append(ul);
      app.append(notes);
    }

    const foot = el('div', 'foot');
    const all = el('button', 'btn ghost', '這道菜全部重來');
    all.type = 'button';
    all.addEventListener('click', () => {
      if (!confirm(`「${r.title}」全部重來？計時和勾選都會清掉。`)) return;
      resetRecipe(r);
    });
    foot.append(all);
    app.append(foot);

    r.steps.forEach((_, i) => updateStep(i));
    updateCurrent();
  }

  // 整道菜重來：清掉計時、勾選、提醒，回到步驟 1
  function resetRecipe(r) {
    try {
      localStorage.removeItem(key(r));
    } catch (e) {
      /* 忽略 */
    }
    for (let k = alarmQueue.length - 1; k >= 0; k--) if (alarmQueue[k].r === r) alarmQueue.splice(k, 1);
    if (alarmQueue.length) showAlarm();
    else hideAlarm();
    states[r.id] = loadState(r);
    if (r === current) {
      renderRecipe();
      window.scrollTo(0, 0);
    } else if (!current) {
      updateList();
    }
    updateChrome();
    updateBig();
    syncWakeLock();
  }

  function updateStep(i, now = Date.now()) {
    const r = current;
    if (!r) return;
    const t = S(r).steps[i];
    const refs = ui[i];
    if (!refs) return;
    refs.card.classList.toggle('is-done', t.done);
    refs.card.dataset.status = t.status;
    refs.doneBtn.textContent = t.done ? '✓ 已完成（再按取消）' : '完成這一步';
    refs.doneBtn.setAttribute('aria-pressed', String(t.done));
    if (!refs.digits) return;
    const left = remaining(t, now);
    refs.digits.textContent = t.status === 'finished' ? '時間到' : fmt(left);
    const pct = t.total ? Math.min(100, Math.max(0, (1 - left / t.total) * 100)) : 0;
    refs.fill.style.width = (t.status === 'finished' ? 100 : pct) + '%';
    refs.main.textContent = { idle: '開始', running: '暫停', paused: '繼續', finished: '再計一次' }[t.status];

    const cues = r.steps[i].cues;
    if (cues) {
      const next = cues[t.cue];
      const last = cues[t.cue - 1];
      if (t.status === 'idle') {
        refs.cueEl.textContent = `途中會短響提醒 ${cues.length} 次`;
      } else if (t.status === 'finished' || !next) {
        refs.cueEl.textContent = last ? `現在：${last.say}` : '';
      } else {
        const elapsed = t.total - left;
        const nowTxt = last ? `現在：${last.say} · ` : '';
        refs.cueEl.textContent = `${nowTxt}下次「${next.say}」還有 ${fmt(next.at * 1000 - elapsed)}`;
      }
    }
  }

  function updateCurrent() {
    if (!current) return;
    const cur = S(current).steps.findIndex((s) => !s.done);
    ui.forEach((refs, i) => refs.card.classList.toggle('is-current', i === cur));
  }

  function scrollToNext() {
    if (!current) return;
    const next = S(current).steps.findIndex((s) => !s.done);
    if (next > -1 && ui[next]) ui[next].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // 上方的進行中計時（所有食譜）+ 分頁標題
  function updateChrome(now = Date.now()) {
    const active = [];
    RECIPES.forEach((r) => {
      S(r).steps.forEach((t, i) => {
        const ringing = t.status === 'finished' && alarmQueue.some((a) => a.r === r && a.i === i);
        if (t.status === 'running' || t.status === 'paused' || ringing) active.push({ r, t, i, left: remaining(t, now) });
      });
    });

    chipsEl.replaceChildren();
    active.forEach(({ r, t, i, left }) => {
      const chip = el('button', 'chip ' + t.status);
      chip.type = 'button';
      const name = r === current ? r.steps[i].title : `${r.title}・${r.steps[i].title}`;
      chip.append(el('span', 'chip-name', name), el('span', 'chip-time', t.status === 'finished' ? '時間到' : fmt(left)));
      chip.addEventListener('click', () => goToStep(r, i));
      chipsEl.append(chip);
    });

    const running = active.filter((x) => x.t.status === 'running').sort((a, b) => a.left - b.left);
    const page = current ? current.title : '我的食譜';
    document.title = running.length ? `${fmt(running[0].left)} ${running[0].r.steps[running[0].i].title} · 食譜計時器` : `${page} · 食譜計時器`;
  }

  function goToStep(r, i) {
    if (r === current) {
      ui[i].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      pendingScroll = i;
      location.hash = encodeURIComponent(r.id);
    }
  }

  function tick() {
    const now = Date.now();
    RECIPES.forEach((r) => {
      S(r).steps.forEach((t, i) => {
        if (t.status !== 'running') return;
        checkCues(r, i, now);
        if (t.endAt - now <= 0) finish(r, i);
        else if (r === current) updateStep(i, now);
      });
    });
    if (!current) updateList(now);
    updateChrome(now);
    updateBig(now);
  }

  // 途中提醒：跨過一個或多個提醒點時只響一次，顯示最新那一個
  function checkCues(r, i, now) {
    const cues = r.steps[i].cues;
    const t = S(r).steps[i];
    if (!cues || t.cue >= cues.length) return;
    const elapsed = t.total - (t.endAt - now);
    let hit = null;
    while (t.cue < cues.length && elapsed >= cues[t.cue].at * 1000) {
      hit = cues[t.cue];
      t.cue++;
    }
    if (!hit) return;
    save(r);
    if (t.endAt - now <= 0) return; // 同時也結束了，交給時間到的提醒
    chime();
    toast(r === current ? `${r.steps[i].title}：${hit.say}` : `${r.title}・${r.steps[i].title}：${hit.say}`);
    if (r === current && ui[i]) {
      const card = ui[i].card;
      card.classList.remove('cue-hit');
      void card.offsetWidth; // 重新觸發動畫
      card.classList.add('cue-hit');
    }
  }

  let toastTimer = 0;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 4000);
  }

  // ---------- 聲音 ----------
  // 瀏覽器規定聲音要在使用者點過畫面後才能播，所以第一次點擊時先把 AudioContext 叫醒。
  let actx = null;
  function unlockAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!actx && AC) actx = new AC();
    if (actx && actx.state === 'suspended') actx.resume();
  }
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio);

  // 使用者還沒點過頁面時，瀏覽器會擋震動並在主控台報錯，所以先檢查
  const canVibrate = () => navigator.vibrate && navigator.userActivation && navigator.userActivation.hasBeenActive;

  function tone(freqs, gap, len, type, vol) {
    if (!actx) return;
    const t0 = actx.currentTime;
    freqs.forEach((f, k) => {
      const d = k * gap;
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = type;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(vol, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + len);
      o.connect(g).connect(actx.destination);
      o.start(t0 + d);
      o.stop(t0 + d + len + 0.02);
    });
  }

  // 時間到：三聲；途中提醒：兩聲高音，兩者聽得出差別
  const beep = () => tone([880, 880, 880], 0.22, 0.18, 'sine', 0.35);
  function chime() {
    if (canVibrate()) navigator.vibrate(200);
    tone([990, 1320], 0.16, 0.14, 'triangle', 0.3);
  }

  let ringTimer = 0;
  let ringStop = 0;
  function ring() {
    beep();
    if (canVibrate()) navigator.vibrate([300, 150, 300]);
  }

  function showAlarm() {
    if (!alarmQueue.length) return hideAlarm();
    const { r, i } = alarmQueue[0];
    alarmKicker.textContent = `⏰ 時間到 · ${r.title}`;
    alarmTitle.textContent = `「${r.steps[i].title}」時間到`;
    const next = r.steps[i + 1];
    alarmNext.textContent = next ? `下一步：${i + 2}. ${next.title}` : '最後一步完成，可以開動了！';
    if (alarmEl.hidden) {
      alarmEl.hidden = false;
      alarmOk.focus();
    }
    if (!ringTimer) {
      ring();
      ringTimer = setInterval(ring, 1600);
      ringStop = setTimeout(stopRing, 60 * 1000); // 最多響 1 分鐘
    }
  }

  function stopRing() {
    if (!ringTimer) return;
    clearInterval(ringTimer);
    clearTimeout(ringStop);
    ringTimer = 0;
    if (canVibrate()) navigator.vibrate(0);
  }

  function hideAlarm() {
    stopRing();
    alarmEl.hidden = true;
  }

  function ackAlarm() {
    bigLast = Date.now(); // 關鈴那一下的手肘不要又點到底下的大按鈕
    const item = alarmQueue.shift();
    stopRing();
    if (alarmQueue.length) showAlarm();
    else hideAlarm();
    if (!item) return;
    updateChrome();
    if (item.r === current) scrollToNext();
  }

  function dismissAlarmFor(r, i) {
    const k = alarmQueue.findIndex((a) => a.r === r && a.i === i);
    if (k === -1) return;
    alarmQueue.splice(k, 1);
    if (k === 0) {
      stopRing();
      showAlarm();
    }
  }

  alarmOk.addEventListener('click', ackAlarm);
  // 時間到的畫面點任何地方都算「知道了」（手髒時用手肘點）
  alarmEl.addEventListener('click', (e) => {
    if (!e.target.closest('#alarmOk')) ackAlarm();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !alarmEl.hidden) ackAlarm();
  });

  // ---------- 螢幕常亮 ----------
  // 有計時在跑時請瀏覽器不要讓螢幕變暗（支援的瀏覽器才有效，不支援就略過）。
  let wake = null;
  let wakeBusy = false;
  async function syncWakeLock() {
    if (!('wakeLock' in navigator) || wakeBusy) return;
    const anyRunning = RECIPES.some((r) => S(r).steps.some((s) => s.status === 'running'));
    // 語音開著時網頁必須在畫面上才聽得到，所以也讓螢幕保持亮著
    const need = (anyRunning || voiceOn) && document.visibilityState === 'visible';
    wakeBusy = true;
    try {
      if (need && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => {
          wake = null;
        });
      } else if (!need && wake) {
        await wake.release();
        wake = null;
      }
    } catch (e) {
      wake = null;
    } finally {
      wakeBusy = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    tick();
    syncWakeLock();
    if (document.visibilityState === 'visible') resumeVoice();
  });

  // ---------- 語音控制 ----------
  // 明確的指令（我要煮編號 0、步驟一完成、開啟時間…）直接說就執行；
  // 短指令（下一步、繼續、停）要先說喚醒詞「嘿大福」或「hi mr1」，8 秒內說指令，也可以一口氣說。
  // 用瀏覽器內建的語音辨識（Chrome / Safari），聲音會送到 Google / Apple 伺服器辨識。
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voiceBtn = document.getElementById('voiceBtn');
  const voiceLabel = document.getElementById('voiceLabel');
  const voiceBar = document.getElementById('voiceBar');
  const voiceStateEl = document.getElementById('voiceState');
  const voiceHeard = document.getElementById('voiceHeard');
  let rec = null;
  let voiceOn = false;
  let awakeUntil = 0;
  let restartTimer = 0;
  let restartDelay = 250;

  // ⚠ 「hi mr1」會被辨識成各種樣子：Hi MR1、hi mr one、嗨 MR 一、嘿 mister 1、Hi Mr.1…
  // 所以喚醒詞用寬鬆比對；「1」可省略，避免後半被聽漏就整句失效。
  const WAKE_EN = /(?:hi|hey|high|嗨|嘿|海|黑|害)\s*[,，、.。!！]?\s*(?:m\s*\.?\s*r|mister|密斯特|密司特|蜜絲特)\s*\.?\s*(?:1|one|won|wan|一|萬|王|玩|旺)?/i;
  // ⚠ iPhone 用中文辨識時常把英文的「hi mr1」整段丟掉，所以另外接受中文喚醒詞「嘿大福」
  // （大福常被聽成大夫、大幅、達福；只說「大福」也算）
  const WAKE_ZH = /(?:嘿|黑|嗨|hey|hi|欸|誒|喂)\s*[,，、]?\s*(?:大福|大夫|大幅|達福|大富)|大福/i;
  const WAKE = new RegExp(`${WAKE_EN.source}|${WAKE_ZH.source}`, 'i');
  const AWAKE_MS = 8000;

  // 數字：辨識結果可能是「0」「零」「十二」「1」「一」，都轉成數字
  const NUM = '\\d+|[零〇一二兩三四五六七八九十]+';
  const CN = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  function toNum(s) {
    if (/^\d+$/.test(s)) return Number(s);
    if (s.length === 1 && s in CN) return CN[s];
    const m = s.match(/^([一二兩三四五六七八九])?十([一二三四五六七八九])?$/);
    if (m) return (m[1] ? CN[m[1]] : 1) * 10 + (m[2] ? CN[m[2]] : 0);
    return NaN;
  }

  // ⚠ 「編號」常被聽成「邊號」「變號」，「步驟」常被聽成「步奏」「部驟」，所以一起比對
  const RE_RECIPE = new RegExp(`(?:編號|邊號|變號|編好|號碼)(${NUM})|(?:煮|做|打開|開)(?:第)?(${NUM})號`);
  const RE_STEP_DONE = new RegExp(`(?:步驟|步奏|部驟|步走|第)(${NUM})(?:步|個步驟)?(?:已經|已)?(?:完成|做完|好了|ok)|(?:完成|做完)(?:步驟|步奏|第)(${NUM})`, 'i');

  // strong：句子夠特定，平常聊天幾乎不會說到 → 不用喚醒詞也直接執行
  // 其他（下一步、繼續、停…）太短、容易誤觸 → 還是要先說喚醒詞
  function parseCommand(s) {
    s = s.replace(/[\s,，、.。!！?？]/g, '');
    if (!s) return null;
    // 「知道了」平常很常說，只有正在響鈴時才免喚醒詞
    if (/知道了|關鈴|關掉鈴|停止鈴|鈴聲/.test(s)) return { type: 'ack', strong: !alarmEl.hidden };
    let m = s.match(RE_RECIPE);
    if (m) return { type: 'open', n: toNum(m[1] || m[2]), strong: true };
    if (/(回|返回|回到).*(列表|首頁|食譜)|全部食譜/.test(s)) return { type: 'list', strong: /回到列表|回到首頁|返回列表|全部食譜/.test(s) };
    m = s.match(RE_STEP_DONE);
    if (m) return { type: 'done', n: toNum(m[1] || m[2]), strong: true };
    // 直接說菜名：「我要煮冷凍牛排」
    if (/煮|做|打開|開/.test(s)) {
      const r = RECIPES.find((x) => s.includes(x.title.replace(/\s/g, '')));
      if (r) return { type: 'open', n: RECIPES.indexOf(r), strong: true };
    }
    if (/(加|多)(一|1)分/.test(s)) return { type: 'plus', strong: /(加|多)(一|1)分鐘/.test(s) };
    if (/下一步|完成|做好了/.test(s)) return { type: 'next', strong: false };
    if (/繼續/.test(s)) return { type: 'resume', strong: /繼續(計時|時間)/.test(s) };
    if (/開啟|開始|啟動|打開|開計時|開時間/.test(s)) return { type: 'start', strong: /(開啟|開始|啟動|打開)(時間|計時)/.test(s) };
    if (/關閉|暫停|停止|關掉|停/.test(s)) return { type: 'stop', strong: /(關閉|暫停|停止|關掉)(時間|計時)/.test(s) };
    return null;
  }

  // 完成第 i 步，帶到下一個還沒完成的步驟；下一步有計時就直接開始
  function completeAndNext(r, i) {
    const t = S(r).steps[i];
    if (t.status === 'running' || t.status === 'paused' || t.status === 'finished') {
      // 提早做完：把這一步的計時收掉，不要之後又響
      const base = baseMs(r, i);
      Object.assign(t, { total: base, left: base, endAt: 0, status: 'idle', cue: 0 });
      dismissAlarmFor(r, i);
    }
    t.done = true;
    const st = S(r).steps;
    // 做完第 i 步代表前面也做完了；正在跑或暫停的計時不動（可能是同時進行的）
    for (let k = 0; k < i; k++) {
      if (!st[k].done && st[k].status === 'idle') {
        st[k].done = true;
        if (r === current) updateStep(k);
      }
    }
    commit(r, i);
    let next = -1;
    for (let k = i + 1; k < st.length; k++) {
      if (!st[k].done) {
        next = k;
        break;
      }
    }
    if (next === -1) return `✓ 完成：${r.steps[i].title}・全部完成，開動吧！`;
    if (r === current && ui[next]) ui[next].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const nt = r.steps[next];
    if (nt.seconds && st[next].status !== 'running') {
      start(r, next);
      return `✓ 完成步驟 ${i + 1}・▶ 開始 ${next + 1}. ${nt.title}`;
    }
    return `✓ 完成步驟 ${i + 1}・下一步：${next + 1}. ${nt.title}`;
  }

  function setVoiceState(state, text) {
    voiceBar.dataset.state = state;
    voiceStateEl.textContent =
      text || { listening: '聆聽中・直接說指令', awake: '我在聽，請說指令…', paused: '暫停聆聽（回到這個頁面會繼續）' }[state] || '';
  }

  const confirmTone = () => tone([1175, 1568], 0.1, 0.1, 'sine', 0.25);
  function report(msg, ok = true) {
    toast(msg);
    if (ok) confirmTone();
  }

  const curIdx = (r) => S(r).steps.findIndex((s) => !s.done);

  // 找計時：先找目前這道菜，找不到再找其他道菜；有好幾個就挑最快到的
  function findTimer(status) {
    const pick = (rs) => {
      let best = null;
      rs.forEach((r) =>
        S(r).steps.forEach((t, i) => {
          if (t.status !== status) return;
          const left = remaining(t);
          if (!best || left < best.left) best = { r, i, left };
        })
      );
      return best;
    };
    return (current && pick([current])) || pick(RECIPES);
  }

  function runCommand(cmd) {
    const name = (x) => x.r.steps[x.i].title;
    switch (cmd.type) {
      case 'open': {
        const r = RECIPES[cmd.n];
        if (!r) return report(`沒有編號 ${Number.isNaN(cmd.n) ? '' : cmd.n} 的食譜（目前是 0～${RECIPES.length - 1}）`, false);
        if (r !== current) location.hash = encodeURIComponent(r.id);
        return report(`📖 編號 ${cmd.n}：${r.title}`);
      }

      case 'list':
        if (current) location.hash = '';
        return report('回到食譜列表');

      case 'done': {
        if (!current) return report('先打開一道食譜', false);
        const i = cmd.n - 1; // 畫面上的步驟從 1 開始
        if (!(i >= 0 && i < current.steps.length)) return report(`這道菜只有 ${current.steps.length} 個步驟`, false);
        return report(completeAndNext(current, i));
      }

      case 'ack':
        if (!alarmEl.hidden) {
          ackAlarm();
          return report('已關掉提醒');
        }
        return report('現在沒有在響', false);

      case 'stop': {
        if (!alarmEl.hidden) {
          ackAlarm();
          return report('已關掉提醒');
        }
        const x = findTimer('running');
        if (!x) return report('沒有在跑的計時', false);
        pause(x.r, x.i);
        return report(`⏸ 暫停：${name(x)}`);
      }

      case 'resume': {
        const x = findTimer('paused');
        if (!x) return report('沒有暫停中的計時', false);
        start(x.r, x.i);
        return report(`▶ 繼續：${name(x)}`);
      }

      case 'start': {
        if (!current) return report('先打開一道食譜', false);
        const st = S(current).steps;
        const from = Math.max(0, curIdx(current));
        // 目前這一步有計時就用它；沒有就往後找第一個還沒開始的計時步驟
        let i = -1;
        for (let k = from; k < st.length; k++) {
          if (current.steps[k].seconds && !st[k].done && st[k].status !== 'running') {
            i = k;
            break;
          }
        }
        if (i === -1) {
          const x = findTimer('running');
          return report(x ? `已經在計時：${name(x)}` : '後面沒有要計時的步驟', false);
        }
        start(current, i);
        ui[i] && ui[i].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return report(`▶ 開始：${current.steps[i].title}`);
      }

      case 'plus': {
        const x = findTimer('running') || findTimer('paused') || (alarmQueue[0] && { r: alarmQueue[0].r, i: alarmQueue[0].i });
        if (!x) return report('沒有可以加時間的計時', false);
        addMinute(x.r, x.i);
        return report(`+1 分：${name(x)}`);
      }

      case 'next': {
        if (!current) return report('先打開一道食譜', false);
        const i = curIdx(current);
        if (i === -1) return report('已經全部完成了', false);
        return report(completeAndNext(current, i));
      }
    }
  }

  function handleSpeech(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    voiceHeard.textContent = '聽到：' + text;
    const now = Date.now();
    const m = text.match(WAKE);
    let rest = text;
    if (m) {
      awakeUntil = now + AWAKE_MS;
      rest = text.slice(m.index + m[0].length);
    }
    const cmd = parseCommand(rest);
    if (now > awakeUntil) {
      // 沒喊喚醒詞：只有夠特定的指令才執行，其他不理，避免聊天或電視聲誤觸
      if (!cmd || !cmd.strong) {
        if (cmd) voiceHeard.textContent = `聽到：${text}（這句要先說「嘿大福」）`;
        return;
      }
    }
    if (!cmd) {
      if (m && !rest.replace(/[\s,，、.。!！]/g, '')) {
        chime();
        setVoiceState('awake');
      } else {
        report('沒聽懂：' + rest.trim(), false);
      }
      return;
    }
    awakeUntil = 0;
    setVoiceState('listening');
    unlockAudio();
    runCommand(cmd);
  }

  function startRec() {
    clearTimeout(restartTimer);
    if (!voiceOn || !rec || document.visibilityState !== 'visible') return;
    try {
      rec.start();
    } catch (e) {
      /* 已經在聽（InvalidStateError）就不用管 */
    }
  }

  function startVoice() {
    if (!SR) return;
    unlockAudio();
    rec = new SR();
    rec.lang = 'zh-TW';
    rec.continuous = true;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      restartDelay = 250;
      for (let k = e.resultIndex; k < e.results.length; k++) {
        if (e.results[k].isFinal) handleSpeech(e.results[k][0].transcript);
      }
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        stopVoice();
        toast('沒有麥克風權限：請在瀏覽器設定允許這個網站使用麥克風');
      } else if (e.error === 'audio-capture') {
        stopVoice();
        toast('找不到麥克風');
      } else if (e.error === 'network') {
        restartDelay = 3000;
        setVoiceState('paused', '語音辨識需要網路，稍後重試…');
      }
      // no-speech、aborted：安靜太久或被打斷，onend 會自動重啟
    };
    rec.onstart = () => setVoiceState(awakeUntil > Date.now() ? 'awake' : 'listening');
    // ⚠ Chrome 安靜一陣子、iPhone Safari 不定時都會自己停止聆聽，所以結束就重新啟動
    rec.onend = () => {
      if (!voiceOn) return;
      if (document.visibilityState !== 'visible') return setVoiceState('paused');
      restartTimer = setTimeout(startRec, restartDelay);
    };
    voiceOn = true;
    document.body.classList.add('voice-on');
    voiceBtn.setAttribute('aria-pressed', 'true');
    voiceLabel.textContent = '語音開';
    voiceBar.hidden = false;
    voiceHeard.textContent = '';
    setVoiceState('listening', '啟動中…');
    startRec();
    syncWakeLock();
  }

  function stopVoice() {
    voiceOn = false;
    awakeUntil = 0;
    clearTimeout(restartTimer);
    if (rec) {
      rec.onend = null;
      try {
        rec.abort();
      } catch (e) {
        /* 忽略 */
      }
      rec = null;
    }
    document.body.classList.remove('voice-on');
    voiceBtn.setAttribute('aria-pressed', 'false');
    voiceLabel.textContent = '語音';
    voiceBar.hidden = true;
    syncWakeLock();
  }

  function resumeVoice() {
    if (voiceOn) startRec();
  }

  // 喚醒後 8 秒沒說指令就回到等待喚醒詞
  setInterval(() => {
    if (voiceOn && awakeUntil && Date.now() > awakeUntil) {
      awakeUntil = 0;
      setVoiceState('listening');
    }
  }, 500);

  if (!SR) {
    voiceBtn.disabled = true;
    voiceBtn.title = '這個瀏覽器不支援語音辨識，請用 Chrome 或 Safari';
  }
  voiceBtn.addEventListener('click', () => (voiceOn ? stopVoice() : startVoice()));

  // 給測試用：在主控台輸入 recipeTimerVoice.hear('hi mr one 開啟時間') 模擬說話
  window.recipeTimerVoice = { hear: handleSpeech };

  // ---------- 大按鈕模式 ----------
  // 廚房太吵、語音聽不懂時的備案：整個畫面分兩大塊，用手肘或指節點也點得到。
  const bigBtn = document.getElementById('bigBtn');
  const bigEl = document.getElementById('big');
  const barEl = document.querySelector('.bar');
  const $big = (id) => document.getElementById(id);
  const bigNext = $big('bigNext');
  const bigTimer = $big('bigTimer');
  let bigOn = false;
  try {
    bigOn = localStorage.getItem('recipe-timer:big') === '1';
  } catch (e) {
    bigOn = false;
  }
  let bigLast = 0; // 上次點擊時間：700ms 內的第二下不算，避免手肘連點
  let resetArmedUntil = 0; // 重置按過第一下後，在這個時間前再點一次才會真的重置

  const setText = (id, s) => {
    const n = $big(id);
    if (n.textContent !== s) n.textContent = s;
  };

  function setBig(on) {
    bigOn = on;
    try {
      localStorage.setItem('recipe-timer:big', on ? '1' : '0');
    } catch (e) {
      /* 忽略 */
    }
    if (on && !current) toast('打開一道食譜就會顯示大按鈕');
    updateBig();
  }

  function updateBig(now = Date.now()) {
    bigBtn.setAttribute('aria-pressed', String(bigOn));
    const show = bigOn && !!current;
    if (bigEl.hidden === show) bigEl.hidden = !show;
    document.body.classList.toggle('big-on', show);
    if (!show) return;
    bigEl.style.top = barEl.offsetHeight + 'px';

    const r = current;
    const st = S(r).steps;
    const i = st.findIndex((s) => !s.done);
    setText('bigTitle', `編號 ${RECIPES.indexOf(r)}・${r.title}`);

    const others = [];
    RECIPES.forEach((rr) =>
      S(rr).steps.forEach((t, k) => {
        if ((t.status === 'running' || t.status === 'paused') && !(rr === r && k === i)) {
          others.push(`${rr === r ? '' : rr.title + '・'}${rr.steps[k].title} ${fmt(remaining(t, now))}`);
        }
      })
    );
    setText('bigOthers', others.length ? '⏱ ' + others.join('、') : '');

    // 下半部在「沒有計時、而且是最後一步或全部完成」時改成重置按鈕
    const showReset = () => {
      const armed = now < resetArmedUntil;
      bigTimer.disabled = false;
      bigTimer.dataset.mode = armed ? 'reset-armed' : 'reset';
      bigTimer.dataset.status = 'idle';
      setText('bigDigits', '↺');
      setText('bigCue', armed ? '' : '計時和勾選都會清掉，回到步驟 1');
      setText('bigTimerLabel', armed ? '再點一次確認重置' : '點下半部：重新開始這道菜');
    };

    if (i === -1) {
      setText('bigStepNo', '全部完成');
      setText('bigStepTitle', '可以開動了！');
      setText('bigStepText', '');
      setText('bigNextLabel', '點上半部：回到食譜列表');
      showReset();
      return;
    }

    const step = r.steps[i];
    const t = st[i];
    setText('bigStepNo', `步驟 ${i + 1} / ${r.steps.length}${step.optional ? '・可省略' : ''}`);
    setText('bigStepTitle', step.title);
    setText('bigStepText', [scaleText(r, step.text), step.warn && '⚠ ' + scaleText(r, step.warn), step.check && '熟度：' + scaleText(r, step.check)].filter(Boolean).join('\n'));
    setText('bigNextLabel', '點上半部：✓ 完成，下一步');

    if (step.seconds) {
      bigTimer.disabled = false;
      bigTimer.dataset.mode = 'timer';
      bigTimer.dataset.status = t.status;
      setText('bigDigits', t.status === 'finished' ? '時間到' : fmt(remaining(t, now)));
      setText('bigCue', (ui[i] && ui[i].cueEl && !ui[i].cueEl.hidden && ui[i].cueEl.textContent) || (step.range ? `原食譜：${step.range}` : ''));
      setText('bigTimerLabel', { idle: '點下半部：▶ 開始計時', running: '點下半部：⏸ 暫停', paused: '點下半部：▶ 繼續', finished: '點下半部：▶ 再計一次' }[t.status]);
    } else if (i === st.length - 1) {
      showReset();
    } else {
      bigTimer.disabled = true;
      bigTimer.dataset.mode = 'none';
      bigTimer.dataset.status = 'idle';
      setText('bigDigits', '');
      setText('bigCue', '');
      setText('bigTimerLabel', '這一步不用計時');
    }
  }

  function bigTap(zone, fn) {
    const now = Date.now();
    if (now - bigLast < 700) return;
    bigLast = now;
    unlockAudio();
    fn();
    zone.classList.remove('flash');
    void zone.offsetWidth;
    zone.classList.add('flash');
  }

  bigNext.addEventListener('click', () =>
    bigTap(bigNext, () => {
      const r = current;
      if (!r) return;
      const i = S(r).steps.findIndex((s) => !s.done);
      if (i === -1) {
        location.hash = '';
        return;
      }
      toast(completeAndNext(r, i));
      confirmTone();
    })
  );

  bigTimer.addEventListener('click', () =>
    bigTap(bigTimer, () => {
      const r = current;
      if (!r) return;
      const mode = bigTimer.dataset.mode;
      if (mode === 'reset' || mode === 'reset-armed') {
        // 重置要點兩下：第一下只是「準備」，4 秒內再點一次才真的清掉，避免手肘誤觸
        if (Date.now() < resetArmedUntil) {
          resetArmedUntil = 0;
          resetRecipe(r);
          toast(`↺ 已重置「${r.title}」，從步驟 1 開始`);
          confirmTone();
        } else {
          resetArmedUntil = Date.now() + 4000;
          updateBig();
        }
        return;
      }
      const i = S(r).steps.findIndex((s) => !s.done);
      if (i === -1 || !r.steps[i].seconds) return;
      if (S(r).steps[i].status === 'running') pause(r, i);
      else start(r, i);
      confirmTone();
    })
  );

  bigBtn.addEventListener('click', () => setBig(!bigOn));
  window.addEventListener('resize', () => updateBig());

  // ---------- 自動更新 ----------
  // GitHub Pages 會讓瀏覽器暫存網頁約 10 分鐘（Safari 有時更久），推了新版手機還在跑舊版。
  // 所以打開時和回到頁面時去看 version.txt（不走暫存），版本不同就換新版：
  // - 沒在計時、語音沒開 → 直接重新載入（計時狀態存在 localStorage，不會掉）
  // - 正在計時或語音開著 → 只顯示「更新」按鈕，不打斷（重新載入後要再點一次才有聲音／語音）
  const updateBtn = document.getElementById('updateBtn');
  let latestVersion = '';
  let lastCheck = 0;

  function loadVersion(v) {
    try {
      sessionStorage.setItem('recipe-timer:reloaded-for', v);
    } catch (e) {
      /* 忽略 */
    }
    // 換一個網址（?v=新版本）讓瀏覽器一定去抓新的 index.html
    location.replace(`${location.pathname}?v=${encodeURIComponent(v)}${location.hash}`);
  }

  async function checkUpdate() {
    if (APP_VERSION === 'dev' || location.protocol === 'file:') return;
    const now = Date.now();
    if (now - lastCheck < 60 * 1000) return;
    lastCheck = now;
    let v = '';
    try {
      const res = await fetch(`version.txt?t=${now}`, { cache: 'no-store' });
      if (!res.ok) return;
      v = (await res.text()).trim();
    } catch (e) {
      return; // 沒網路就算了
    }
    if (!v || v === APP_VERSION) return;
    latestVersion = v;
    let tried = '';
    try {
      tried = sessionStorage.getItem('recipe-timer:reloaded-for') || '';
    } catch (e) {
      tried = '';
    }
    const busy = voiceOn || RECIPES.some((r) => S(r).steps.some((s) => s.status === 'running'));
    // 已經為這個版本重新載入過還是舊的（伺服器還沒更新完）→ 不要一直重載，改顯示按鈕
    if (!busy && tried !== v) return loadVersion(v);
    updateBtn.hidden = false;
  }

  updateBtn.addEventListener('click', () => {
    if (latestVersion) loadVersion(latestVersion);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkUpdate();
  });
  setInterval(checkUpdate, 5 * 60 * 1000);

  // ---------- 啟動 ----------
  RECIPES.forEach(S); // 先把每道菜的狀態讀進來，關頁期間到時的計時會在第一次 tick 時響
  window.addEventListener('hashchange', route);
  route();
  tick();
  syncWakeLock();
  setInterval(tick, 250);
  checkUpdate();
})();
