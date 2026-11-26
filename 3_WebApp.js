/**
 * [모듈 3] 3_WebApp.gs
 * 구독 웹앱.
 *  - 기본: 웹앱 링크(…/exec)를 아는 사람은 누구나 등록할 수 있습니다(INVITE_CODE 비움).
 *  - 링크가 퍼졌을 때: makeInviteLink()를 실행하면 그때부터 …/exec?k=코드 링크로만 등록됩니다.
 *    다시 코드 없이 쓰려면 Script Properties에서 INVITE_CODE를 지우세요.
 *  - ALLOWED_EMAILS에 있는 사람은 코드 없이도 등록할 수 있습니다(선택).
 *  - 과목별 색이 보이도록 쓰기(writer) 권한을 주고, 실수로 바꾼 일정은 7_Guard.gs가 되돌립니다.
 *  - 한 사람은 한 학년만: 다른 학년 캘린더 권한은 자동으로 해제합니다.
 */

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const MEMBER_ROLE = 'writer';

function doGet(e) {
  // 초대 코드는 서버에서 URL(?k=)로 바로 읽어 페이지에 넣습니다(브라우저 쪽 읽기 실패 대비)
  const t = HtmlService.createTemplateFromFile('Index');
  t.inviteCode = cleanCode_(e && e.parameter && e.parameter.k);
  return t.evaluate()
    .setTitle('GSC 시간표 & 공지 자동 캘린더')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0');
}

/** google.script.run에서 호출되는 공개 함수. 내부 오류는 방문자에게 노출하지 않습니다. */
function registerStudentEmail(email, grade, forceReinvite, inviteCode) {
  try {
    return registerStudentEmail_(email, grade, Boolean(forceReinvite), String(inviteCode || ''));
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

/** 초대 코드는 영문 소문자·숫자만 씁니다. 공백이나 다른 문자는 버립니다. */
function cleanCode_(code) {
  return String(code || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isValidInvite_(code) {
  const expected = cleanCode_(PropertiesService.getScriptProperties().getProperty('INVITE_CODE'));
  return Boolean(expected) && cleanCode_(code) === expected;
}

/** ALLOWED_EMAIL_DOMAINS가 설정돼 있으면 그 도메인만 허용(선택). 비어 있으면 모두 허용. */
function isAllowedDomain_(email) {
  const domains = (PropertiesService.getScriptProperties().getProperty('ALLOWED_EMAIL_DOMAINS') || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return !domains.length || domains.indexOf(email.split('@')[1]) !== -1;
}

function aclPath_(calendarId, email) {
  return `/calendars/${enc_(calendarId)}/acl/${enc_('user:' + email)}`;
}

function registerStudentEmail_(email, grade, forceReinvite, inviteCode) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(cleanEmail)) {
    return { ok: false, message: '올바른 이메일 주소를 입력해 주세요.' };
  }
  if (!isAllowedEmail_(cleanEmail)) {
    // INVITE_CODE가 비어 있으면 링크(/exec)만 있으면 누구나 등록 가능. 설정돼 있을 때만 ?k= 확인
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

  const targetGrade = [1, 2, 3].indexOf(Number(grade)) !== -1 ? Number(grade) : 1;
  const calendarId = getCalendarIdByGrade_(targetGrade);
  if (!calendarId) {
    return { ok: false, message: `${targetGrade}학년 캘린더가 아직 준비되지 않았습니다. 관리자에게 알려 주세요.` };
  }

  // 전체 등록 속도 제한: 10분에 60건
  if (!rateLimit_('reg:all', 60, 600)) {
    return { ok: false, message: '요청이 많습니다. 몇 분 뒤 다시 시도해 주세요.' };
  }

  const removedGrades = removeFromOtherGrades_(cleanEmail, targetGrade);
  const path = aclPath_(calendarId, cleanEmail);
  const existing = calApi_('get', path, null, null, true);
  const role = existing ? existing.role : null;
  const base = {
    ok: true,
    email: cleanEmail,
    grade: targetGrade,
    removedGrades: removedGrades,
    addUrl: 'https://calendar.google.com/calendar/r?cid=' +
      enc_(Utilities.base64Encode(calendarId).replace(/=+$/, ''))
  };

  if (role === 'owner' || (role === MEMBER_ROLE && !forceReinvite)) {
    return Object.assign(base, { status: 'ALREADY_REGISTERED' });
  }

  // 읽기 전용으로 등록돼 있던 사람은 초대 메일 없이 권한만 올립니다.
  if (role && role !== MEMBER_ROLE && !forceReinvite) {
    calApi_('patch', path, { role: MEMBER_ROLE }, { sendNotifications: false });
    return Object.assign(base, { status: 'ADDED' });
  }

  if (role && forceReinvite) {
    // 같은 주소로 초대 메일을 반복 발송하지 못하게 1시간에 1번만 허용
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

/** 다른 학년 캘린더에 남아 있는 이 사람의 권한을 해제하고, 해제한 학년 목록을 반환합니다. */
function removeFromOtherGrades_(email, keepGrade) {
  if (email === ownerEmail_()) return []; // 소유자는 세 캘린더를 모두 소유
  const removed = [];
  for (const g of [1, 2, 3]) {
    if (g === keepGrade) continue;
    const calId = getCalendarIdByGrade_(g);
    if (!calId) continue;
    const path = aclPath_(calId, email);
    const rule = calApi_('get', path, null, null, true);
    if (rule && rule.role !== 'owner') {
      calApi_('delete', path, null, null, true);
      removed.push(g);
    }
  }
  return removed;
}

/** CacheService 기반의 간단한 속도 제한. 허용되면 true. */
function rateLimit_(key, max, windowSec) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key) || '0');
  if (n >= max) return false;
  cache.put(key, String(n + 1), windowSec);
  return true;
}

/**
 * [관리자용] 새 초대 코드를 만들고 공유할 링크를 로그로 보여 줍니다.
 * 링크가 원치 않는 곳에 퍼졌을 때 다시 실행하면, 예전 링크로는 새로 등록할 수 없습니다.
 * (이미 등록한 사람의 권한은 그대로. 내보내려면 구글 캘린더 → 설정 → 특정 사용자와 공유에서 삭제)
 */
function makeInviteLink() {
  requireOwner_();
  const code = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  PropertiesService.getScriptProperties().setProperty('INVITE_CODE', code);
  console.log(`✅ 새 초대 코드: ${code}`);
  console.log(`공유할 링크: (웹앱 배포 URL)?k=${code}`);
  console.log('웹앱 배포 URL은 배포 → 배포 관리에서 "/exec"로 끝나는 주소를 복사하세요.');
}

/**
 * [관리자용] 등록된 사람의 권한을 정리합니다.
 *  - 읽기 전용으로 남아 있는 사람 → 쓰기 권한으로 올림 (과목별 색이 보이도록)
 *  - 여러 학년에 등록된 사람은 로그로 알려 줌
 */
function syncAccessRoles() {
  requireOwner_();
  const owner = ownerEmail_();
  const gradesByEmail = {};
  let up = 0;

  for (const g of [1, 2, 3]) {
    const calId = getCalendarIdByGrade_(g);
    if (!calId) continue;
    let pageToken = null;
    do {
      const r = calApi_('get', `/calendars/${enc_(calId)}/acl`, null, { pageToken: pageToken, maxResults: 250 });
      for (const rule of r.items || []) {
        if (!rule.scope || rule.scope.type !== 'user') continue;
        const email = String(rule.scope.value).toLowerCase();
        if (email === owner || rule.role === 'owner') continue;
        (gradesByEmail[email] = gradesByEmail[email] || []).push(g);
        if (rule.role === 'reader') {
          calApi_('patch', `/calendars/${enc_(calId)}/acl/${enc_(rule.id)}`, { role: MEMBER_ROLE }, { sendNotifications: false });
          up++;
        }
      }
      pageToken = r.nextPageToken;
    } while (pageToken);
  }

  const multi = Object.keys(gradesByEmail).filter(e => gradesByEmail[e].length > 1);
  console.log(`✅ 권한 정리 완료: 읽기 전용 → 쓰기로 올림 ${up}건`);
  multi.forEach(e => console.log(`⚠️ 여러 학년에 등록됨: ${e} → ${gradesByEmail[e].join(', ')}학년 (웹앱에서 다시 등록하면 한 학년만 남습니다)`));
}
