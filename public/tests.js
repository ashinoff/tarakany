// «Развитие» — раздел «Тестирование» и его страницы в админке. Страницы регистрируются в
// window.RazvitiePages, оболочка (shell.js) вызывает их как свои: page(box, хвост адреса).
//   #/tests/dash                 — мой уровень: кольцо, направления (полосы + «паутинка»), прогресс, назначенное
//   #/tests/list[/run/ID]        — тесты (назначенные по должности и все) и прохождение
//   #/tests/mine[/attempt/ID]    — история и разбор попытки
//   #/admin/tests[/edit/ID|new]  — тесты: загрузка из Excel/Word, редактор, должности
//   #/admin/results, #/admin/positions
(function () {
  'use strict';

  const R = window.Razvitie;
  const { api, esc, fmtDate } = R;
  const $ = (id) => document.getElementById(id);
  const fail = (box, e) => { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; };
  const pct = (v) => (v == null ? '—' : `${String(Math.round(v * 10) / 10).replace('.', ',')}%`);
  const mins = (s) => (s == null ? '—' : s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${String(s % 60).padStart(2, '0')} с`);
  const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return `${n} ${m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c}`; };
  const LEVELS = [
    { min: 95, name: 'Эксперт', color: '#7a3cff' }, { min: 80, name: 'Продвинутый', color: '#1f9d63' },
    { min: 60, name: 'Уверенный', color: '#3346c4' }, { min: 40, name: 'Базовый', color: '#e2711d' }, { min: 0, name: 'Начальный', color: '#d23f3a' },
  ];
  const levelOf = (p) => LEVELS.find((l) => p >= l.min);
  const MANAGE = () => (location.hash.startsWith('#/tests/') ? '#/tests/manage' : '#/admin/tests');
  const RESULTS = () => (location.hash.startsWith('#/tests/') ? '#/tests/results' : '#/admin/results');

  // ---------- Графики (SVG, без библиотек) ----------
  function ring(percent, { size = 168, stroke = 16, color, label = '' } = {}) {
    const r = (size - stroke) / 2, c = 2 * Math.PI * r;
    const p = percent == null ? 0 : Math.max(0, Math.min(100, percent));
    const col = color || (percent == null ? '#c9cde6' : levelOf(p).color);
    return `<svg class="ring" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${percent == null ? 'Нет данных' : pct(percent)}">
      <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="rgba(255,255,255,.22)" stroke-width="${stroke}"/>
      <circle class="ring__val" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${col}" stroke-width="${stroke}" stroke-linecap="round"
        stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p / 100)}" transform="rotate(-90 ${size / 2} ${size / 2})" style="--c:${c}"/>
      <text x="50%" y="${label ? '47%' : '53%'}" text-anchor="middle" class="ring__num">${percent == null ? '—' : Math.round(p)}<tspan class="ring__pc">${percent == null ? '' : '%'}</tspan></text>
      ${label ? `<text x="50%" y="66%" text-anchor="middle" class="ring__label">${esc(label)}</text>` : ''}</svg>`;
  }

  // «Паутинка» знаний: по осям — направления, площадь — уровень
  function radar(topics) {
    const n = topics.length, S = 330, cx = S / 2, cy = S / 2 + 6, R0 = 138;
    const pt = (i, v) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / n; return [cx + Math.cos(a) * R0 * v, cy + Math.sin(a) * R0 * v]; };
    const poly = (v) => topics.map((_, i) => pt(i, v).join(',')).join(' ');
    const grid = [0.25, 0.5, 0.75, 1].map((v) => `<polygon points="${poly(v)}" class="radar__grid"/>`).join('');
    const axes = topics.map((_, i) => { const [x, y] = pt(i, 1); return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" class="radar__axis"/>`; }).join('');
    const shape = topics.map((t, i) => pt(i, Math.max(0.03, t.percent / 100)).join(',')).join(' ');
    const dots = topics.map((t, i) => { const [x, y] = pt(i, Math.max(0.03, t.percent / 100)); return `<circle cx="${x}" cy="${y}" r="5" fill="${t.level.color}" stroke="#fff" stroke-width="2"><title>${esc(t.topic)}: ${t.percent}%</title></circle>`; }).join('');
    const labels = topics.map((t, i) => {
      const [x, y] = pt(i, 1.2);
      const anchor = Math.abs(x - cx) < 8 ? 'middle' : x > cx ? 'start' : 'end';
      // перенос по словам, строка до ~13 знаков
      const lines = t.topic.split(' ').reduce((acc, w) => { const l = acc[acc.length - 1]; if (l && (l + ' ' + w).length <= 13) acc[acc.length - 1] = `${l} ${w}`; else acc.push(w); return acc; }, []);
      return `<text x="${x}" y="${y - (lines.length - 1) * 7}" text-anchor="${anchor}" class="radar__label">${lines.map((l, k) => `<tspan x="${x}" dy="${k ? 14 : 0}">${esc(l)}</tspan>`).join('')}</text>`;
    }).join('');
    return `<svg class="radar" viewBox="-112 -16 ${S + 224} ${S + 34}" role="img" aria-label="Знания по направлениям">${grid}${axes}
      <polygon points="${shape}" class="radar__shape"/>${dots}${labels}</svg>`;
  }

  // Прогресс: каждая попытка — точка (зелёная — сдал), линии уровней 40/60/80
  function timeline(points) {
    const W = 640, H = 220, L = 38, Rr = 14, T = 14, B = 30;
    const n = points.length;
    const x = (i) => (n === 1 ? (L + W - Rr) / 2 : L + (i * (W - L - Rr)) / (n - 1));
    const y = (v) => T + (1 - v / 100) * (H - T - B);
    const grid = [0, 40, 60, 80, 100].map((v) => `<line x1="${L}" x2="${W - Rr}" y1="${y(v)}" y2="${y(v)}" class="tl__grid"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" class="tl__axis">${v}</text>`).join('');
    const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.percent)}`).join(' ');
    const area = n > 1 ? `<path d="${path} L${x(n - 1)},${y(0)} L${x(0)},${y(0)} Z" class="tl__area"/>` : '';
    const dots = points.map((p, i) => `<a href="#/tests/mine/attempt/${p.id}"><circle cx="${x(i)}" cy="${y(p.percent)}" r="6" class="${p.passed ? 'tl__ok' : 'tl__no'}"><title>${esc(p.title)} — ${pct(p.percent)}, ${fmtDate(p.at)}</title></circle></a>`).join('');
    const ticks = points.map((p, i) => (n <= 8 || i % Math.ceil(n / 8) === 0 || i === n - 1)
      ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" class="tl__axis">${new Date(p.at).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}</text>` : '').join('');
    return `<svg class="tl" viewBox="0 0 ${W} ${H}" role="img" aria-label="Результаты попыток по времени">${grid}${area}<path d="${path}" class="tl__line"/>${dots}${ticks}</svg>`;
  }

  const bars = (topics) => `<div class="tbars">${topics.map((t) => `<div class="tbar">
      <div class="tbar__head"><b>${esc(t.topic)}</b><span class="lvl" style="--lvl:${t.level.color}">${t.level.name}</span><span class="tbar__pc">${t.percent}%</span></div>
      <div class="tbar__track"><i style="width:${Math.max(2, t.percent)}%;--lvl:${t.level.color}"></i></div>
      <div class="muted small">${t.right} из ${t.total} верно</div></div>`).join('')}</div>`;
  const legend = () => `<div class="legend">${LEVELS.slice().reverse().map((l) => `<span class="lvl" style="--lvl:${l.color}">${l.name}${l.min ? ` от ${l.min}%` : ''}</span>`).join('')}</div>`;

  // ---------- Мой уровень ----------
  async function dashboard(box) {
    let d;
    try { d = await api('/api/tests/dashboard'); } catch (e) { return fail(box, e); }
    const s = d.stats;
    const hero = `<section class="hero-lvl">
        <div class="hero-lvl__ring">${ring(d.overall, { label: d.level ? d.level.name : 'нет данных' })}</div>
        <div class="hero-lvl__text">
          <span class="hero-lvl__kicker">Общий уровень знаний</span>
          <h2>${d.level ? esc(d.level.name) : 'Пока не измерен'}</h2>
          <p>${d.position ? `Должность: <b>${esc(d.position.name)}</b>` : 'Должность пока не назначена — администратор назначит. Проходить можно любые тесты.'}</p>
          <div class="hero-lvl__stats">
            <span><b>${s.passedTests}</b>сдано тестов</span><span><b>${s.attempts}</b>попыток</span>
            <span><b>${pct(s.best)}</b>лучший</span><span><b>${s.avgMinutes == null ? '—' : String(s.avgMinutes).replace('.', ',')}</b>мин в среднем</span>
          </div>
        </div></section>`;
    if (!s.attempts) {
      box.innerHTML = `${hero}<section class="block tblock tblock--2 empty-lvl"><h2 class="block__title">С чего начать</h2>
        <p>Пройди первый тест — здесь появятся уровень знаний по направлениям, «паутинка» сильных и слабых сторон и график прогресса.</p>
        <a class="btn btn--primary" href="#/tests/list">К тестам</a></section>${assignedBlock(d.assigned)}`;
      return;
    }
    box.innerHTML = `${hero}
      <div class="tgrid">
        <section class="block tblock tblock--1"><h2 class="block__title">Уровень по направлениям</h2>${bars(d.topics)}${legend()}</section>
        <section class="block tblock tblock--2 tblock--center"><h2 class="block__title">Сильные и слабые стороны</h2>
          ${d.topics.length >= 3 ? radar(d.topics) : '<p class="muted">«Паутинка» появится, когда наберётся хотя бы три направления.</p>'}</section>
      </div>
      <section class="block tblock tblock--3"><h2 class="block__title">Прогресс по попыткам</h2>${timeline(d.timeline)}
        <p class="muted small">Точка — попытка (зелёная — тест сдан). Нажми на точку — откроется разбор.</p></section>
      ${assignedBlock(d.assigned)}`;
  }
  const assignedBlock = (list) => (list.length ? `<section class="block tblock tblock--4"><h2 class="block__title">Назначено по должности</h2>
      <div class="assigned">${list.map((t) => `<a class="assigned__item" href="#/tests/list/run/${t.id}">
        <span class="assigned__title">${esc(t.title)}</span>
        <span class="tag ${t.passed ? 'tag--ok' : t.attempts ? 'tag--warn' : 'tag--new'}">${t.passed ? `сдан · ${pct(t.best)}` : t.attempts ? `не сдан · ${pct(t.best)}` : 'не начат'}</span></a>`).join('')}</div></section>` : '');

  // ---------- Тесты ----------
  async function list(box, rest) {
    if (rest[0] === 'run' && rest[1]) return runner(box, +rest[1]);
    let d;
    try { d = await api('/api/tests'); } catch (e) { return fail(box, e); }
    const card = (t) => `<article class="tcard${t.assigned ? ' tcard--assigned' : ''}">
        <div class="tcard__top">${t.assigned ? '<span class="tag tag--assigned">назначен вам</span>' : ''}${t.passed ? `<span class="tag tag--ok">сдан · ${pct(t.best)}</span>` : t.attempts ? `<span class="tag tag--warn">лучший ${pct(t.best)}</span>` : ''}</div>
        <h3>${esc(t.title)}</h3>
        ${t.description ? `<p class="tcard__about">${esc(t.description)}</p>` : ''}
        <div class="tcard__meta"><span>${plural(t.questions, 'вопрос', 'вопроса', 'вопросов')}</span><span>${t.timeLimitMin ? `${t.timeLimitMin} мин` : 'без ограничения времени'}</span><span>проходной ${t.passPercent}%</span></div>
        <div class="tcard__foot"><span class="muted small">${t.attempts ? `${plural(t.attempts, 'попытка', 'попытки', 'попыток')}${t.lastAt ? ` · ${fmtDate(t.lastAt)}` : ''}` : 'ещё не проходил'}</span>
          <a class="btn btn--primary" href="#/tests/list/run/${t.id}">${t.openAttempt ? 'Продолжить' : t.attempts ? 'Пройти ещё раз' : 'Начать'}</a></div></article>`;
    const mine = d.tests.filter((t) => t.assigned), other = d.tests.filter((t) => !t.assigned);
    const me = R.me();
    box.innerHTML = (me && me.isAdmin ? `<section class="block tblock tblock--admin"><h2 class="block__title">Для администратора</h2>
        <p>Создай тест вручную или загрузи готовый: Excel по шаблону или Word (вопросы «1. …», варианты, «Правильный ответ: …»). После загрузки тест открывается в редакторе — там правятся вопросы и ответы, назначаются должности и включается публикация.</p>
        <div class="toolbar toolbar--flat"><a class="btn btn--primary" href="#/tests/manage/edit/new">Создать тест</a><button type="button" class="btn btn--ghost" id="aImport">Загрузить тест</button>
          <button type="button" class="btn btn--ghost" id="aTemplate">Скачать шаблон Excel</button><a class="btn btn--ghost" href="#/tests/manage">Все тесты и черновики</a><span class="error" id="aErr"></span></div></section>` : '') + (!d.tests.length ? '<section class="block tblock tblock--2"><h2 class="block__title">Тестов пока нет</h2><p>Администратор ещё не опубликовал ни одного теста.</p></section>' : '')
      + (!d.position && d.tests.length ? '<p class="note">Должность пока не назначена — назначенные тесты появятся, когда администратор её укажет. Проходить можно любые тесты.</p>' : '')
      + (mine.length ? `<h2 class="sect">Назначены вам${d.position ? ` — ${esc(d.position.name)}` : ''}</h2><div class="tcards">${mine.map(card).join('')}</div>` : '')
      + (other.length ? `<h2 class="sect">${mine.length ? 'Другие тесты' : 'Все тесты'}</h2><div class="tcards">${other.map(card).join('')}</div>` : '');
    if (me && me.isAdmin) {
      const err = (e) => { $('aErr').textContent = e.message; };
      $('aTemplate').addEventListener('click', () => R.download('/api/admin/tests-template').catch(err));
      $('aImport').addEventListener('click', async () => {
        const b = $('aImport'); b.disabled = true; b.textContent = 'Загружаем…';
        try { const r = await importFile(); if (r) { importNote = r; location.hash = `#/tests/manage/edit/${r.id}`; return; } } catch (e) { err(e); }
        b.disabled = false; b.textContent = 'Загрузить тест';
      });
    }
  }

  // ---------- Прохождение ----------
  let runTimer = null;
  window.addEventListener('hashchange', () => { clearInterval(runTimer); runTimer = null; });

  async function runner(box, testId) {
    let a;
    try { a = await api(`/api/tests/${testId}/start`, { method: 'POST' }); } catch (e) { return fail(box, e); }
    const answers = { ...(a.answers || {}) };
    const qs = a.questions;
    let cur = Math.max(0, qs.findIndex((q) => !answers[q.id]));
    let confirmFinish = false, finishing = false, saveT = null;
    const skew = new Date(a.serverNow).getTime() - Date.now();   // часы сервера и браузера могут расходиться
    const deadline = a.deadline ? new Date(a.deadline).getTime() : null;
    const answered = () => qs.filter((q) => answers[q.id] && answers[q.id].length).length;

    const save = () => { clearTimeout(saveT); saveT = setTimeout(() => api(`/api/attempts/${a.id}/answers`, { body: { answers } }).catch(() => {}), 700); };
    async function finish() {
      if (finishing) return;
      finishing = true; clearInterval(runTimer); clearTimeout(saveT);
      const btn = $('runFinish'); if (btn) { btn.disabled = true; btn.textContent = 'Считаем…'; }
      try { const res = await api(`/api/attempts/${a.id}/finish`, { body: { answers } }); location.hash = `#/tests/mine/attempt/${res.id}`; }
      catch (e) { finishing = false; if (btn) { btn.disabled = false; btn.textContent = 'Завершить'; } R.alertInline(btn || box, e.message); const er = $('runErr'); if (er) er.textContent = e.message; }
    }
    function tick() {
      const el = $('runTime');
      if (!el || !deadline) return;
      const left = Math.max(0, Math.round((deadline - (Date.now() + skew)) / 1000));
      el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      el.parentElement.classList.toggle('is-hot', left <= 60);
      if (!left) finish();
    }
    function pick(k) {
      const q = qs[cur];
      const set = new Set(answers[q.id] || []);
      if (q.multi) { set.has(k) ? set.delete(k) : set.add(k); } else { set.clear(); set.add(k); }
      answers[q.id] = [...set].sort((x, y) => x - y);
      if (!answers[q.id].length) delete answers[q.id];
      confirmFinish = false;
      save(); draw();
    }
    function draw() {
      const q = qs[cur];
      const chosen = new Set(answers[q.id] || []);
      const done = answered();
      box.innerHTML = `<div class="run">
        <div class="run__bar">
          <div class="run__title"><b>${esc(a.title)}</b><span class="muted small">Вопрос ${cur + 1} из ${qs.length} · отвечено ${done}</span></div>
          ${deadline ? `<span class="run__time" title="Осталось времени"><i aria-hidden="true">${clock}</i><b id="runTime">—</b></span>` : ''}
          <button type="button" class="btn ${confirmFinish ? 'btn--danger' : 'btn--primary'}" id="runFinish">${confirmFinish ? `Без ответа ${qs.length - done} — всё равно завершить?` : 'Завершить'}</button>
        </div>
        <div class="run__progress"><i style="width:${(done / qs.length) * 100}%"></i></div>
        <nav class="run__nav" aria-label="Вопросы">${qs.map((x, i) => `<button type="button" class="qdot${i === cur ? ' is-cur' : ''}${answers[x.id] ? ' is-done' : ''}" data-go="${i}" aria-label="Вопрос ${i + 1}">${i + 1}</button>`).join('')}</nav>
        <section class="qcard">
          <div class="qcard__head"><span class="qcard__num">${cur + 1}</span><span class="tag tag--topic">${esc(q.topic)}</span>${q.multi ? '<span class="tag tag--warn">несколько верных ответов</span>' : ''}</div>
          <h2 class="qcard__text">${esc(q.text)}</h2>
          <div class="opts" role="${q.multi ? 'group' : 'radiogroup'}">${q.options.map((o, k) => `<button type="button" class="opt${chosen.has(k) ? ' is-on' : ''}${q.multi ? ' opt--multi' : ''}" data-opt="${k}" role="${q.multi ? 'checkbox' : 'radio'}" aria-checked="${chosen.has(k)}">
              <span class="opt__mark">${q.multi ? '' : String.fromCharCode(1040 + k)}</span><span class="opt__text">${esc(o)}</span></button>`).join('')}</div>
          <div class="qcard__foot">
            <button type="button" class="btn btn--ghost" id="runPrev"${cur ? '' : ' disabled'}>← Назад</button>
            <span class="muted small hide-sm">Клавиши: 1–${q.options.length} — ответ, ← → — вопросы</span>
            ${cur < qs.length - 1 ? '<button type="button" class="btn btn--primary" id="runNext">Дальше →</button>' : '<button type="button" class="btn btn--primary" id="runLast">Завершить тест</button>'}
          </div>
          <p class="error" id="runErr"></p>
        </section></div>`;
      box.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => { cur = +b.dataset.go; draw(); }));
      box.querySelectorAll('[data-opt]').forEach((b) => b.addEventListener('click', () => pick(+b.dataset.opt)));
      $('runPrev').addEventListener('click', () => { if (cur) { cur -= 1; draw(); } });
      const next = $('runNext'); if (next) next.addEventListener('click', () => { cur += 1; draw(); });
      const last = $('runLast'); if (last) last.addEventListener('click', () => $('runFinish').click());
      $('runFinish').addEventListener('click', () => {
        if (answered() < qs.length && !confirmFinish) { confirmFinish = true; draw(); return; }
        finish();
      });
      tick();
    }
    const onKey = (e) => {
      if (!document.body.contains(box) || !$('runFinish') || e.target.closest('input, textarea, select')) return;
      if (e.key === 'ArrowRight' && cur < qs.length - 1) { cur += 1; draw(); }
      else if (e.key === 'ArrowLeft' && cur) { cur -= 1; draw(); }
      else if (/^[1-6]$/.test(e.key) && +e.key <= qs[cur].options.length) pick(+e.key - 1);
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', () => document.removeEventListener('keydown', onKey), { once: true });
    if (deadline) runTimer = setInterval(tick, 1000);
    draw();
  }
  const clock = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 3h6"/></svg>';

  // ---------- Результат и разбор ----------
  async function attemptView(box, id) {
    let r;
    try { r = await api(`/api/attempts/${id}`); } catch (e) { return fail(box, e); }
    let onlyWrong = false;
    const draw = () => {
      const wrong = r.review.filter((q) => !q.ok).length;
      const items = r.review.filter((q) => !onlyWrong || !q.ok);
      box.innerHTML = `<section class="result ${r.passed ? 'result--ok' : 'result--no'}">
          <div>${ring(r.percent, { label: r.level.name })}</div>
          <div class="result__text">
            <span class="tag ${r.passed ? 'tag--ok' : 'tag--bad'}">${r.passed ? 'Тест сдан' : 'Тест не сдан'}</span>
            <h2>${esc(r.title)}</h2>
            <p>Верно <b>${r.right} из ${r.total}</b> · проходной балл ${r.passPercent}% · время ${mins(r.durationS)} · ${fmtDate(r.finishedAt)}</p>
            <div class="result__actions">${r.testId ? `<a class="btn btn--primary" href="#/tests/list/run/${r.testId}">Пройти ещё раз</a>` : ''}<a class="btn btn--ghost" href="#/tests/dash">Мой уровень</a><a class="btn btn--ghost" href="#/tests/mine">Вся история</a></div>
          </div></section>
        ${r.topics.length ? `<section class="block tblock tblock--1"><h2 class="block__title">По направлениям</h2>${bars(r.topics.map((t) => ({ ...t, level: levelOf(t.percent) })))}</section>` : ''}
        <section class="block tblock tblock--4"><div class="review__head"><h2 class="block__title">Разбор ответов</h2>
          ${wrong ? `<button type="button" class="btn ${onlyWrong ? 'btn--primary' : 'btn--ghost'} small-btn" id="onlyWrong">${onlyWrong ? 'Показать все' : `Только ошибки (${wrong})`}</button>` : '<span class="tag tag--ok">без ошибок</span>'}</div>
          ${r.showAnswers ? '' : '<p class="muted">Правильные ответы в этом тесте не показываются — видно только, где ошибка.</p>'}
          <ol class="review">${items.map((q) => {
            const n = r.review.indexOf(q) + 1;
            return `<li class="rq ${q.ok ? 'rq--ok' : 'rq--no'}"><div class="rq__head"><span class="rq__num">${n}</span><span class="tag tag--topic">${esc(q.topic)}</span><span class="tag ${q.ok ? 'tag--ok' : 'tag--bad'}">${q.ok ? 'верно' : q.chosen.length ? 'ошибка' : 'нет ответа'}</span></div>
              <p class="rq__text">${esc(q.text)}</p>
              <ul class="rq__opts">${q.options.map((o, k) => {
                const mine = q.chosen.includes(k), right = q.correct && q.correct.includes(k);
                return `<li class="${right ? 'is-right' : ''}${mine && !right && q.correct ? ' is-wrong' : ''}${mine ? ' is-mine' : ''}">${esc(o)}${mine ? '<span class="rq__you">твой ответ</span>' : ''}</li>`;
              }).join('')}</ul>${q.explanation ? `<p class="rq__expl">${esc(q.explanation)}</p>` : ''}</li>`;
          }).join('')}</ol></section>`;
      const b = $('onlyWrong'); if (b) b.addEventListener('click', () => { onlyWrong = !onlyWrong; draw(); });
    };
    draw();
  }

  // ---------- История ----------
  async function history(box, rest) {
    if (rest[0] === 'attempt' && rest[1]) return attemptView(box, +rest[1]);
    let rows;
    try { rows = await api('/api/tests/mine'); } catch (e) { return fail(box, e); }
    box.innerHTML = `<section class="card card--flush">${rows.length ? `<div class="table-wrap"><table class="table table--click"><thead><tr><th>Когда</th><th>Тест</th><th>Результат</th><th>Верно</th><th>Время</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr data-href="#/tests/mine/attempt/${r.id}"><td class="small">${fmtDate(r.finishedAt)}</td><td><b>${esc(r.title)}</b></td>
        <td><span class="pcell" style="--lvl:${levelOf(r.percent).color}">${pct(r.percent)}</span></td><td>${r.right} из ${r.total}</td><td>${mins(r.durationS)}</td>
        <td><span class="tag ${r.passed ? 'tag--ok' : 'tag--bad'}">${r.passed ? 'сдан' : 'не сдан'}</span></td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">Ты ещё не прошёл ни одного теста. <a href="#/tests/list">К тестам</a></p>'}</section>`;
    box.querySelectorAll('[data-href]').forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.href; }));
  }

  // ---------- Админка: тесты ----------
  const readFile = (file) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(new Error('Не получилось прочитать файл.')); fr.readAsDataURL(file); });
  const pickFile = () => new Promise((res) => { const i = Object.assign(document.createElement('input'), { type: 'file', accept: '.xlsx,.docx' }); i.addEventListener('change', () => res(i.files[0] || null)); i.click(); });
  async function importFile(testId) {
    const file = await pickFile();
    if (!file) return null;
    if (file.size > 12 * 1024 * 1024) throw new Error('Файл больше 12 МБ.');
    return api('/api/admin/tests/import', { body: { fileName: file.name, data: await readFile(file), testId: testId || undefined } });
  }
  let importNote = null;   // итог загрузки — показать в редакторе после перехода
  const noteHtml = (r) => `<div class="note ${r.warnings.length ? 'note--warn' : 'note--ok'}"><b>${r.replaced ? 'Вопросы заменены' : 'Тест загружен'}: ${plural(r.count, 'вопрос', 'вопроса', 'вопросов')}.</b>
      ${r.warnings.length ? ` Проверь (${r.warnings.length}):<ul>${r.warnings.slice(0, 12).map((w) => `<li>${esc(w)}</li>`).join('')}${r.warnings.length > 12 ? `<li>… и ещё ${r.warnings.length - 12}</li>` : ''}</ul>` : ' Тест — черновик: проверь, назначь должности и включи «Опубликован».'}</div>`;

  async function adminTests(box, rest) {
    if (rest[0] === 'edit') return editor(box, rest[1] === 'new' ? null : +rest[1]);
    let list;
    try { list = await api('/api/admin/tests'); } catch (e) { return fail(box, e); }
    box.innerHTML = `<div class="toolbar">
        <a class="btn btn--primary" href="${MANAGE()}/edit/new">Новый тест</a>
        <button type="button" class="btn btn--ghost" id="tImport">Загрузить тест (Excel или Word)</button>
        <button type="button" class="btn btn--ghost" id="tTemplate">Скачать шаблон Excel</button>
        <span class="error" id="tErr"></span></div>
      <section class="card card--flush">${list.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Тест</th><th>Вопросов</th><th>Должности</th><th>Попыток</th><th>Средний</th><th>Опубликован</th><th></th></tr></thead><tbody>
        ${list.map((t) => `<tr><td><a class="tlink" href="${MANAGE()}/edit/${t.id}"><b>${esc(t.title)}</b></a><div class="muted small">${t.timeLimitMin ? `${t.timeLimitMin} мин` : 'без времени'} · проходной ${t.passPercent}%${t.questionCount ? ` · по ${t.questionCount} в попытке` : ''}</div></td>
          <td>${t.questions}</td><td>${t.positions.length ? t.positions.map((p) => `<span class="tag tag--pos">${esc(p)}</span>`).join(' ') : '<span class="muted small">всем по желанию</span>'}</td>
          <td>${t.attempts}</td><td>${t.avgPercent == null ? '—' : `${t.avgPercent}%`}</td>
          <td><button type="button" class="toggle${t.published ? ' is-on' : ''}" data-pub="${t.id}" aria-pressed="${t.published}" title="${t.published ? 'Снять с публикации' : 'Опубликовать'}"><i></i></button></td>
          <td class="nowrap"><a class="btn btn--ghost small-btn" href="${MANAGE()}/edit/${t.id}">Изменить</a> <button type="button" class="btn btn--ghost small-btn" data-xls="${t.id}">Excel</button></td></tr>`).join('')}
        </tbody></table></div>` : '<p class="empty">Тестов пока нет. «Новый тест» — собрать вручную; «Загрузить тест» — из Excel по шаблону или из Word.</p>'}</section>`;
    const err = (e) => { $('tErr').textContent = e.message; };
    $('tTemplate').addEventListener('click', () => R.download('/api/admin/tests-template').catch(err));
    $('tImport').addEventListener('click', async () => {
      const b = $('tImport'); b.disabled = true; b.textContent = 'Загружаем…';
      try { const r = await importFile(); if (r) { importNote = r; location.hash = `${MANAGE()}/edit/${r.id}`; return; } } catch (e) { err(e); }
      b.disabled = false; b.textContent = 'Загрузить тест (Excel или Word)';
    });
    box.querySelectorAll('[data-xls]').forEach((b) => b.addEventListener('click', () => R.download(`/api/admin/tests/${b.dataset.xls}/export`).catch(err)));
    box.querySelectorAll('[data-pub]').forEach((b) => b.addEventListener('click', async () => {
      const id = +b.dataset.pub;
      try {
        const t = await api(`/api/admin/tests/${id}`);
        await api(`/api/admin/tests/${id}`, { method: 'PUT', body: { ...t, questions: undefined, published: !t.published } });
        b.classList.toggle('is-on'); b.setAttribute('aria-pressed', String(!t.published));
      } catch (e) { err(e); R.alertInline(b, e.message); }
    }));
  }

  async function editor(box, id) {
    let t, positions;
    try {
      [t, positions] = await Promise.all([id ? api(`/api/admin/tests/${id}`) : Promise.resolve(null), api('/api/admin/positions')]);
    } catch (e) { return fail(box, e); }
    t = t || { title: '', description: '', timeLimitMin: 30, passPercent: 70, questionCount: null, showAnswers: true, published: false, positionIds: [], questions: [] };
    const blank = () => ({ text: '', topic: (t.questions[t.questions.length - 1] || {}).topic || 'Общее', options: ['', '', '', ''], correct: [], explanation: '' });
    if (!t.questions.length) t.questions.push(blank());
    let query = '', dirty = false, confirmDel = false;
    const note = importNote; importNote = null;

    const topics = () => { const m = new Map(); t.questions.forEach((q) => m.set(q.topic || 'Общее', (m.get(q.topic || 'Общее') || 0) + 1)); return [...m]; };
    const qHtml = (q, i) => `<article class="qedit${q.correct.length ? '' : ' qedit--bad'}" data-q="${i}">
        <div class="qedit__head"><span class="qcard__num">${i + 1}</span>
          <input class="input input--sm qedit__topic" list="topicList" data-f="topic" value="${esc(q.topic)}" placeholder="Направление" aria-label="Направление">
          ${q.correct.length ? '' : '<span class="tag tag--bad">отметь правильный</span>'}
          <span class="qedit__tools"><button type="button" class="icon-btn" data-up title="Выше">↑</button><button type="button" class="icon-btn" data-down title="Ниже">↓</button><button type="button" class="icon-btn icon-btn--danger" data-delq title="Удалить вопрос">✕</button></span></div>
        <textarea class="input qedit__text" data-f="text" rows="2" placeholder="Текст вопроса">${esc(q.text)}</textarea>
        <div class="qedit__opts">${q.options.map((o, k) => `<div class="qopt">
            <button type="button" class="qopt__mark${q.correct.includes(k) ? ' is-on' : ''}" data-correct="${k}" title="${q.correct.includes(k) ? 'Правильный ответ' : 'Отметить правильным'}">${q.correct.includes(k) ? '✓' : String.fromCharCode(1040 + k)}</button>
            <input class="input input--sm" data-o="${k}" value="${esc(o)}" placeholder="Вариант ${k + 1}">
            ${q.options.length > 2 ? `<button type="button" class="icon-btn" data-delo="${k}" title="Убрать вариант">✕</button>` : ''}</div>`).join('')}
          ${q.options.length < 6 ? '<button type="button" class="btn btn--ghost small-btn" data-addo>+ вариант</button>' : ''}</div>
        <input class="input input--sm qedit__expl" data-f="explanation" value="${esc(q.explanation)}" placeholder="Пояснение к ответу (необязательно) — видно после прохождения"></article>`;

    function draw(keepScroll) {
      const y = keepScroll ? document.querySelector('.content').scrollTop : 0;
      const q = query.trim().toLowerCase();
      const shown = t.questions.map((x, i) => [x, i]).filter(([x]) => !q || `${x.text} ${x.topic} ${x.options.join(' ')}`.toLowerCase().includes(q));
      const bad = t.questions.filter((x) => !x.correct.length).length;
      box.innerHTML = `${note ? noteHtml(note) : ''}
        <div class="editor-bar"><a class="btn btn--ghost" href="${MANAGE()}">← Все тесты</a><span class="editor-bar__title">${esc(t.title || 'Новый тест')}</span>
          <span class="muted small" id="eState">${dirty ? 'есть несохранённые изменения' : id ? 'сохранено' : ''}</span>
          <button type="button" class="btn btn--primary" id="eSave">Сохранить</button></div>
        <p class="error" id="eErr"></p>
        <section class="block tblock tblock--1"><h2 class="block__title">Параметры</h2>
          <div class="form-grid">
            <label class="fld fld--wide"><span>Название</span><input class="input" data-m="title" value="${esc(t.title)}" maxlength="200" placeholder="Например: Тест для инженеров РИРУ"></label>
            <label class="fld fld--wide"><span>Описание</span><textarea class="input" data-m="description" rows="2" maxlength="2000" placeholder="Для кого тест и что проверяет">${esc(t.description)}</textarea></label>
            <label class="fld"><span>Время, мин</span><input class="input" data-m="timeLimitMin" type="number" min="1" max="600" value="${t.timeLimitMin ?? ''}" placeholder="без ограничения"></label>
            <label class="fld"><span>Проходной балл, %</span><input class="input" data-m="passPercent" type="number" min="1" max="100" value="${t.passPercent}"></label>
            <label class="fld"><span>Вопросов в попытке</span><input class="input" data-m="questionCount" type="number" min="1" max="500" value="${t.questionCount ?? ''}" placeholder="все ${t.questions.length}"></label>
            <div class="fld"><span>Показывать правильные ответы</span><button type="button" class="toggle${t.showAnswers ? ' is-on' : ''}" data-tg="showAnswers"><i></i></button></div>
            <div class="fld"><span>Опубликован</span><button type="button" class="toggle${t.published ? ' is-on' : ''}" data-tg="published"><i></i></button></div>
          </div>
          <div class="fld fld--wide"><span>Назначен должностям <span class="muted small">(остальные могут пройти по желанию)</span></span>
            <div class="chips">${positions.map((p) => `<button type="button" class="chip${t.positionIds.includes(p.id) ? ' is-on' : ''}" data-pos="${p.id}">${esc(p.name)}</button>`).join('')}
              <a class="chip chip--link" href="#/admin/positions">+ должность</a></div></div>
        </section>
        <section class="block tblock tblock--2"><h2 class="block__title">Вопросы: ${t.questions.length}${bad ? ` · без ответа ${bad}` : ''}</h2>
          <div class="chips chips--topics">${topics().map(([n, c]) => `<span class="tag tag--topic">${esc(n)} · ${c}</span>`).join('')}</div>
          <div class="toolbar"><input class="input" id="eq" placeholder="Поиск по вопросам" value="${esc(query)}">
            <button type="button" class="btn btn--ghost" id="eAdd">+ Вопрос</button>
            ${id ? '<button type="button" class="btn btn--ghost" id="eReplace">Заменить вопросы из файла</button><button type="button" class="btn btn--ghost" id="eXls">Скачать в Excel</button>' : ''}</div>
          <datalist id="topicList">${topics().map(([n]) => `<option value="${esc(n)}">`).join('')}</datalist>
          <div class="qlist">${shown.map(([x, i]) => qHtml(x, i)).join('') || '<p class="muted">Ничего не нашлось.</p>'}</div>
          <button type="button" class="btn btn--ghost" id="eAdd2">+ Вопрос в конец</button>
        </section>
        ${id ? `<section class="block tblock tblock--danger"><h2 class="block__title">Удаление</h2><p>Тест исчезнет у всех. История результатов сохранится.</p>
          <button type="button" class="btn ${confirmDel ? 'btn--danger' : 'btn--ghost'}" id="eDel">${confirmDel ? 'Точно удалить тест?' : 'Удалить тест'}</button></section>` : ''}`;
      if (keepScroll) document.querySelector('.content').scrollTop = y;
      bind();
    }
    const touch = () => { if (!dirty) { dirty = true; const s = $('eState'); if (s) s.textContent = 'есть несохранённые изменения'; } };
    function bind() {
      box.querySelectorAll('[data-m]').forEach((el) => el.addEventListener('input', () => { t[el.dataset.m] = el.value; touch(); }));
      box.querySelectorAll('[data-tg]').forEach((el) => el.addEventListener('click', () => { t[el.dataset.tg] = !t[el.dataset.tg]; el.classList.toggle('is-on'); touch(); }));
      box.querySelectorAll('[data-pos]').forEach((el) => el.addEventListener('click', () => {
        const pid = +el.dataset.pos;
        t.positionIds = t.positionIds.includes(pid) ? t.positionIds.filter((x) => x !== pid) : [...t.positionIds, pid];
        el.classList.toggle('is-on'); touch();
      }));
      box.querySelectorAll('[data-q]').forEach((card) => {
        const q = t.questions[+card.dataset.q];
        card.querySelectorAll('[data-f]').forEach((el) => el.addEventListener('input', () => { q[el.dataset.f] = el.value; touch(); }));
        card.querySelectorAll('[data-o]').forEach((el) => el.addEventListener('input', () => { q.options[+el.dataset.o] = el.value; touch(); }));
        card.querySelectorAll('[data-correct]').forEach((el) => el.addEventListener('click', () => {
          const k = +el.dataset.correct;
          q.correct = q.correct.includes(k) ? q.correct.filter((x) => x !== k) : [...q.correct, k].sort((a, b) => a - b);
          touch(); draw(true);
        }));
        card.querySelectorAll('[data-delo]').forEach((el) => el.addEventListener('click', () => {
          const k = +el.dataset.delo;
          q.options.splice(k, 1);
          q.correct = q.correct.filter((x) => x !== k).map((x) => (x > k ? x - 1 : x));
          touch(); draw(true);
        }));
        const addo = card.querySelector('[data-addo]'); if (addo) addo.addEventListener('click', () => { q.options.push(''); touch(); draw(true); });
        const i = +card.dataset.q;
        card.querySelector('[data-up]').addEventListener('click', () => { if (i) { [t.questions[i - 1], t.questions[i]] = [t.questions[i], t.questions[i - 1]]; touch(); draw(true); } });
        card.querySelector('[data-down]').addEventListener('click', () => { if (i < t.questions.length - 1) { [t.questions[i + 1], t.questions[i]] = [t.questions[i], t.questions[i + 1]]; touch(); draw(true); } });
        card.querySelector('[data-delq]').addEventListener('click', () => { t.questions.splice(i, 1); touch(); draw(true); });
      });
      const eq = $('eq');
      eq.addEventListener('input', () => { query = eq.value; const pos = eq.selectionStart; draw(true); const n = $('eq'); n.focus(); n.setSelectionRange(pos, pos); });
      const add = () => { query = ''; t.questions.push(blank()); touch(); draw(true); const cards = box.querySelectorAll('.qedit'); const last = cards[cards.length - 1]; if (last) { last.scrollIntoView({ behavior: 'smooth', block: 'center' }); last.querySelector('textarea').focus(); } };
      $('eAdd').addEventListener('click', add); $('eAdd2').addEventListener('click', add);
      $('eSave').addEventListener('click', saveTest);
      const xls = $('eXls'); if (xls) xls.addEventListener('click', () => R.download(`/api/admin/tests/${id}/export`).catch((e) => { $('eErr').textContent = e.message; }));
      const rep = $('eReplace');
      if (rep) rep.addEventListener('click', async () => {
        if (dirty && !window.confirm('Несохранённые изменения пропадут. Заменить вопросы из файла?')) return;
        try { const r = await importFile(id); if (r) { importNote = r; editor(box, id); } } catch (e) { $('eErr').textContent = e.message; }
      });
      const del = $('eDel');
      if (del) del.addEventListener('click', async () => {
        if (!confirmDel) { confirmDel = true; return draw(true); }
        try { await api(`/api/admin/tests/${id}`, { method: 'DELETE' }); dirty = false; location.hash = MANAGE(); } catch (e) { $('eErr').textContent = e.message; }
      });
    }
    async function saveTest() {
      const b = $('eSave'); b.disabled = true; b.textContent = 'Сохраняем…'; $('eErr').textContent = '';
      try {
        // совсем пустые вопросы (только что добавленные) не сохраняем
        const body = { ...t, questions: t.questions.filter((q) => String(q.text).trim() || q.options.some((o) => String(o).trim())).map((q) => ({ ...q, options: q.options.filter((o) => String(o).trim()) })) };
        if (!body.questions.length) throw new Error('Добавь хотя бы один вопрос с текстом и вариантами ответа.');
        const r = await api(id ? `/api/admin/tests/${id}` : '/api/admin/tests', { method: id ? 'PUT' : 'POST', body });
        dirty = false;
        if (!id) { location.hash = `${MANAGE()}/edit/${r.id}`; return; }
        t = await api(`/api/admin/tests/${id}`);
        draw(true);
        const s = $('eState'); if (s) { s.textContent = 'сохранено ✓'; s.classList.add('is-saved'); }
      } catch (e) { $('eErr').textContent = e.message; b.disabled = false; b.textContent = 'Сохранить'; $('eErr').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    }
    // Уход со страницы с несохранёнными правками — спросить
    const guard = (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', guard);
    window.addEventListener('hashchange', () => window.removeEventListener('beforeunload', guard), { once: true });
    draw();
  }

  // ---------- Админка: результаты ----------
  async function adminResults(box) {
    let rows, tests;
    try { [rows, tests] = await Promise.all([api('/api/admin/results'), api('/api/admin/tests')]); } catch (e) { return fail(box, e); }
    let testId = '', userId = '', query = '', confirmClear = false, confirmRow = null;
    const people = [...new Map(rows.map((r) => [r.userId, r.user])).entries()].sort((a, b) => a[1].localeCompare(b[1], 'ru'));
    const draw = () => {
      const q = query.trim().toLowerCase();
      const shown = rows.filter((r) => (!testId || r.testId === +testId) && (!userId || r.userId === +userId) && (!q || `${r.user} ${r.title} ${r.position || ''}`.toLowerCase().includes(q)));
      const avg = shown.length ? shown.reduce((a, r) => a + r.percent, 0) / shown.length : null;
      const passed = shown.filter((r) => r.passed).length;
      const byTest = [...shown.reduce((m, r) => { const x = m.get(r.title) || { n: 0, sum: 0 }; x.n += 1; x.sum += r.percent; m.set(r.title, x); return m; }, new Map())].map(([title, x]) => ({ title, avg: x.sum / x.n, n: x.n }));
      const scope = testId && userId ? 'выбранного сотрудника по выбранному тесту' : testId ? 'по выбранному тесту' : userId ? 'выбранного сотрудника' : 'ВСЮ историю';
      box.innerHTML = `<div class="toolbar">
          <select class="input" id="rTest"><option value="">Все тесты</option>${tests.map((t) => `<option value="${t.id}"${String(t.id) === testId ? ' selected' : ''}>${esc(t.title)}</option>`).join('')}</select>
          <select class="input" id="rUser"><option value="">Все сотрудники</option>${people.map(([uid, n]) => `<option value="${uid}"${String(uid) === userId ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
          <input class="input" id="rq" placeholder="Поиск" value="${esc(query)}"></div>
        <div class="stats">${R.stat(shown.length, 'попыток')}${R.stat(new Set(shown.map((r) => r.userId)).size, 'сотрудников')}<div class="stat"><b>${pct(avg)}</b><span>средний результат</span></div><div class="stat"><b>${shown.length ? Math.round((passed / shown.length) * 100) : 0}%</b><span>сдано попыток</span></div></div>
        ${byTest.length > 1 ? `<section class="block tblock tblock--1"><h2 class="block__title">Средний балл по тестам</h2>${bars(byTest.map((x) => ({ topic: x.title, percent: Math.round(x.avg), right: x.n, total: x.n, level: levelOf(x.avg) }))).replace(/\d+ из \d+ верно/g, '')}</section>` : ''}
        <section class="card card--flush">${shown.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Сотрудник</th><th>Тест</th><th>Результат</th><th>Верно</th><th>Время</th><th>Когда</th><th></th></tr></thead><tbody>
          ${shown.map((r) => `<tr><td><b>${esc(r.user)}</b><div class="muted small">${esc(r.position || 'без должности')}</div></td><td>${esc(r.title)}</td>
            <td><span class="pcell" style="--lvl:${levelOf(r.percent).color}">${pct(r.percent)}</span> <span class="tag ${r.passed ? 'tag--ok' : 'tag--bad'}">${r.passed ? 'сдан' : 'не сдан'}</span></td>
            <td>${r.right}/${r.total}</td><td>${mins(r.durationS)}</td><td class="small">${fmtDate(r.finishedAt)}</td>
            <td class="nowrap"><a class="btn btn--ghost small-btn" href="#/tests/mine/attempt/${r.id}">Разбор</a> <button type="button" class="btn ${confirmRow === r.id ? 'btn--danger' : 'btn--ghost'} small-btn" data-del="${r.id}">${confirmRow === r.id ? 'Удалить?' : 'Удалить'}</button></td></tr>`).join('')}
          </tbody></table></div>` : '<p class="empty">Результатов нет.</p>'}</section>
        ${shown.length ? `<section class="block tblock tblock--danger"><h2 class="block__title">Очистить историю</h2><p>Будут удалены результаты: <b>${scope}</b> — ${plural(testId || userId ? shown.length : rows.length, 'попытка', 'попытки', 'попыток')}. Это не отменить.</p>
          <button type="button" class="btn ${confirmClear ? 'btn--danger' : 'btn--ghost'}" id="rClear">${confirmClear ? 'Точно очистить?' : 'Очистить'}</button> <span class="error" id="rErr"></span></section>` : ''}`;
      $('rTest').addEventListener('change', (e) => { testId = e.target.value; confirmClear = false; draw(); });
      $('rUser').addEventListener('change', (e) => { userId = e.target.value; confirmClear = false; draw(); });
      const rq = $('rq'); rq.addEventListener('input', () => { query = rq.value; const p = rq.selectionStart; draw(); const n = $('rq'); n.focus(); n.setSelectionRange(p, p); });
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        const rid = +b.dataset.del;
        if (confirmRow !== rid) { confirmRow = rid; return draw(); }
        try { await api(`/api/admin/results/${rid}`, { method: 'DELETE' }); rows = rows.filter((r) => r.id !== rid); confirmRow = null; draw(); } catch (e) { R.alertInline(b, e.message); }
      }));
      const c = $('rClear');
      if (c) c.addEventListener('click', async () => {
        if (!confirmClear) { confirmClear = true; return draw(); }
        try {
          await api('/api/admin/results/clear', { body: { testId: testId ? +testId : undefined, userId: userId ? +userId : undefined, all: !testId && !userId } });
          rows = rows.filter((r) => !((!testId || r.testId === +testId) && (!userId || r.userId === +userId)));
          confirmClear = false; draw();
        } catch (e) { $('rErr').textContent = e.message; }
      });
    };
    draw();
  }

  // ---------- Админка: должности ----------
  async function adminPositions(box) {
    let list;
    try { list = await api('/api/admin/positions'); } catch (e) { return fail(box, e); }
    let edit = null, confirm = null;
    const reload = async () => { list = await api('/api/admin/positions'); edit = null; confirm = null; draw(); };
    const draw = () => {
      box.innerHTML = `<section class="block tblock tblock--1"><h2 class="block__title">Добавить должность</h2>
          <form class="inline-form" id="pAdd"><input class="input" name="name" maxlength="80" placeholder="Например: Инженер АСКУЭ" required><button class="btn btn--primary">Добавить</button><span class="error" id="pErr"></span></form></section>
        <section class="card card--flush"><div class="table-wrap"><table class="table"><thead><tr><th>Должность</th><th>Сотрудников</th><th></th></tr></thead><tbody>
          ${list.map((p) => `<tr><td>${edit === p.id ? `<form class="inline-form" data-ren="${p.id}"><input class="input input--sm" name="name" value="${esc(p.name)}" maxlength="80" required><button class="btn btn--primary small-btn">Сохранить</button><button type="button" class="btn btn--ghost small-btn" data-cancel>Отмена</button></form>` : `<b>${esc(p.name)}</b>`}</td>
            <td>${p.users}</td><td class="nowrap">${edit === p.id ? '' : `<button type="button" class="btn btn--ghost small-btn" data-edit="${p.id}">Переименовать</button> <button type="button" class="btn ${confirm === p.id ? 'btn--danger' : 'btn--ghost'} small-btn" data-del="${p.id}">${confirm === p.id ? (p.users ? `У ${p.users} сотр. сбросится — удалить?` : 'Удалить?') : 'Удалить'}</button>`}</td></tr>`).join('')}
        </tbody></table></div></section>
        <p class="muted small">Должность сотруднику — в «Пользователях»: новые люди, которые зашли в «Развитие», видны там с кнопкой «Без должности».</p>`;
      $('pAdd').addEventListener('submit', async (e) => { e.preventDefault(); try { await api('/api/admin/positions', { body: { name: e.target.name.value } }); await reload(); } catch (er) { $('pErr').textContent = er.message; } });
      box.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => { edit = +b.dataset.edit; draw(); }));
      box.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => { edit = null; draw(); }));
      box.querySelectorAll('[data-ren]').forEach((f) => f.addEventListener('submit', async (e) => { e.preventDefault(); try { await api('/api/admin/positions', { body: { id: +f.dataset.ren, name: f.name.value } }); await reload(); } catch (er) { R.alertInline(f, er.message); } }));
      box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        const id = +b.dataset.del;
        if (confirm !== id) { confirm = id; return draw(); }
        try { await api(`/api/admin/positions/${id}`, { method: 'DELETE' }); await reload(); } catch (e) { R.alertInline(b, e.message); }
      }));
    };
    draw();
  }

  window.RazvitiePages = {
    'tests/dash': dashboard, 'tests/list': list, 'tests/mine': history, 'tests/manage': adminTests, 'tests/results': adminResults,
    'admin/tests': adminTests, 'admin/results': adminResults, 'admin/positions': adminPositions,
  };
})();
