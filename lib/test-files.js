'use strict';

// Тестирование: файлы и расчёты без базы. Загрузка теста из Excel-шаблона или из Word
// (формат «1. Вопрос / варианты / …Правильный ответ: …»), выгрузка шаблона и теста в Excel,
// подсчёт баллов и уровни знаний.

const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const MAX_OPTIONS = 6;
const DEFAULT_TOPIC = 'Общее';
const fail = (message) => Object.assign(new Error(message), { status: 400 });

// ---------- Уровни знаний ----------
const LEVELS = [
  { min: 95, name: 'Эксперт', color: '#7a3cff' },
  { min: 80, name: 'Продвинутый', color: '#1f9d63' },
  { min: 60, name: 'Уверенный', color: '#3346c4' },
  { min: 40, name: 'Базовый', color: '#e2711d' },
  { min: 0, name: 'Начальный', color: '#d23f3a' },
];
const levelOf = (percent) => LEVELS.find((l) => percent >= l.min);

// ---------- Подсчёт ----------
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** items — снимок вопросов попытки ({id, topic, correct}), answers — {id: [номера вариантов]}. */
function score(items, answers) {
  const topics = new Map();
  let right = 0;
  const marks = items.map((q) => {
    const chosen = Array.isArray(answers[q.id]) ? answers[q.id].map(Number).filter(Number.isInteger) : [];
    const ok = chosen.length > 0 && sameSet([...new Set(chosen)], q.correct);
    if (ok) right += 1;
    const t = topics.get(q.topic) || { topic: q.topic, right: 0, total: 0 };
    t.total += 1; if (ok) t.right += 1;
    topics.set(q.topic, t);
    return { id: q.id, chosen, ok };
  });
  const total = items.length;
  const percent = total ? Math.round((right / total) * 1000) / 10 : 0;
  return { right, total, percent, marks, topics: [...topics.values()] };
}

// ---------- Проверка вопросов ----------
const clean = (s, max) => String(s ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Приводит вопросы к виду {text, topic, options[], correct[], explanation}; ошибки — с номером вопроса.
 *  strict=false (черновик) — вопрос без отмеченного ответа допускается, опубликовать такой тест нельзя. */
function normalizeQuestions(list, { strict = true } = {}) {
  if (!Array.isArray(list) || !list.length) throw fail('В тесте нет вопросов.');
  if (list.length > 500) throw fail('Не больше 500 вопросов в одном тесте.');
  return list.map((q, i) => {
    const n = i + 1;
    const text = clean(q.text, 2000);
    if (!text) throw fail(`Вопрос ${n}: пустой текст.`);
    const options = (Array.isArray(q.options) ? q.options : []).map((o) => clean(o, 600)).filter(Boolean);
    if (options.length < 2) throw fail(`Вопрос ${n}: нужно хотя бы два варианта ответа.`);
    if (options.length > MAX_OPTIONS) throw fail(`Вопрос ${n}: не больше ${MAX_OPTIONS} вариантов.`);
    const correct = [...new Set((Array.isArray(q.correct) ? q.correct : []).map(Number))].filter((x) => Number.isInteger(x) && x >= 0 && x < options.length).sort((a, b) => a - b);
    if (!correct.length && strict) throw fail(`Вопрос ${n}: отметь правильный ответ.`);
    return { text, topic: clean(q.topic, 80) || DEFAULT_TOPIC, options, correct, explanation: clean(q.explanation, 2000) };
  });
}

// ---------- Word: «1. Вопрос», варианты, «…Правильный ответ: …» ----------
const norm = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/[ \s]+/g, ' ').replace(/[«»"“”]/g, '').replace(/^[\s*]+|[\s;.,:*]+$/g, '').trim();
const QUESTION = /^\s*(\d{1,3})\s*[.)]\s+(.+)$/s;
const ANSWER = /\*?\s*Правильн\S*\s+ответ\S*\s*:\s*/i;

async function parseDocx(buffer) {
  let zip;
  try { zip = await JSZip.loadAsync(buffer); } catch { throw fail('Не получилось открыть файл Word (.docx).'); }
  const doc = zip.file('word/document.xml');
  if (!doc) throw fail('В файле Word нет текста.');
  const xml = await doc.async('string');
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const paras = (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [])
    .map((p) => decode((p.match(/<w:t[^>]*>[^<]*<\/w:t>|<w:tab\/>/g) || []).map((t) => (t === '<w:tab/>' ? ' ' : t.replace(/<[^>]+>/g, ''))).join('')))
    .map((t) => t.replace(/ /g, ' ').trim()).filter(Boolean);

  const titleLines = [];
  const questions = [];
  const warnings = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    const options = cur.options.map((o) => o.replace(/^[а-гa-dА-ГA-D]\s*[).]\s+/, '').replace(/[;.]\s*$/, '').trim()).filter(Boolean);
    let correct = [];
    if (cur.answer) {
      const wants = cur.answer.split(/\s*(?:;|\n)\s*/).map(norm).filter(Boolean);
      for (const w of wants.length ? wants : [norm(cur.answer)]) {
        let k = options.findIndex((o) => norm(o) === w);
        if (k < 0) k = options.findIndex((o) => { const x = norm(o); return x.length >= 4 && w.length >= 4 && (x.startsWith(w) || w.startsWith(x)); });
        // ответ буквой или номером варианта: «в», «c», «3»
        if (k < 0 && /^[1-6]$/.test(w)) k = Number(w) - 1;
        if (k < 0 && /^[а-еa-f]$/.test(w)) k = ('абвгде'.indexOf(w) + 1 || 'abcdef'.indexOf(w) + 1) - 1;
        if (k >= options.length) k = -1;
        if (k >= 0 && !correct.includes(k)) correct.push(k);
      }
      if (!correct.length && options.length) {
        const w = norm(cur.answer);
        const k = options.findIndex((o) => norm(o).includes(w) || w.includes(norm(o)));
        if (k >= 0) correct.push(k);
      }
    }
    if (!cur.answer) warnings.push(`Вопрос ${cur.num}: не найден «Правильный ответ» — отметь вручную.`);
    else if (!correct.length) warnings.push(`Вопрос ${cur.num}: правильный ответ «${cur.answer.slice(0, 80)}» не совпал с вариантами — отметь вручную.`);
    questions.push({ num: cur.num, text: cur.text, topic: DEFAULT_TOPIC, options, correct, explanation: '' });
    cur = null;
  };
  for (const p of paras) {
    const q = p.match(QUESTION);
    if (q && (!cur || cur.answer || cur.options.length >= 2)) {
      close();
      cur = { num: Number(q[1]), text: q[2].trim(), options: [], answer: '' };
      const split = cur.text.split(ANSWER);   // ответ прямо в строке вопроса
      if (split.length > 1) { cur.text = split[0].trim(); cur.answer = split.slice(1).join(' ').trim(); }
      continue;
    }
    if (!cur) { titleLines.push(p); continue; }
    const parts = p.split(ANSWER);
    if (parts.length > 1) {
      if (parts[0].trim()) cur.options.push(parts[0].trim());
      cur.answer = parts.slice(1).join(' ').trim();
    } else if (cur.answer) {
      cur.answer += ` ${p}`;   // ответ перенесён на следующую строку
    } else {
      cur.options.push(p);
    }
  }
  close();
  if (!questions.length) throw fail('В файле Word не нашлось вопросов вида «1. Текст вопроса».');
  return { title: clean(titleLines.join(' '), 200), questions, warnings };
}

// ---------- Excel: шаблон, загрузка, выгрузка ----------
const COLS = ['№', 'Направление', 'Вопрос', ...Array.from({ length: MAX_OPTIONS }, (_, i) => `Вариант ${i + 1}`), 'Правильные (номера через запятую)', 'Пояснение'];
const SETTINGS = [
  ['Название теста', 'title'], ['Описание', 'description'], ['Время на тест, мин (пусто — без ограничения)', 'timeLimitMin'],
  ['Проходной балл, %', 'passPercent'], ['Вопросов в попытке (пусто — все)', 'questionCount'],
];

function styleHeader(row, color) {
  row.height = 34;
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
}

async function buildWorkbook(test) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Развитие';
  const set = wb.addWorksheet('Тест', { properties: { tabColor: { argb: 'FF3346C4' } } });
  set.columns = [{ width: 46 }, { width: 70 }];
  styleHeader(set.addRow(['Параметр', 'Значение']), 'FF1B2683');
  for (const [label, key] of SETTINGS) {
    const r = set.addRow([label, test[key] ?? '']);
    r.getCell(1).font = { bold: true };
    r.getCell(2).alignment = { wrapText: true };
  }

  const ws = wb.addWorksheet('Вопросы', { views: [{ state: 'frozen', ySplit: 1 }], properties: { tabColor: { argb: 'FF8293FF' } } });
  ws.columns = COLS.map((h, i) => ({ header: h, width: i === 0 ? 6 : i === 1 ? 22 : i === 2 ? 60 : i === COLS.length - 2 ? 18 : i === COLS.length - 1 ? 36 : 30 }));
  styleHeader(ws.getRow(1), 'FF3346C4');
  (test.questions || []).forEach((q, i) => {
    const r = ws.addRow([i + 1, q.topic, q.text, ...Array.from({ length: MAX_OPTIONS }, (_, k) => q.options[k] ?? ''), q.correct.map((k) => k + 1).join(', '), q.explanation || '']);
    r.alignment = { vertical: 'top', wrapText: true };
    q.correct.forEach((k) => { r.getCell(4 + k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDF5E8' } }; });
  });

  const help = wb.addWorksheet('Как заполнять', { properties: { tabColor: { argb: 'FFF2B632' } } });
  help.columns = [{ width: 110 }];
  [
    'Как заполнить тест для «Развития»',
    '',
    '1. Лист «Тест»: название, описание, время на прохождение, проходной балл и сколько вопросов давать в одной попытке (если вопросов больше — каждый раз случайная выборка).',
    '2. Лист «Вопросы»: одна строка — один вопрос.',
    '   • Направление — тема вопроса (например: Потери и баланс, Тарифы, Учёт). По направлениям строится уровень знаний в дашборде.',
    '   • Вариант 1 … Вариант 6 — от двух до шести вариантов ответа, лишние оставь пустыми.',
    '   • Правильные — номер правильного варианта (например 3). Если правильных несколько — через запятую: 1, 3.',
    '   • Пояснение — необязательно, показывается после прохождения рядом с правильным ответом.',
    '3. Сохрани файл и загрузи его в «Развитии»: Админка → Тесты → «Загрузить тест».',
    '',
    'Тест после загрузки — черновик: проверь вопросы, назначь должности и включи «Опубликован».',
  ].forEach((t, i) => { const r = help.addRow([t]); r.alignment = { wrapText: true }; if (i === 0) r.font = { bold: true, size: 14 }; });
  return wb.xlsx.writeBuffer();
}

const EXAMPLE = {
  title: 'Название теста', description: 'Коротко: для кого тест и что проверяет', timeLimitMin: 30, passPercent: 70, questionCount: '',
  questions: [
    { topic: 'Потери и баланс', text: 'Что такое «баланс электроэнергии»?', options: ['равенство приёма и отпуска', 'соотношение активной и реактивной энергии', 'сопоставление прихода, расхода и потерь', 'учёт по тарифным зонам'], correct: [2], explanation: '' },
    { topic: 'Учёт', text: 'Какие документы подтверждают допуск прибора учёта? (несколько правильных)', options: ['акт допуска ПУ в эксплуатацию', 'паспорт ПУ с отметкой о поверке', 'фото счётчика'], correct: [0, 1], explanation: 'Пример вопроса с несколькими правильными ответами.' },
  ],
};
const templateBuffer = () => buildWorkbook(EXAMPLE);

const cellText = (c) => {
  const v = c && c.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.text != null) return String(v.text);
    if (v.result != null) return String(v.result);
    if (v instanceof Date) return v.toISOString();
  }
  return String(v);
};

async function parseXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw fail('Не получилось открыть файл Excel (.xlsx).'); }
  const ws = wb.getWorksheet('Вопросы') || wb.worksheets.find((s) => [1, 2, 3].some((r) => /вопрос/i.test(cellText(s.getRow(r).getCell(3)))));
  if (!ws) throw fail('В файле нет листа «Вопросы» — скачай шаблон и заполни его.');
  // строка заголовков и колонки — по названиям, чтобы переставленные колонки не ломали загрузку
  let headRow = 1;
  for (let r = 1; r <= 5; r++) if ([...Array(14)].some((_, k) => /^вопрос$/i.test(cellText(ws.getRow(r).getCell(k + 1)).trim()))) { headRow = r; break; }
  const head = ws.getRow(headRow);
  const col = {};
  for (let k = 1; k <= 20; k++) {
    const h = cellText(head.getCell(k)).trim().toLowerCase();
    if (h.startsWith('направлен') || h === 'тема') col.topic = k;
    else if (h === 'вопрос') col.text = k;
    else if (/^вариант\s*\d/.test(h)) (col.options ||= []).push(k);
    else if (h.startsWith('правильн')) col.correct = k;
    else if (h.startsWith('пояснен')) col.explanation = k;
  }
  if (!col.text || !col.options || !col.correct) throw fail('Не нашлись колонки «Вопрос», «Вариант …» и «Правильные» — используй шаблон.');
  const questions = [];
  const warnings = [];
  for (let r = headRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const text = cellText(row.getCell(col.text)).trim();
    if (!text) continue;
    const raw = col.options.map((k) => cellText(row.getCell(k)).trim());
    const options = raw.filter(Boolean);
    const idx = raw.map((o, i) => (o ? i : -1)).filter((i) => i >= 0);   // номер варианта в шаблоне → в списке без пустых
    const correct = cellText(row.getCell(col.correct)).split(/[,;\s]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1).map((n) => idx.indexOf(n - 1)).filter((i) => i >= 0);
    const num = questions.length + 1;
    if (!correct.length) warnings.push(`Вопрос ${num} (строка ${r}): не указан правильный ответ — отметь вручную.`);
    questions.push({ num, text, topic: cellText(row.getCell(col.topic)).trim() || DEFAULT_TOPIC, options, correct, explanation: col.explanation ? cellText(row.getCell(col.explanation)).trim() : '' });
  }
  if (!questions.length) throw fail('В листе «Вопросы» нет заполненных строк.');
  const meta = {};
  const set = wb.getWorksheet('Тест');
  if (set) {
    for (let r = 2; r <= set.rowCount; r++) {
      const label = cellText(set.getRow(r).getCell(1)).trim();
      const found = SETTINGS.find(([l]) => l === label);
      if (found) meta[found[1]] = cellText(set.getRow(r).getCell(2)).trim();
    }
  }
  const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  return {
    title: clean(meta.title, 200), description: clean(meta.description, 2000),
    timeLimitMin: num(meta.timeLimitMin), passPercent: num(meta.passPercent), questionCount: num(meta.questionCount),
    questions, warnings,
  };
}

/** Файл теста по имени: .xlsx — шаблон, .docx — Word. */
async function parseTestFile(name, buffer) {
  if (/\.xlsx$/i.test(name)) return parseXlsx(buffer);
  if (/\.docx$/i.test(name)) return parseDocx(buffer);
  throw fail('Загрузи тест в Excel (.xlsx, по шаблону) или Word (.docx).');
}

module.exports = { score, levelOf, LEVELS, normalizeQuestions, parseDocx, parseXlsx, parseTestFile, buildWorkbook, templateBuffer, DEFAULT_TOPIC, MAX_OPTIONS };
