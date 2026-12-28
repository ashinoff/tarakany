'use strict';

// Вход через Платформу (web-desktop): она присылает Keycloak-токен, сервер проверяет
// его подпись по ключам Keycloak (JWKS) — за тесты и задачи начисляются монетки, так
// что «нарисовать» себе пользователя нельзя. Из токена берём ФИО для ника.
//
// AUTH_DISABLED=true (только не в production) — вход без платформы под тестовым
// пользователем, для разработки.

const KEYCLOAK_URL = (process.env.KEYCLOAK_URL || 'https://keycloak-waw-ashinoff.waw0.amvera.tech').replace(/\/+$/, '');
const REALM = process.env.KEYCLOAK_REALM || 'platform';
const ISSUER = `${KEYCLOAK_URL}/realms/${REALM}`;
// Keycloak пишет в iss свой основной адрес. С 24.12.2026 ходили в него по .amvera.dev,
// 28.12.2026 .dev пропал из DNS и вернулся .tech — список issuer оставлен на случай нового переезда.
const ISSUERS = [...new Set([ISSUER, `https://keycloak-waw-ashinoff.waw0.amvera.tech/realms/${REALM}`])];
const CLIENTS = (process.env.KEYCLOAK_CLIENTS || 'web-desktop').split(',').map((s) => s.trim()).filter(Boolean);
const AUTH_DISABLED = process.env.AUTH_DISABLED === 'true' && process.env.NODE_ENV !== 'production';
const NICK_MAX = 24;

// Запасная копия публичных ключей realm (снята с JWKS; публичные — не секрет).
// Нужна, когда Keycloak недоступен из региона (сбой 24.12.2026: msk1 не видел
// waw0, вход висел ~40 с и падал). При ротации ключей — обновить файл.
const SAVED_JWKS = (() => {
  try { return require('./keycloak_jwks.json'); } catch { return null; }
})();
// После сбоя сети не ходим в Keycloak 5 минут — иначе каждый запрос ждёт таймаут.
const RETRY_MS = 5 * 60 * 1000;

let jwks = null;
async function verifier() {
  const { createRemoteJWKSet, createLocalJWKSet, jwtVerify } = await import('jose');
  if (!jwks) {
    const remote = createRemoteJWKSet(new URL(`${ISSUER}/protocol/openid-connect/certs`), { timeoutDuration: 5000 });
    const saved = SAVED_JWKS ? createLocalJWKSet(SAVED_JWKS) : null;
    let failedAt = 0;
    jwks = async (header, token) => {
      if (saved && Date.now() - failedAt < RETRY_MS) return saved(header, token);
      try {
        return await remote(header, token);
      } catch (err) {
        // Нет нужного ключа при живом Keycloak — честный отказ, а не сбой сети.
        if (!saved || err.code === 'ERR_JWKS_NO_MATCHING_KEY') throw err;
        failedAt = Date.now();
        console.warn(`⚠️ JWKS недоступен по ${ISSUER} (${err.code || err.name}) — использую сохранённые ключи`);
        return saved(header, token);
      }
    };
  }
  return (token) => jwtVerify(token, jwks, { issuer: ISSUERS });
}

/** «Иванов Иван Иванович» → «Иванов И.И.» (ник на трассе и в таблицах). */
function nickOf(claims) {
  const words = String(claims.name || '').trim().split(/\s+/).filter(Boolean);
  const surname = String(claims.family_name || words[0] || '').trim();
  const first = String(claims.given_name || (words[0] === surname ? words[1] : words[0]) || '').trim();
  // отчество: отдельное поле или третье слово полного имени (не фамилия и не имя)
  const middle = String(claims.middle_name || (words.length >= 3 ? words.find((w) => w !== surname && w !== first) : '') || '').trim();
  const initials = [first, middle].filter(Boolean).map((w) => `${w[0].toUpperCase()}.`).join('');
  const nick = surname ? `${surname}${initials ? ` ${initials}` : ''}` : String(claims.preferred_username || '').trim();
  return nick.slice(0, NICK_MAX) || 'Таракан';
}

function fullNameOf(claims) {
  const fromParts = [claims.family_name, claims.given_name, claims.middle_name].filter(Boolean).join(' ').trim();
  return String(claims.name || fromParts || claims.preferred_username || '').trim().slice(0, 200);
}

class AuthError extends Error {}

/** Заголовок «Bearer …» или сам токен → { sub, fullName, nick, email }. */
async function identify(tokenOrHeader) {
  const raw = String(tokenOrHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!raw) {
    if (AUTH_DISABLED) return { sub: 'dev', fullName: 'Тестов Тест Тестович', nick: 'Тестов Т.Т.', email: 'dev@razvitie.local', roles: ['admin'] };
    throw new AuthError('Открой «Развитие» через платформу — вход по учётной записи платформы.');
  }
  let payload;
  try {
    ({ payload } = await (await verifier())(raw));
  } catch {
    throw new AuthError('Вход устарел — обнови страницу платформы.');
  }
  if (CLIENTS.length && payload.azp && !CLIENTS.includes(payload.azp)) throw new AuthError('Токен выдан другому приложению.');
  const roles = (payload.realm_access && Array.isArray(payload.realm_access.roles)) ? payload.realm_access.roles : [];
  return { sub: String(payload.sub), fullName: fullNameOf(payload), nick: nickOf(payload), email: payload.email || null, roles };
}

module.exports = { identify, AuthError, nickOf, fullNameOf, AUTH_DISABLED, NICK_MAX };
