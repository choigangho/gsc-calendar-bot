/**
 * [모듈 1] 1_Config.gs
 * 상수, 설정 읽기, 초기 세팅(setupConfig), 트리거 관리 (GSC 1학년 전용 + 개인 청소 분리)
 *
 * ⚠️ 시크릿(Slack 토큰, Gemini 키)은 코드에 두지 않습니다. Script Properties에만 저장하세요.
 * ⚠️ Apps Script에서는 이름이 `_`로 끝나지 않는 최상위 함수를 웹앱 방문자가
 *    google.script.run으로 호출할 수 있습니다. 내부 함수는 모두 `_`로 끝납니다.
 */

const ENTRY_YEAR = 2026; // 26학번
const TZ = 'Asia/Seoul';
const DEFAULT_CALENDAR_ID_GRADE_1 = '242f38cd3bdd94195bf3f9b67572fe96bfe3c64e4d7527288200d5331117b2d7@group.calendar.google.com';
const MASTER_CALENDAR_SUMMARY = 'GSC (편집용)';
const DEFAULT_GEMINI_MODEL = 'gemini-3.6-flash';
const GEMINI_FALLBACK_MODELS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const DEFAULT_OWNER_KEYWORDS = ['최강호', '2623123']; // Script Properties의 OWNER_NAME / OWNER_STUDENT_ID로 확장 가능
const TRIGGER_HANDLER = 'pollSlack';
const GUARD_TRIGGER_HANDLER = 'runGuardTrigger';
const TRIGGER_MIGRATE_KEY = 'TRIGGER_MIGRATE_VERSION';
const TRIGGER_MIGRATE_VERSION = '2026-12-08-1m-5m';

// 학과 공지 채널 + 관리자 나와의 채팅(DM은 @캘린더/@개인 으로 시작하는 글만 처리)
const PRIMARY_CHANNEL_ID = 'C0B068U7C7P';            // 26학번(1학년) 전용 공지
const ANNOUNCEMENT_CHANNEL_IDS = ['C0B068U7C7P', 'C0A4YETPNDP'];
const OWNER_DM_CHANNEL_ID = 'D0AJ30YMW1L';           // 나와의 채팅 (@캘린더/@개인 메모용)

const DEFAULT_STYLE_GUIDE = [
  '- 💻 프로그래밍 (약칭: 프로그래밍, 담당: 신현호 교수님, 기본 강의실: 영진전문대학교 창조관 405호) -> colorId: "9" (파랑)',
  '- 🤖 AI시대의직업윤리 (약칭: 직업윤리/AI직업윤리, 담당: 정영철 교수님, 기본 강의실: 영진전문대학교 창조관 405호) -> colorId: "1" (라벤더)',
  '- 🚀 캡스톤디자인 (약칭: 캡스톤, 담당: 정영철 교수님, 기본 강의실: 영진전문대학교 창조관 405호) -> colorId: "3" (보라)',
  '- 📐 인공지능기초수학 (약칭: 기초수학/인공지능수학/수학, 담당: 전상표 교수님, 기본 강의실: 영진전문대학교 창조관 405호) -> colorId: "7" (청록)',
  '- 🇯🇵 일본어 특강 (약칭: 일특, 담당: 황수지/코이케/박민정 선생님) -> colorId: "5" (노랑)',
  '- 🗣️ 일본어회화 (약칭: 회화/일본어회화, 담당: 후까 가요꼬 교수님) -> colorId: "4" (분홍)',
  '- 📖 일본어문법 (약칭: 문법/일본어문법, 담당: 박민정 교수님) -> colorId: "2" (초록)',
  '- 📝 [시험] 또는 ⏰ [마감] (JPT, JLPT, 중간/기말고사, 과제/신청 마감 등) -> colorId: "11" (빨강)',
  '- 📚 학사일정 / 방학 / 행사 / 특강 / 취업캠프 / 오리엔테이션 -> colorId: "6" (주황)',
  '- 🧹 [청소] (관리자 본인에게 해당하는 개인 청소 당번만 개인 캘린더로 등록) -> colorId: "10" (초록)'
].join('\n');

// Slack 동기화에 꼭 필요한 Script Properties
const REQUIRED_PROPS = ['SLACK_TOKEN', 'SLACK_CHANNEL_IDS', 'GEMINI_API_KEY', 'OWNER_SLACK_USER_ID', 'SLACK_WORKSPACE_URL'];

/** Slack 동기화용 설정을 한 번에 읽습니다. 빠진 값이 있으면 바로 에러를 냅니다. */
function cfg_() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const missing = REQUIRED_PROPS.filter(k => !all[k]);
  if (missing.length) {
    throw new Error('Script Properties에 다음 값이 없습니다: ' + missing.join(', '));
  }
  const ownerKeywords = [all.OWNER_NAME, all.OWNER_STUDENT_ID]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const channelIds = all.SLACK_CHANNEL_IDS.split(',').map(s => s.trim()).filter(Boolean);
  if (OWNER_DM_CHANNEL_ID && channelIds.indexOf(OWNER_DM_CHANNEL_ID) === -1) {
    channelIds.push(OWNER_DM_CHANNEL_ID);
  }

  return {
    props: props,
    slackToken: all.SLACK_TOKEN,
    channelIds: channelIds,
    geminiKey: all.GEMINI_API_KEY,
    geminiModel: all.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    ownerSlackId: all.OWNER_SLACK_USER_ID,
    ownerKeywords: ownerKeywords.length ? ownerKeywords : DEFAULT_OWNER_KEYWORDS.slice(),
    workspaceUrl: all.SLACK_WORKSPACE_URL.replace(/\/+$/, ''),
    ownerEmail: Session.getEffectiveUser().getEmail().toLowerCase()
  };
}

/**
 * 관리자가 편집기에서 직접 실행할 때만 통과합니다.
 * 웹앱 방문자가 google.script.run으로 관리자용 함수를 호출하는 것을 막습니다.
 */
function requireOwner_() {
  const active = String(Session.getActiveUser().getEmail() || '').toLowerCase();
  const owner = Session.getEffectiveUser().getEmail().toLowerCase();
  if (!active || active !== owner) {
    throw new Error('관리자 계정으로 Apps Script 편집기에서만 실행할 수 있습니다.');
  }
}

/** 1학년 공유 캘린더 ID (구독자 배포용 GSC) */
function getSharedCalendarId_() {
  const props = PropertiesService.getScriptProperties();
  return props.getProperty('CALENDAR_ID_1') || DEFAULT_CALENDAR_ID_GRADE_1;
}

/** 관리자 전용 비공개 마스터 캘린더 ID (GUI 자유 편집 + 봇 작업 공간) */
function getMasterCalendarId_() {
  const props = PropertiesService.getScriptProperties();
  return props.getProperty('MASTER_CALENDAR_ID') || '';
}

/** 봇과 운영자가 실제로 읽고 쓰는 작업 캘린더 ID (마스터 준비 전에는 공유 캘린더로 폴백) */
function getWorkCalendarId_() {
  return getMasterCalendarId_() || getSharedCalendarId_();
}

/** 관리자 개인 기본 캘린더 ID (청소 당번 등 개인 일정용) */
function getPersonalCalendarId_() {
  return 'primary';
}

/** 하위 호환용: 1학년 캘린더만 반환 (2·3학년 미사용) */
function getCalendarIdByGrade_(grade) {
  return Number(grade) === 1 ? getSharedCalendarId_() : null;
}

/**
 * [초기 1회 실행] 1학년 캘린더 준비, 공개 읽기 해제, 5분 트리거 등록.
 * 여러 번 실행해도 안전합니다(이미 있는 캘린더는 재사용).
 */
function setupConfig() {
  requireOwner_();
  const props = PropertiesService.getScriptProperties();
  const calId = getSharedCalendarId_();
  props.setProperty('CALENDAR_ID_1', calId);

  const meta = {
    summary: 'GSC',
    description: '영진전문대학교 글로벌시스템융합과(GSC) 시간표 및 공지 자동화 캘린더 (자동 복구 보호 중)',
    timeZone: TZ
  };
  const existing = calId ? calApi_('get', `/calendars/${enc_(calId)}`, null, null, true) : null;
  if (existing) {
    calApi_('patch', `/calendars/${enc_(calId)}`, meta);
  } else {
    const created = calApi_('post', '/calendars', meta);
    props.setProperty('CALENDAR_ID_1', created.id);
  }
  disablePublicReaderRule_(props.getProperty('CALENDAR_ID_1'));

  if (!props.getProperty('GRADE_OFFSET')) props.setProperty('GRADE_OFFSET', '0');
  ensureTrigger_();

  try {
    cfg_();
    console.log('✅ 1학년 캘린더 준비 및 5분 트리거 등록 완료');
  } catch (e) {
    console.warn('⚠️ 캘린더는 준비됐지만 Slack 동기화 설정이 비어 있습니다: ' + e.message);
  }
}

function disablePublicReaderRule_(calendarId) {
  if (!calendarId) return;
  calApi_('delete', `/calendars/${enc_(calendarId)}/acl/default`, null, null, true);
}

function ensureTrigger_() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    ScriptApp.deleteTrigger(t);
  }
  ScriptApp.newTrigger(TRIGGER_HANDLER).timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger(GUARD_TRIGGER_HANDLER).timeBased().everyMinutes(5).create();
  PropertiesService.getScriptProperties().setProperty(TRIGGER_MIGRATE_KEY, TRIGGER_MIGRATE_VERSION);
  console.log('✅ 트리거 설정 완료: pollSlack(1분마다) + runGuardTrigger(5분마다)');
}

function getOwnerAcademicGrade_(props) {
  const fixed = props.getProperty('FIXED_GRADE');
  if (fixed && !isNaN(Number(fixed))) return Number(fixed);
  const now = new Date();
  const kstYear = Number(Utilities.formatDate(now, TZ, 'yyyy'));
  const kstMonth = Number(Utilities.formatDate(now, TZ, 'M'));
  const academicYear = kstMonth >= 3 ? kstYear : kstYear - 1;
  const offset = Number(props.getProperty('GRADE_OFFSET') || '0');
  return Math.max(1, Math.min(3, academicYear - ENTRY_YEAR + 1 + offset));
}
