/**
 * [모듈 2] 2_Api.gs
 * Google Calendar REST / Slack Web API / Gemini 호출 헬퍼.
 * 모든 호출이 실패하면 예외를 던집니다(조용히 빈 배열을 반환하지 않음).
 */

function enc_(s) {
  return encodeURIComponent(s);
}

function toQuery_(q) {
  return Object.keys(q || {})
    .filter(k => q[k] !== undefined && q[k] !== null && q[k] !== '')
    .flatMap(k => [].concat(q[k]).map(v => enc_(k) + '=' + enc_(v)))
    .join('&');
}

/** Calendar API v3 호출. allowMissing=true면 404/410일 때 null을 반환합니다. */
function calApi_(method, path, body, query, allowMissing) {
  let url = 'https://www.googleapis.com/calendar/v3' + path;
  const qs = toQuery_(query);
  if (qs) url += '?' + qs;

  const opt = {
    method: method,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  };
  if (body) {
    opt.contentType = 'application/json';
    opt.payload = JSON.stringify(body);
  }

  const res = UrlFetchApp.fetch(url, opt);
  const code = res.getResponseCode();
  if (allowMissing && (code === 404 || code === 410)) return null;
  if (code >= 300) {
    throw new Error(`Calendar API ${method.toUpperCase()} ${path} → ${code}: ${res.getContentText().slice(0, 300)}`);
  }
  const text = res.getContentText();
  return text ? JSON.parse(text) : {};
}

/** events.list 전체 페이지를 모읍니다. */
function listEvents_(calendarId, query) {
  const items = [];
  let pageToken = null;
  do {
    const q = Object.assign({ singleEvents: true, maxResults: 250 }, query, { pageToken: pageToken });
    const r = calApi_('get', `/calendars/${enc_(calendarId)}/events`, null, q);
    items.push.apply(items, r.items || []);
    pageToken = r.nextPageToken;
  } while (pageToken);
  return items;
}

/** Slack Web API 호출. GET은 쿼리스트링, POST는 JSON 본문. */
function slackApi_(token, method, params, httpMethod) {
  const isGet = (httpMethod || 'get') === 'get';
  let url = 'https://slack.com/api/' + method;
  const opt = {
    method: isGet ? 'get' : 'post',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true
  };
  if (isGet) {
    const qs = toQuery_(params);
    if (qs) url += '?' + qs;
  } else {
    opt.contentType = 'application/json; charset=utf-8';
    opt.payload = JSON.stringify(params || {});
  }

  const res = UrlFetchApp.fetch(url, opt);
  if (res.getResponseCode() === 429) throw new Error(`Slack ${method}: rate limited`);
  const data = JSON.parse(res.getContentText());
  if (!data.ok) throw new Error(`Slack ${method} 오류: ${data.error}`);
  return data;
}

/** Gemini generateContent. API 키는 URL이 아니라 헤더로 보냅니다(로그에 키가 남지 않게). */
function geminiGenerate_(c, payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${enc_(c.geminiModel)}:generateContent`;
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': c.geminiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error(`Gemini API 오류 (${res.getResponseCode()}): ${res.getContentText().slice(0, 300)}`);
  }
  const body = JSON.parse(res.getContentText());
  const parts = (body.candidates && body.candidates[0] && body.candidates[0].content &&
    body.candidates[0].content.parts) || [];
  const textPart = parts.filter(p => !p.thought && typeof p.text === 'string').pop() || parts[0];
  const raw = textPart && textPart.text;
  if (!raw) throw new Error('Gemini 응답이 비어 있습니다: ' + JSON.stringify(body).slice(0, 300));
  const cleaned = String(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(cleaned);
}
