(() => {
  'use strict';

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
    syncWakeLock();
  }

  // ---------- 路由：#食譜id = 食譜頁，沒有 = 列表頁 ----------
  function route() {
    const id = decodeURIComponent(location.hash.slice(1));
    current = byId[id] || null;
    if (current) renderRecipe();
    else renderList();
    updateChrome();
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
    RECIPES.forEach((r) => {
      const li = el('li');
      const a = el('a', 'rcard');
      a.href = '#' + encodeURIComponent(r.id);
      if (r.tag) a.append(el('p', 'kicker', r.tag));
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

    const back = el('a', 'back', '← 全部食譜');
    back.href = '#';
    app.append(back);

    // 標題
    const hero = el('section', 'hero');
    if (r.tag) hero.append(el('p', 'kicker', r.tag));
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
      card.append(el('p', 'step-text', step.text));
      if (step.warn) card.append(el('p', 'tip warn', step.warn));
      if (step.check) card.append(el('p', 'tip check', '熟度：' + step.check));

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
      r.notes.forEach((n) => ul.append(el('li', '', n)));
      notes.append(ul);
      app.append(notes);
    }

    const foot = el('div', 'foot');
    const all = el('button', 'btn ghost', '這道菜全部重來');
    all.type = 'button';
    all.addEventListener('click', () => {
      if (!confirm(`「${r.title}」全部重來？計時和勾選都會清掉。`)) return;
      localStorage.removeItem(key(r));
      for (let k = alarmQueue.length - 1; k >= 0; k--) if (alarmQueue[k].r === r) alarmQueue.splice(k, 1);
      if (alarmQueue.length) showAlarm();
      else hideAlarm();
      states[r.id] = loadState(r);
      renderRecipe();
      updateChrome();
      syncWakeLock();
    });
    foot.append(all);
    app.append(foot);

    r.steps.forEach((_, i) => updateStep(i));
    updateCurrent();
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
    const need = anyRunning && document.visibilityState === 'visible';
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
  RECIPES.forEach(S); // 先把每道菜的狀態讀進來，關頁期間到時的計時會在第一次 tick 時響
  window.addEventListener('hashchange', route);
  route();
  tick();
  syncWakeLock();
  setInterval(tick, 250);
})();
