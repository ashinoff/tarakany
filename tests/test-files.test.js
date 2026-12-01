'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const f = require('../lib/test-files');

// Word в формате теста для инженеров: последний вариант и «Правильный ответ» — в одной строке
async function docx(paras) {
  const zip = new JSZip();
  const body = paras.map((t) => `<w:p><w:r><w:t xml:space="preserve">${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('Word: вопросы, варианты и правильный ответ, склеенный с последним вариантом', async () => {
  const r = await f.parseDocx(await docx([
    'РОССЕТИ ЮГ - Тест для Инженеров',
    '1. Что такое «баланс электроэнергии»?', 'равенство приёма и отпуска;', 'сопоставление прихода, расхода и потерь;', 'учёт по тарифным зонам.Правильный ответ: сопоставление прихода, расхода и потерь;',
    '2. Тарифный уровень?', 'ВН', 'СН-1', 'СН-2', 'НН*Правильный ответ: СН-2*',
    '3. Формула?', 'W = 1 * I * U', 'W = 1* I * U/1000', 'W = 3 * I * UПравильный ответ: W = 1 * I * U',
    '4. Без ответа?', 'да', 'нет',
  ]));
  assert.equal(r.title, 'РОССЕТИ ЮГ - Тест для Инженеров');
  assert.equal(r.questions.length, 4);
  assert.deepEqual(r.questions[0].options, ['равенство приёма и отпуска', 'сопоставление прихода, расхода и потерь', 'учёт по тарифным зонам']);
  assert.deepEqual(r.questions[0].correct, [1]);
  assert.deepEqual(r.questions[1].correct, [2], 'звёздочки и неразрывный пробел не мешают');
  assert.deepEqual(r.questions[2].correct, [0], 'точное совпадение важнее похожего варианта');
  assert.deepEqual(r.questions[3].correct, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /Вопрос 4/);
});

test('Excel: шаблон скачивается и загружается обратно; выгрузка теста — тоже', async () => {
  const tpl = await f.parseXlsx(Buffer.from(await f.templateBuffer()));
  assert.equal(tpl.questions.length, 2);
  assert.deepEqual(tpl.questions[1].correct, [0, 1], 'несколько правильных через запятую');
  assert.equal(tpl.timeLimitMin, 30);
  const test1 = { title: 'Тест', description: '', timeLimitMin: null, passPercent: 80, questionCount: 10, questions: [
    { topic: 'Тарифы', text: 'Сколько ценовых категорий?', options: ['4', '6', '', '8'].filter(Boolean), correct: [1], explanation: 'Шесть.' },
  ] };
  const back = await f.parseXlsx(Buffer.from(await f.buildWorkbook(test1)));
  assert.equal(back.title, 'Тест'); assert.equal(back.passPercent, 80); assert.equal(back.questionCount, 10); assert.equal(back.timeLimitMin, null);
  assert.deepEqual(back.questions[0], { num: 1, text: 'Сколько ценовых категорий?', topic: 'Тарифы', options: ['4', '6', '8'], correct: [1], explanation: 'Шесть.' });
});

test('подсчёт: всё или ничего по вопросу, направления, проценты', () => {
  const items = [
    { id: 1, topic: 'Потери', correct: [0] }, { id: 2, topic: 'Потери', correct: [1, 2] }, { id: 3, topic: 'Тарифы', correct: [3] },
  ];
  const s = f.score(items, { 1: [0], 2: [1], 3: [3, 3] });
  assert.equal(s.right, 2); assert.equal(s.total, 3); assert.equal(s.percent, 66.7);
  assert.deepEqual(s.topics, [{ topic: 'Потери', right: 1, total: 2 }, { topic: 'Тарифы', right: 1, total: 1 }]);
  assert.equal(f.score(items, {}).right, 0, 'пустые ответы — неверно');
  assert.equal(f.levelOf(96).name, 'Эксперт'); assert.equal(f.levelOf(60).name, 'Уверенный'); assert.equal(f.levelOf(0).name, 'Начальный');
});

test('проверка вопросов: черновик допускает вопрос без ответа, публикация — нет', () => {
  const q = [{ text: ' Вопрос ', options: ['а', ' ', 'б'], correct: [] }];
  assert.throws(() => f.normalizeQuestions(q), /отметь правильный/);
  const d = f.normalizeQuestions(q, { strict: false });
  assert.deepEqual(d[0], { text: 'Вопрос', topic: 'Общее', options: ['а', 'б'], correct: [], explanation: '' });
  assert.throws(() => f.normalizeQuestions([{ text: 'x', options: ['один'], correct: [0] }]), /два варианта/);
  assert.throws(() => f.normalizeQuestions([]), /нет вопросов/);
});
