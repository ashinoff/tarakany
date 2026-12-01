'use strict';

// Тестирование в Postgres (схема razvitie). Попытка хранит снимок вопросов (с правильными
// ответами) — тест можно править и удалять, история результатов при этом не ломается.
// Клиенту до завершения попытки правильные ответы не отдаются.

const { score, levelOf, normalizeQuestions } = require('./test-files');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS razvitie.tests (
  id              serial PRIMARY KEY,
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  time_limit_min  integer,
  pass_percent    integer NOT NULL DEFAULT 70,
  question_count  integer,
  show_answers    boolean NOT NULL DEFAULT true,
  published       boolean NOT NULL DEFAULT false,
  created_by      integer REFERENCES razvitie.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS razvitie.test_questions (
  id           serial PRIMARY KEY,
  test_id      integer NOT NULL REFERENCES razvitie.tests(id) ON DELETE CASCADE,
  ord          integer NOT NULL,
  text         text NOT NULL,
  topic        text NOT NULL,
  options      jsonb NOT NULL,
  correct      integer[] NOT NULL,
  explanation  text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS test_questions_test ON razvitie.test_questions(test_id, ord);
CREATE TABLE IF NOT EXISTS razvitie.test_positions (
  test_id      integer NOT NULL REFERENCES razvitie.tests(id) ON DELETE CASCADE,
  position_id  integer NOT NULL REFERENCES razvitie.positions(id) ON DELETE CASCADE,
  PRIMARY KEY (test_id, position_id)
);
CREATE TABLE IF NOT EXISTS razvitie.test_attempts (
  id            bigserial PRIMARY KEY,
  test_id       integer REFERENCES razvitie.tests(id) ON DELETE SET NULL,
  user_id       integer NOT NULL REFERENCES razvitie.users(id) ON DELETE CASCADE,
  title         text NOT NULL,
  pass_percent  integer NOT NULL,
  show_answers  boolean NOT NULL DEFAULT true,
  items         jsonb NOT NULL,
  answers       jsonb NOT NULL DEFAULT '{}',
  started_at    timestamptz NOT NULL DEFAULT now(),
  deadline_at   timestamptz,
  finished_at   timestamptz,
  duration_s    integer,
  right_count   integer,
  total         integer,
  percent       numeric(5,1),
  passed        boolean,
  topics        jsonb
);
CREATE INDEX IF NOT EXISTS test_attempts_user ON razvitie.test_attempts(user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS test_attempts_test ON razvitie.test_attempts(test_id);
`;

const GRACE_MS = 60 * 1000;   // ответы после истечения времени ещё принимаются минуту (сеть, медленный телефон)
const fail = (status, message) => Object.assign(new Error(message), { status });
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function testsStore(pool) {
  const one = async (sql, args) => (await pool.query(sql, args)).rows[0];
  const all = async (sql, args) => (await pool.query(sql, args)).rows;
  async function tx(fn) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }

  // Ответы — только по вопросам попытки и только существующие варианты
  const cleanAnswers = (items, answers) => {
    const out = {};
    for (const q of items) {
      const v = answers && answers[q.id];
      if (!Array.isArray(v)) continue;
      const picked = [...new Set(v.map(Number))].filter((k) => Number.isInteger(k) && k >= 0 && k < q.options.length);
      if (picked.length) out[q.id] = picked;
    }
    return out;
  };

  async function close(c, row, answers) {
    const items = row.items;
    const final = answers ? { ...row.answers, ...cleanAnswers(items, answers) } : row.answers;
    const s = score(items, final);
    const end = row.deadline_at && Date.now() > new Date(row.deadline_at).getTime() + GRACE_MS ? new Date(row.deadline_at) : new Date();
    const duration = Math.max(1, Math.round((end - new Date(row.started_at)) / 1000));
    await c.query(
      `UPDATE razvitie.test_attempts SET answers=$2, finished_at=$3, duration_s=$4, right_count=$5, total=$6, percent=$7, passed=$8, topics=$9 WHERE id=$1`,
      [row.id, JSON.stringify(final), end, duration, s.right, s.total, s.percent, s.percent >= row.pass_percent, JSON.stringify(s.topics)]);
  }

  // Время вышло, а попытку не завершили (закрыли вкладку) — засчитываем сохранённые ответы
  async function closeExpired(userId) {
    const rows = await all(`SELECT * FROM razvitie.test_attempts WHERE user_id=$1 AND finished_at IS NULL AND deadline_at IS NOT NULL AND deadline_at < now() - interval '1 minute'`, [userId]);
    for (const r of rows) await tx((c) => close(c, r));
  }

  const view = (row) => ({
    id: Number(row.id), testId: row.test_id, title: row.title, startedAt: row.started_at, deadline: row.deadline_at, serverNow: new Date(),
    questions: row.items.map((q) => ({ id: q.id, text: q.text, topic: q.topic, options: q.options, multi: q.correct.length > 1 })),
    answers: row.answers,
  });

  function result(row) {
    const percent = Number(row.percent);
    const marks = score(row.items, row.answers).marks;
    return {
      id: Number(row.id), testId: row.test_id, title: row.title, startedAt: row.started_at, finishedAt: row.finished_at,
      durationS: row.duration_s, right: row.right_count, total: row.total, percent, passed: row.passed, passPercent: row.pass_percent,
      level: levelOf(percent), topics: (row.topics || []).map((t) => ({ ...t, percent: t.total ? Math.round((t.right / t.total) * 100) : 0 })),
      showAnswers: row.show_answers,
      review: row.items.map((q, i) => ({
        id: q.id, text: q.text, topic: q.topic, options: q.options, chosen: marks[i].chosen, ok: marks[i].ok,
        ...(row.show_answers ? { correct: q.correct, explanation: q.explanation } : {}),
      })),
    };
  }

  return {
    async init() { await pool.query(SCHEMA); },

    // ---------- Должности ----------
    async positions() {
      return all(`SELECT p.id, p.name, p.ord, count(u.id)::int AS users FROM razvitie.positions p
                  LEFT JOIN razvitie.users u ON u.position_id = p.id GROUP BY p.id ORDER BY p.ord, p.name`);
    },
    async positionOf(userId) {
      return (await one('SELECT p.id, p.name FROM razvitie.users u JOIN razvitie.positions p ON p.id = u.position_id WHERE u.id=$1', [userId])) || null;
    },
    async savePosition(id, name) {
      try {
        if (id) { const r = await pool.query('UPDATE razvitie.positions SET name=$2 WHERE id=$1', [id, name]); if (!r.rowCount) throw fail(404, 'Должность не найдена.'); }
        else await pool.query('INSERT INTO razvitie.positions(name, ord) VALUES ($1, (SELECT coalesce(max(ord),0)+1 FROM razvitie.positions))', [name]);
      } catch (e) { if (e.code === '23505') throw fail(400, 'Такая должность уже есть.'); throw e; }
    },
    async deletePosition(id) {
      const r = await pool.query('DELETE FROM razvitie.positions WHERE id=$1', [id]);
      if (!r.rowCount) throw fail(404, 'Должность не найдена.');
    },
    async setUserPosition(userId, positionId) {
      if (positionId && !(await one('SELECT 1 FROM razvitie.positions WHERE id=$1', [positionId]))) throw fail(400, 'Нет такой должности.');
      const r = await pool.query('UPDATE razvitie.users SET position_id=$2 WHERE id=$1', [userId, positionId]);
      if (!r.rowCount) throw fail(404, 'Пользователь не найден.');
    },

    // ---------- Для сотрудника ----------
    async list(userId) {
      await closeExpired(userId);
      const pos = await this.positionOf(userId);
      const rows = await all(
        `SELECT t.id, t.title, t.description, t.time_limit_min AS "timeLimitMin", t.pass_percent AS "passPercent",
                (SELECT count(*) FROM razvitie.test_questions q WHERE q.test_id=t.id)::int AS "questionsTotal", t.question_count AS "questionCount",
                EXISTS (SELECT 1 FROM razvitie.test_positions tp WHERE tp.test_id=t.id AND tp.position_id=$2) AS assigned,
                ARRAY(SELECT p.name FROM razvitie.test_positions tp JOIN razvitie.positions p ON p.id=tp.position_id WHERE tp.test_id=t.id ORDER BY p.ord) AS positions,
                a.best::float AS best, coalesce(a.attempts, 0) AS attempts, coalesce(a.passed, false) AS passed, a.last_at AS "lastAt",
                (SELECT id FROM razvitie.test_attempts o WHERE o.test_id=t.id AND o.user_id=$1 AND o.finished_at IS NULL ORDER BY o.started_at DESC LIMIT 1) AS "openAttempt"
         FROM razvitie.tests t
         LEFT JOIN (SELECT test_id, max(percent) AS best, count(*)::int AS attempts, bool_or(passed) AS passed, max(finished_at) AS last_at
                    FROM razvitie.test_attempts WHERE user_id=$1 AND finished_at IS NOT NULL GROUP BY test_id) a ON a.test_id = t.id
         WHERE t.published ORDER BY assigned DESC, t.title`, [userId, pos ? pos.id : null]);
      return { position: pos, tests: rows.map((t) => ({ ...t, questions: t.questionCount && t.questionCount < t.questionsTotal ? t.questionCount : t.questionsTotal, openAttempt: t.openAttempt ? Number(t.openAttempt) : null })) };
    },

    async start(userId, testId) {
      await closeExpired(userId);
      const open = await one('SELECT * FROM razvitie.test_attempts WHERE user_id=$1 AND test_id=$2 AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1', [userId, testId]);
      if (open) return view(open);   // незаконченная попытка — продолжаем её
      const t = await one('SELECT * FROM razvitie.tests WHERE id=$1 AND published', [testId]);
      if (!t) throw fail(404, 'Тест не найден или снят с публикации.');
      const qs = await all('SELECT id, text, topic, options, correct, explanation FROM razvitie.test_questions WHERE test_id=$1 ORDER BY ord', [testId]);
      if (!qs.length) throw fail(400, 'В тесте пока нет вопросов.');
      let items = shuffle(qs.slice());
      if (t.question_count && t.question_count < items.length) items = items.slice(0, t.question_count);
      const row = await one(
        `INSERT INTO razvitie.test_attempts(test_id, user_id, title, pass_percent, show_answers, items, deadline_at)
         VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(mins => $7::int) END) RETURNING *`,
        [t.id, userId, t.title, t.pass_percent, t.show_answers, JSON.stringify(items), t.time_limit_min]);
      return view(row);
    },

    async saveAnswers(userId, attemptId, answers) {
      const row = await one('SELECT * FROM razvitie.test_attempts WHERE id=$1 AND user_id=$2', [attemptId, userId]);
      if (!row) throw fail(404, 'Попытка не найдена.');
      if (row.finished_at) throw fail(409, 'Попытка уже завершена.');
      if (row.deadline_at && Date.now() > new Date(row.deadline_at).getTime() + GRACE_MS) throw fail(409, 'Время на тест вышло.');
      await pool.query('UPDATE razvitie.test_attempts SET answers=$2 WHERE id=$1', [attemptId, JSON.stringify(cleanAnswers(row.items, answers))]);
      return { ok: true };
    },

    async finish(userId, attemptId, answers) {
      return tx(async (c) => {
        const row = (await c.query('SELECT * FROM razvitie.test_attempts WHERE id=$1 AND user_id=$2 FOR UPDATE', [attemptId, userId])).rows[0];
        if (!row) throw fail(404, 'Попытка не найдена.');
        if (!row.finished_at) {
          const late = row.deadline_at && Date.now() > new Date(row.deadline_at).getTime() + GRACE_MS;
          await close(c, row, late ? null : answers);
        }
        return result((await c.query('SELECT * FROM razvitie.test_attempts WHERE id=$1', [attemptId])).rows[0]);
      });
    },

    async attempt(attemptId, userId, isAdmin) {
      const row = await one('SELECT * FROM razvitie.test_attempts WHERE id=$1', [attemptId]);
      if (!row || (row.user_id !== userId && !isAdmin)) throw fail(404, 'Попытка не найдена.');
      if (!row.finished_at) throw fail(409, 'Попытка ещё не завершена.');
      return result(row);
    },

    async mine(userId) {
      await closeExpired(userId);
      return all(`SELECT id, test_id AS "testId", title, finished_at AS "finishedAt", duration_s AS "durationS", right_count AS "right", total,
                         percent::float AS percent, passed FROM razvitie.test_attempts WHERE user_id=$1 AND finished_at IS NOT NULL ORDER BY finished_at DESC`, [userId]);
    },

    // Дашборд: уровень по направлениям — по последней попытке каждого теста (текущие знания)
    async dashboard(userId) {
      const { position, tests } = await this.list(userId);
      const rows = await all(`SELECT id, test_id, title, finished_at, duration_s, right_count, total, percent::float AS percent, passed, topics
                              FROM razvitie.test_attempts WHERE user_id=$1 AND finished_at IS NOT NULL ORDER BY finished_at`, [userId]);
      const latest = new Map();
      rows.forEach((r) => latest.set(r.test_id ?? `t:${r.title}`, r));
      const topics = new Map();
      let right = 0, total = 0;
      for (const r of latest.values()) {
        right += r.right_count; total += r.total;
        for (const t of r.topics || []) {
          const x = topics.get(t.topic) || { topic: t.topic, right: 0, total: 0 };
          x.right += t.right; x.total += t.total; topics.set(t.topic, x);
        }
      }
      const overall = total ? Math.round((right / total) * 1000) / 10 : null;
      return {
        position,
        overall, level: overall == null ? null : levelOf(overall),
        topics: [...topics.values()].map((t) => { const p = Math.round((t.right / t.total) * 100); return { ...t, percent: p, level: levelOf(p) }; }).sort((a, b) => b.percent - a.percent),
        stats: {
          attempts: rows.length,
          passedTests: new Set(rows.filter((r) => r.passed).map((r) => r.test_id ?? r.title)).size,
          best: rows.length ? Math.max(...rows.map((r) => r.percent)) : null,
          avgMinutes: rows.length ? Math.round(rows.reduce((a, r) => a + (r.duration_s || 0), 0) / rows.length / 6) / 10 : null,
        },
        timeline: rows.slice(-30).map((r) => ({ id: Number(r.id), at: r.finished_at, percent: r.percent, title: r.title, passed: r.passed })),
        assigned: tests.filter((t) => t.assigned).map((t) => ({ id: t.id, title: t.title, best: t.best, passed: t.passed, attempts: t.attempts })),
      };
    },

    // ---------- Админка ----------
    async adminTests() {
      return all(`SELECT t.id, t.title, t.published, t.time_limit_min AS "timeLimitMin", t.pass_percent AS "passPercent", t.question_count AS "questionCount", t.updated_at AS "updatedAt",
                         (SELECT count(*) FROM razvitie.test_questions q WHERE q.test_id=t.id)::int AS questions,
                         ARRAY(SELECT p.name FROM razvitie.test_positions tp JOIN razvitie.positions p ON p.id=tp.position_id WHERE tp.test_id=t.id ORDER BY p.ord) AS positions,
                         (SELECT count(*) FROM razvitie.test_attempts a WHERE a.test_id=t.id AND a.finished_at IS NOT NULL)::int AS attempts,
                         (SELECT round(avg(percent))::int FROM razvitie.test_attempts a WHERE a.test_id=t.id AND a.finished_at IS NOT NULL) AS "avgPercent"
                  FROM razvitie.tests t ORDER BY t.updated_at DESC`);
    },
    async adminTest(id) {
      const t = await one(`SELECT id, title, description, time_limit_min AS "timeLimitMin", pass_percent AS "passPercent", question_count AS "questionCount",
                                  show_answers AS "showAnswers", published FROM razvitie.tests WHERE id=$1`, [id]);
      if (!t) throw fail(404, 'Тест не найден.');
      t.positionIds = (await all('SELECT position_id FROM razvitie.test_positions WHERE test_id=$1', [id])).map((r) => r.position_id);
      t.questions = await all('SELECT id, text, topic, options, correct, explanation FROM razvitie.test_questions WHERE test_id=$1 ORDER BY ord', [id]);
      return t;
    },
    /** meta — проверенные поля теста; questions — если переданы, заменяют все вопросы. */
    async saveTest(id, meta, questions, byUser) {
      const qs = questions ? normalizeQuestions(questions, { strict: meta.published }) : null;
      return tx(async (c) => {
        let testId = id;
        const vals = [meta.title, meta.description, meta.timeLimitMin, meta.passPercent, meta.questionCount, meta.showAnswers, meta.published];
        if (id) {
          const r = await c.query(`UPDATE razvitie.tests SET title=$2, description=$3, time_limit_min=$4, pass_percent=$5, question_count=$6, show_answers=$7, published=$8, updated_at=now() WHERE id=$1`, [id, ...vals]);
          if (!r.rowCount) throw fail(404, 'Тест не найден.');
        } else {
          testId = (await c.query(`INSERT INTO razvitie.tests(title, description, time_limit_min, pass_percent, question_count, show_answers, published, created_by)
                                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [...vals, byUser])).rows[0].id;
        }
        if (meta.positionIds) {
          await c.query('DELETE FROM razvitie.test_positions WHERE test_id=$1', [testId]);
          if (meta.positionIds.length) await c.query('INSERT INTO razvitie.test_positions(test_id, position_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING', [testId, meta.positionIds]);
        }
        if (qs) {
          await c.query('DELETE FROM razvitie.test_questions WHERE test_id=$1', [testId]);
          for (const [i, q] of qs.entries()) {
            await c.query('INSERT INTO razvitie.test_questions(test_id, ord, text, topic, options, correct, explanation) VALUES ($1,$2,$3,$4,$5,$6,$7)',
              [testId, i + 1, q.text, q.topic, JSON.stringify(q.options), q.correct, q.explanation]);
          }
        }
        if (meta.published) {
          const q = (await c.query('SELECT count(*)::int AS n, min(ord) FILTER (WHERE cardinality(correct)=0) AS bad FROM razvitie.test_questions WHERE test_id=$1', [testId])).rows[0];
          if (!q.n) throw fail(400, 'Нельзя опубликовать тест без вопросов.');
          if (q.bad) throw fail(400, `Вопрос ${q.bad}: отметь правильный ответ — без этого тест не опубликовать.`);
        }
        return { id: testId };
      });
    },
    async deleteTest(id) {
      const r = await pool.query('DELETE FROM razvitie.tests WHERE id=$1', [id]);
      if (!r.rowCount) throw fail(404, 'Тест не найден.');
    },
    async results({ testId, userId } = {}) {
      return all(`SELECT a.id, a.test_id AS "testId", a.title, a.finished_at AS "finishedAt", a.duration_s AS "durationS", a.right_count AS "right", a.total,
                         a.percent::float AS percent, a.passed, u.id AS "userId", u.full_name AS "user", p.name AS position
                  FROM razvitie.test_attempts a JOIN razvitie.users u ON u.id=a.user_id LEFT JOIN razvitie.positions p ON p.id=u.position_id
                  WHERE a.finished_at IS NOT NULL AND ($1::int IS NULL OR a.test_id=$1) AND ($2::int IS NULL OR a.user_id=$2)
                  ORDER BY a.finished_at DESC LIMIT 2000`, [testId || null, userId || null]);
    },
    async deleteAttempt(id) {
      const r = await pool.query('DELETE FROM razvitie.test_attempts WHERE id=$1', [id]);
      if (!r.rowCount) throw fail(404, 'Результат не найден.');
    },
    /** Чистка истории: по тесту, по сотруднику, по обоим или вся. */
    async clearAttempts({ testId, userId }) {
      const r = await pool.query('DELETE FROM razvitie.test_attempts WHERE ($1::int IS NULL OR test_id=$1) AND ($2::int IS NULL OR user_id=$2)', [testId || null, userId || null]);
      return { deleted: r.rowCount };
    },
  };
}

module.exports = { testsStore };
