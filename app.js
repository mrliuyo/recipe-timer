(() => {
  'use strict';

  const RECIPES = window.RECIPES || [];
  const app = document.getElementById('app');
  const chipsEl = document.getElementById('chips');
  const alarmEl = document.getElementById('alarm');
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

  let recipe = null;
  let state = null;
  let ui = [];
  const alarmQueue = [];

  const key = () => 'recipe-timer:' + recipe.id;

  // ---------- 狀態 ----------
  // 計時的關鍵：跑的時候只存「結束時間 endAt」，畫面每次用 endAt - now 算剩多少。
  // 不要用 setInterval 每秒減 1：手機切到背景時 interval 會被節流，時間就會跑慢。
  function loadState() {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(key())) || {};
    } catch (e) {
      saved = {};
    }
    const savedSteps = Array.isArray(saved.steps) && saved.steps.length === recipe.steps.length ? saved.steps : [];
    return {
      checked: saved.checked || {},
      steps: recipe.steps.map((st, i) => {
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

  function save() {
    try {
      localStorage.setItem(key(), JSON.stringify(state));
    } catch (e) {
      /* 私密瀏覽可能存不了，不影響計時 */
    }
  }

  const remaining = (t, now = Date.now()) => (t.status === 'running' ? t.endAt - now : t.left);

  function start(i) {
    const t = state.steps[i];
    if (t.status === 'running') return;
    if (t.status === 'finished') {
      t.left = t.total = (recipe.steps[i].seconds || 0) * 1000;
      t.done = false;
      t.cue = 0;
    }
    t.endAt = Date.now() + t.left;
    t.status = 'running';
    commit(i);
  }

  function pause(i) {
    const t = state.steps[i];
    if (t.status !== 'running') return;
    t.left = Math.max(0, t.endAt - Date.now());
    t.status = 'paused';
    commit(i);
  }

  function reset(i) {
    const t = state.steps[i];
    const base = (recipe.steps[i].seconds || 0) * 1000;
    Object.assign(t, { total: base, left: base, endAt: 0, status: 'idle', done: false, cue: 0 });
    dismissAlarmFor(i);
    commit(i);
  }

  function addMinute(i) {
    const t = state.steps[i];
    const add = 60 * 1000;
    if (t.status === 'finished') {
      // 時間到了還沒好：直接再計 1 分鐘
      const cues = recipe.steps[i].cues || [];
      Object.assign(t, { total: add, left: add, endAt: Date.now() + add, status: 'running', done: false, cue: cues.length });
      dismissAlarmFor(i);
    } else if (t.status === 'running') {
      t.endAt += add;
      t.total += add;
    } else {
      t.left += add;
      t.total += add;
    }
    commit(i);
  }

  function finish(i) {
    const t = state.steps[i];
    Object.assign(t, { left: 0, endAt: 0, status: 'finished', done: true });
    commit(i);
    alarmQueue.push(i);
    showAlarm();
  }

  function toggleDone(i) {
    const t = state.steps[i];
    t.done = !t.done;
    commit(i);
    if (t.done) {
      const next = state.steps.findIndex((s) => !s.done);
      if (next > -1) ui[next].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function commit(i) {
    save();
    if (i != null) updateStep(i);
    updateCurrent();
    updateChrome();
    syncWakeLock();
  }

  // ---------- 畫面 ----------
  function render() {
    app.replaceChildren();
    ui = [];

    if (RECIPES.length > 1) {
      const nav = el('nav', 'recipes');
      nav.setAttribute('aria-label', '食譜');
      RECIPES.forEach((r) => {
        const a = el('a', r.id === recipe.id ? 'on' : '', r.title);
        a.href = '#' + encodeURIComponent(r.id);
        nav.append(a);
      });
      app.append(nav);
    }

    // 標題
    const hero = el('section', 'hero');
    if (recipe.tag) hero.append(el('p', 'kicker', recipe.tag));
    hero.append(el('h2', 'title', recipe.title));
    if (recipe.intro) hero.append(el('p', 'intro', recipe.intro));
    const timed = recipe.steps.filter((s) => s.seconds);
    const sum = timed.reduce((a, s) => a + s.seconds, 0);
    const meta = el('ul', 'meta');
    meta.append(el('li', '', `${recipe.steps.length} 個步驟`), el('li', '', `${timed.length} 個計時`), el('li', '', `計時合計 ${label(sum)}`));
    hero.append(meta);
    app.append(hero);

    // 材料
    const ing = el('details', 'panel');
    ing.open = true;
    ing.append(el('summary', '', '材料'));
    const list = el('ul', 'ingredients');
    recipe.ingredients.forEach((it, i) => {
      const li = el('li');
      const lab = el('label');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!state.checked[i];
      cb.addEventListener('change', () => {
        state.checked[i] = cb.checked;
        save();
      });
      const name = el('span', 'ing-name', it.name);
      if (it.note) name.append(el('small', '', `（${it.note}）`));
      lab.append(cb, name, el('span', 'ing-amt', it.amount));
      li.append(lab);
      list.append(li);
    });
    ing.append(list);
    app.append(ing);

    // 步驟
    const stepsSec = el('section', 'steps');
    stepsSec.append(el('h3', 'sec-title', '步驟'));
    const ol = el('ol', 'step-list');
    recipe.steps.forEach((st, i) => {
      const card = el('li', 'step');
      card.id = 'step-' + (i + 1);

      const head = el('div', 'step-head');
      const h4 = el('h4', 'step-title', st.title);
      if (st.optional) h4.append(el('span', 'opt', '可省略'));
      head.append(el('span', 'num', String(i + 1)), h4);
      if (st.seconds) {
        head.append(el('span', 'dur', st.range ? `${label(st.seconds)}（${st.range}）` : label(st.seconds)));
      }
      card.append(head);
      card.append(el('p', 'step-text', st.text));
      if (st.warn) card.append(el('p', 'tip warn', st.warn));
      if (st.check) card.append(el('p', 'tip check', '熟度：' + st.check));

      const refs = { card };
      if (st.seconds) {
        const timer = el('div', 'timer');
        const digits = el('div', 'digits');
        digits.setAttribute('role', 'timer');
        digits.setAttribute('aria-label', `${st.title}計時`);
        const bar = el('div', 'track');
        const fill = el('div', 'fill');
        bar.append(fill);
        const btns = el('div', 'btns');
        const main = el('button', 'btn primary');
        main.type = 'button';
        main.addEventListener('click', () => (state.steps[i].status === 'running' ? pause(i) : start(i)));
        const plus = el('button', 'btn', '+1 分');
        plus.type = 'button';
        plus.addEventListener('click', () => addMinute(i));
        const rst = el('button', 'btn ghost', '重設');
        rst.type = 'button';
        rst.addEventListener('click', () => reset(i));
        btns.append(main, plus, rst);
        const cueEl = el('p', 'cue');
        cueEl.hidden = !st.cues;
        timer.append(digits, cueEl, bar, btns);
        card.append(timer);
        Object.assign(refs, { digits, fill, main, rst, cueEl });
      }

      const doneBtn = el('button', 'btn done-btn');
      doneBtn.type = 'button';
      doneBtn.addEventListener('click', () => toggleDone(i));
      card.append(doneBtn);
      refs.doneBtn = doneBtn;

      ui.push(refs);
      ol.append(card);
    });
    stepsSec.append(ol);
    app.append(stepsSec);

    // 備註
    if (recipe.notes && recipe.notes.length) {
      const notes = el('details', 'panel');
      notes.open = true;
      notes.append(el('summary', '', '備註'));
      const ul = el('ul', 'notes');
      recipe.notes.forEach((n) => ul.append(el('li', '', n)));
      notes.append(ul);
      app.append(notes);
    }

    const foot = el('div', 'foot');
    const all = el('button', 'btn ghost', '全部重來');
    all.type = 'button';
    all.addEventListener('click', () => {
      if (!confirm('全部重來？計時和勾選都會清掉。')) return;
      localStorage.removeItem(key());
      alarmQueue.length = 0;
      hideAlarm();
      state = loadState();
      render();
    });
    foot.append(all);
    app.append(foot);

    recipe.steps.forEach((_, i) => updateStep(i));
    updateCurrent();
    updateChrome();
  }

  function updateStep(i, now = Date.now()) {
    const t = state.steps[i];
    const r = ui[i];
    if (!r) return;
    r.card.classList.toggle('is-done', t.done);
    r.card.dataset.status = t.status;
    r.doneBtn.textContent = t.done ? '✓ 已完成（再按取消）' : '完成這一步';
    r.doneBtn.setAttribute('aria-pressed', String(t.done));
    if (!r.digits) return;
    const left = remaining(t, now);
    r.digits.textContent = t.status === 'finished' ? '時間到' : fmt(left);
    const pct = t.total ? Math.min(100, Math.max(0, (1 - left / t.total) * 100)) : 0;
    r.fill.style.width = (t.status === 'finished' ? 100 : pct) + '%';
    r.main.textContent = { idle: '開始', running: '暫停', paused: '繼續', finished: '再計一次' }[t.status];

    const cues = recipe.steps[i].cues;
    if (cues) {
      const next = cues[t.cue];
      const last = cues[t.cue - 1];
      if (t.status === 'idle') {
        r.cueEl.textContent = `途中會短響提醒 ${cues.length} 次`;
      } else if (t.status === 'finished' || !next) {
        r.cueEl.textContent = last ? `現在：${last.say}` : '';
      } else {
        const elapsed = t.total - left;
        const now = last ? `現在：${last.say} · ` : '';
        r.cueEl.textContent = `${now}下次「${next.say}」還有 ${fmt(next.at * 1000 - elapsed)}`;
      }
    }
  }

  function updateCurrent() {
    const cur = state.steps.findIndex((s) => !s.done);
    ui.forEach((r, i) => r.card.classList.toggle('is-current', i === cur));
  }

  // 上方的進行中計時 + 分頁標題
  function updateChrome(now = Date.now()) {
    const active = state.steps
      .map((t, i) => ({ t, i, left: remaining(t, now) }))
      .filter((x) => x.t.status === 'running' || x.t.status === 'paused' || (x.t.status === 'finished' && alarmQueue.includes(x.i)));

    chipsEl.replaceChildren();
    active.forEach(({ t, i, left }) => {
      const chip = el('button', 'chip ' + t.status);
      chip.type = 'button';
      chip.append(el('span', 'chip-name', recipe.steps[i].title), el('span', 'chip-time', t.status === 'finished' ? '時間到' : fmt(left)));
      chip.addEventListener('click', () => ui[i].card.scrollIntoView({ behavior: 'smooth', block: 'center' }));
      chipsEl.append(chip);
    });

    const running = active.filter((x) => x.t.status === 'running').sort((a, b) => a.left - b.left);
    document.title = running.length ? `${fmt(running[0].left)} ${recipe.steps[running[0].i].title} · 食譜計時器` : `${recipe.title} · 食譜計時器`;
  }

  function tick() {
    if (!state) return;
    const now = Date.now();
    state.steps.forEach((t, i) => {
      if (t.status === 'running') {
        checkCues(i, now);
        if (t.endAt - now <= 0) finish(i);
        else updateStep(i, now);
      }
    });
    updateChrome(now);
  }

  // 途中提醒：跨過一個或多個提醒點時只響一次，顯示最新那一個
  function checkCues(i, now) {
    const cues = recipe.steps[i].cues;
    const t = state.steps[i];
    if (!cues || t.cue >= cues.length) return;
    const elapsed = t.total - (t.endAt - now);
    let hit = null;
    while (t.cue < cues.length && elapsed >= cues[t.cue].at * 1000) {
      hit = cues[t.cue];
      t.cue++;
    }
    if (!hit) return;
    save();
    if (t.endAt - now <= 0) return; // 同時也結束了，交給時間到的提醒
    chime();
    toast(`${recipe.steps[i].title}：${hit.say}`);
    const card = ui[i].card;
    card.classList.remove('cue-hit');
    void card.offsetWidth; // 重新觸發動畫
    card.classList.add('cue-hit');
  }

  let toastTimer = 0;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 4000);
  }

  // ---------- 響鈴 ----------
  // 瀏覽器規定聲音要在使用者點過畫面後才能播，所以第一次點擊時先把 AudioContext 叫醒。
  let actx = null;
  function unlockAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!actx && AC) actx = new AC();
    if (actx && actx.state === 'suspended') actx.resume();
  }
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio);

  function beep() {
    if (!actx) return;
    const t0 = actx.currentTime;
    [0, 0.22, 0.44].forEach((d) => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = 'sine';
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(0.35, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.18);
      o.connect(g).connect(actx.destination);
      o.start(t0 + d);
      o.stop(t0 + d + 0.2);
    });
  }

  // 途中提醒用的短音：兩聲高音，跟時間到的三聲區分
  function chime() {
    if (navigator.vibrate && navigator.userActivation && navigator.userActivation.hasBeenActive) navigator.vibrate(200);
    if (!actx) return;
    const t0 = actx.currentTime;
    [0, 0.16].forEach((d, k) => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = 'triangle';
      o.frequency.value = k ? 1320 : 990;
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(0.3, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.14);
      o.connect(g).connect(actx.destination);
      o.start(t0 + d);
      o.stop(t0 + d + 0.16);
    });
  }

  let ringTimer = 0;
  let ringStop = 0;
  function ring() {
    beep();
    // 使用者還沒點過頁面時，瀏覽器會擋震動並在主控台報錯，所以先檢查
    if (navigator.vibrate && navigator.userActivation && navigator.userActivation.hasBeenActive) navigator.vibrate([300, 150, 300]);
  }

  function showAlarm() {
    if (!alarmQueue.length) return hideAlarm();
    const i = alarmQueue[0];
    alarmTitle.textContent = `「${recipe.steps[i].title}」時間到`;
    const next = recipe.steps[i + 1];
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
    if (!ringTimer) return; // 沒在響就不要呼叫 vibrate，否則頁面剛載入時瀏覽器會報錯
    clearInterval(ringTimer);
    clearTimeout(ringStop);
    ringTimer = 0;
    if (navigator.vibrate) navigator.vibrate(0);
  }

  function hideAlarm() {
    stopRing();
    alarmEl.hidden = true;
  }

  function ackAlarm() {
    const i = alarmQueue.shift();
    stopRing();
    if (alarmQueue.length) showAlarm();
    else hideAlarm();
    if (i != null) {
      updateChrome();
      const next = state.steps.findIndex((s) => !s.done);
      if (next > -1) ui[next].card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function dismissAlarmFor(i) {
    const k = alarmQueue.indexOf(i);
    if (k === -1) return;
    alarmQueue.splice(k, 1);
    if (k === 0) {
      stopRing();
      showAlarm();
    }
  }

  alarmOk.addEventListener('click', ackAlarm);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !alarmEl.hidden) ackAlarm();
  });

  // ---------- 螢幕常亮 ----------
  // 有計時在跑時請瀏覽器不要讓螢幕變暗（支援的瀏覽器才有效，不支援就略過）。
  let wake = null;
  let wakeBusy = false;
  async function syncWakeLock() {
    if (!('wakeLock' in navigator) || wakeBusy) return;
    const need = state.steps.some((s) => s.status === 'running') && document.visibilityState === 'visible';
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
  });

  // ---------- 啟動 ----------
  function open() {
    const id = decodeURIComponent(location.hash.slice(1));
    recipe = RECIPES.find((r) => r.id === id) || RECIPES[0];
    if (!recipe) {
      app.textContent = '還沒有食譜，請在 recipes.js 加一道。';
      return;
    }
    alarmQueue.length = 0;
    hideAlarm();
    state = loadState();
    render();
    tick(); // 關掉頁面期間時間到的，打開時馬上響
    syncWakeLock();
  }

  window.addEventListener('hashchange', open);
  setInterval(tick, 250);
  open();
})();
