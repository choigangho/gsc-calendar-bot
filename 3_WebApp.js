/**
 * [모듈 3] 3_WebApp.gs
 * GSC 1학년 구독 웹앱.
 *  - 기본: 웹앱 링크(…/exec)를 아는 사람은 누구나 등록할 수 있습니다(INVITE_CODE 비움).
 *  - 링크가 퍼졌을 때: makeInviteLink()를 실행하면 그때부터 …/exec?k=코드 링크로만 등록됩니다.
 *  - 과목별 색이 보이도록 쓰기(writer) 권한을 주고, 실수로 바꾼 일정은 7_Guard.js가 되돌립니다.
 */

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const MEMBER_ROLE = 'writer';

function doGet(e) {
  const t = HtmlService.createTemplateFromFile('Index');
  t.inviteCode = cleanCode_(e && e.parameter && e.parameter.k);
  return t.evaluate()
    .setTitle('GSC 1학년 시간표 & 공지 자동 캘린더')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0');
}

/** google.script.run에서 호출되는 공개 함수. 내부 오류는 방문자에게 노출하지 않습니다. */
function registerStudentEmail(email, grade, forceReinvite, inviteCode) {
  try {
    return registerStudentEmail_(email, Boolean(forceReinvite), String(inviteCode || ''));
  } catch (e) {
    console.error('registerStudentEmail 실패: ' + e.message);
    return { ok: false, message: '일시적인 오류입니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function ownerEmail_() {
  return Session.getEffectiveUser().getEmail().toLowerCase();
}

function allowedEmails_() {
  return (PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAILS') || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function isAllowedEmail_(email) {
  const e = String(email || '').toLowerCase();
  return e === ownerEmail_() || allowedEmails_().indexOf(e) !== -1;
}

function cleanCode_(code) {
  return String(code || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isValidInvite_(code) {
  const expected = cleanCode_(PropertiesService.getScriptProperties().getProperty('INVITE_CODE'));
  return Boolean(expected) && cleanCode_(code) === expected;
}

function isAllowedDomain_(email) {
  const domains = (PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAIL_DOMAINS') || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return !domains.length || domains.indexOf(email.split('@')[1]) !== -1;
}

function aclPath_(calendarId, email) {
  return `/calendars/${enc_(calendarId)}/acl/${enc_('user:' + email)}`;
}

function registerStudentEmail_(email, forceReinvite, inviteCode) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(cleanEmail)) {
    return { ok: false, message: '올바른 이메일 주소를 입력해 주세요.' };
  }
  if (!isAllowedEmail_(cleanEmail)) {
    const inviteOn = Boolean(cleanCode_(PropertiesService.getScriptProperties().getProperty('INVITE_CODE')));
    if (inviteOn && !cleanCode_(inviteCode)) {
      return { ok: false, message: '초대 코드가 없는 주소로 접속했습니다. 공유받은 링크(…/exec?k=…)를 그대로 열어 주세요.' };
    }
    if (inviteOn && !isValidInvite_(inviteCode)) {
      console.warn('초대 코드 불일치: 받은 코드 길이 ' + cleanCode_(inviteCode).length);
      return { ok: false, message: '초대 링크가 올바르지 않거나 만료되었습니다. 링크를 공유해 준 사람에게 새 링크를 받아 주세요.' };
    }
    if (!isAllowedDomain_(cleanEmail)) {
      return { ok: false, message: '등록할 수 없는 메일 주소입니다. 학교 계정(@g.yju.ac.kr) 등 안내받은 주소로 등록해 주세요.' };
    }
  }

  const calendarId = getSharedCalendarId_();
  if (!calendarId) {
    return { ok: false, message: '1학년 캘린더가 아직 준비되지 않았습니다. 관리자에게 알려 주세요.' };
  }

  if (!rateLimit_('reg:all', 60, 600)) {
    return { ok: false, message: '요청이 많습니다. 몇 분 뒤 다시 시도해 주세요.' };
  }

  const path = aclPath_(calendarId, cleanEmail);
  const existing = calApi_('get', path, null, null, true);
  const role = existing ? existing.role : null;
  const base = {
    ok: true,
    email: cleanEmail,
    grade: 1,
    removedGrades: [],
    addUrl: 'https://calendar.google.com/calendar/r?cid=' +
      enc_(Utilities.base64Encode(calendarId).replace(/=+$/, ''))
  };

  if (role === 'owner' || (role === MEMBER_ROLE && !forceReinvite)) {
    return Object.assign(base, { status: 'ALREADY_REGISTERED' });
  }

  if (role && role !== MEMBER_ROLE && !forceReinvite) {
    calApi_('patch', path, { role: MEMBER_ROLE }, { sendNotifications: false });
    return Object.assign(base, { status: 'ADDED' });
  }

  if (role && forceReinvite) {
    if (!rateLimit_('reinvite:' + cleanEmail, 1, 3600)) {
      return { ok: false, message: '초대 메일 재발송은 1시간에 한 번만 가능합니다. 메일함(스팸함 포함)을 확인해 주세요.' };
    }
    calApi_('delete', path, null, null, true);
  }

  try {
    calApi_('post', `/calendars/${enc_(calendarId)}/acl`,
      { role: MEMBER_ROLE, scope: { type: 'user', value: cleanEmail } },
      { sendNotifications: true });
  } catch (e) {
    console.warn(`ACL 등록 실패 (${cleanEmail}): ${e.message}`);
    return { ok: false, message: '권한 등록에 실패했습니다. 실제로 사용 중인 구글 계정인지 확인해 주세요.' };
  }

  return Object.assign(base, { status: 'ADDED' });
}

function rateLimit_(key, max, windowSec) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key) || '0');
  if (n >= max) return false;
  cache.put(key, String(n + 1), windowSec);
  return true;
}

function makeInviteLink() {
  requireOwner_();
  const code = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  PropertiesService.getScriptProperties().setProperty('INVITE_CODE', code);
  console.log(`✅ 새 초대 코드: ${code}`);
  console.log(`공유할 링크: (웹앱 배포 URL)?k=${code}`);
}

function syncAccessRoles() {
  requireOwner_();
  const owner = ownerEmail_();
  const calId = getSharedCalendarId_();
  if (!calId) return;
  let up = 0;
  let pageToken = null;
  do {
    const r = calApi_('get', `/calendars/${enc_(calId)}/acl`, null, { pageToken: pageToken, maxResults: 250 });
    for (const rule of r.items || []) {
      if (!rule.scope || rule.scope.type !== 'user') continue;
      const email = String(rule.scope.value).toLowerCase();
      if (email === owner || rule.role === 'owner') continue;
      if (rule.role === 'reader') {
        calApi_('patch', `/calendars/${enc_(calId)}/acl/${enc_(rule.id)}`, { role: MEMBER_ROLE }, { sendNotifications: false });
        up++;
      }
    }
    pageToken = r.nextPageToken;
  } while (pageToken);
  console.log(`✅ 1학년 권한 정리 완료: 읽기 전용 → 쓰기로 올림 ${up}건`);
}
