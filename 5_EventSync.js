/**
 * [모듈 5] 5_EventSync.gs
 * 슬랙 메시지 → Gemini 추출 → 학년별 캘린더 반영.
 *
 * 멱등성: 이 메시지로 만든 일정에는 extendedProperties.private.slackKey = "<채널>:<ts>"를 붙입니다.
 * 같은 메시지를 다시 처리하면(재시도 등) 먼저 그 slackKey가 붙은 일정을 정리하고 새로 만듭니다.
 * → LLM이 제목을 조금 다르게 뽑아도 중복 일정이 생기지 않습니다.
 *
 * 일정 기준 매칭: "같은 일정인가"를 출처가 아니라 일정 자체(날짜·시간 + [보강] 같은 태그 + 과목명)로 판단합니다.
 *  - 추가: 같은 일정이 이미 있으면(손으로 넣었거나 다른 공지에서 만든 것) 새로 만들지 않고 출처만 연결
 *  - 변경(MOVE)·취소(DELETE): 원래 일정 후보가 정확히 1개일 때만 반영, 아니면 건드리지 않고 '확인 필요'로 알림
 *  - 출처는 extendedProperties.private["src_<채널>_<ts>"] = "1" 로 여러 개 붙습니다.
 *  - LLM은 교시(periods)만 주고, 시각 계산은 코드가 합니다.
 */

const CANCEL_MARKER_PREFIX = '\n\n[휴강 공지 반영 ';

function syncMessage_(ctx, channelId, msg) {
  const extraction = extractEventsWithGemini_(ctx, channelId, msg);
  const slackKey = channelId + ':' + msg.ts;
  const link = permalink_(ctx.c, channelId, msg.ts);

  // 1) 먼저 전부 검증: 형식 오류가 하나라도 있으면 캘린더를 건드리기 전에 재시도 큐로 보냄
  const events = extraction.hasAnySchedule ? (extraction.events || []) : [];
  const checked = events.map(ev => {
    fillTimesFromPeriods_(ev); // 교시 → 시각 계산 및 다일 일정 정규화
    return { ev: ev, problem: validateEvent_(ev) };
  });
  const formatErrors = checked.filter(x => x.problem && /형식 오류/.test(x.problem));
  if (formatErrors.length) {
    throw new Error('Gemini 출력 형식 오류: ' + formatErrors.map(x => x.problem).join(' / '));
  }

  // 2) 이 메시지로 전에 만든 일정 정리(재처리 대비)
  for (const g of [1, 2, 3]) {
    const calId = getCalendarIdByGrade_(g);
    if (calId) removePreviousSync_(calId, slackKey, g);
  }

  const applied = [];
  if (!extraction.hasAnySchedule) return { applied: applied, reason: extraction.summaryReason };
  const source = sourceText_(ctx.c, channelId, msg.ts, link); // "출처: #채널명 · 날짜(요일) 시각" + 링크

  // 3) 취소 → 휴강 → 변경 → 추가 순서로 반영 (같은 공지 안의 '취소 후 다시 잡기'가 꼬이지 않게)
  checked.sort((a, b) => actionOrder_(a.ev.action) - actionOrder_(b.ev.action));
  for (const item of checked) {
    const ev = item.ev;
    if (item.problem) {
      applied.push({ skipped: true, title: ev.title, reason: item.problem });
      continue;
    }
    const grades = normalizeGrades_(ev.targetGrades, ctx.ownerGrade);
    for (const g of grades) {
      const calId = getCalendarIdByGrade_(g);
      if (calId) applied.push(applyEvent_(calId, g, ev, slackKey, link, source));
    }
  }
  return { applied: applied, reason: extraction.summaryReason };
}

function actionOrder_(action) {
  const order = { DELETE: 0, CANCEL_CLASS: 1, MOVE: 2, CREATE_OR_UPDATE: 3 };
  return action in order ? order[action] : 9;
}

// ───────────────────────────── Gemini 추출 ─────────────────────────────

function extractEventsWithGemini_(ctx, channelId, msg) {
  const c = ctx.c;
  const announcementText = typeof extractMessageText_ === 'function'
    ? extractMessageText_(msg)
    : String((msg && msg.text) || '').trim();
  const isMyDirectMemo = msg.user === c.ownerSlackId || ANNOUNCEMENT_CHANNEL_IDS.indexOf(channelId) === -1;
  const msgKst = Utilities.formatDate(new Date(parseFloat(msg.ts) * 1000), TZ, "yyyy-MM-dd'T'HH:mm:ss'+09:00' (EEEE)");
  const ownerGrade = ctx.ownerGrade;

  const systemPrompt = [
    '당신은 영진전문대학교 글로벌시스템융합과(GSC) 1학년·2학년·3학년 전체의 슬랙 공지사항 및 일정 메모를 분석하여 각 학년별 "GSC" 구글 캘린더에 일정을 분류·등록하는 AI 비서입니다.',
    `이 메시지가 작성된 한국 시각(KST, Asia/Seoul) 기준 일시는 ${msgKst} 입니다. "내일", "다음 주 화요일", "12/28" 같은 표현은 이 시각을 기준으로 연도·날짜를 정확히 계산하세요 (예: 11~12월 공지의 "1/3"은 다음 해 1월 3일).`,
    `현재 분석 중인 채널 ID는 ${channelId} 이며, 관리자(${ownerGrade}학년)가 직접 적은 개인 메모 여부는 【${isMyDirectMemo}】입니다.`,
    '',
    '[0. 출력 형식 규칙]',
    '- 날짜가 명시되지 않아 추측해야 하는 일정은 events에서 빼세요.',
    '- 종일 일정: isAllDay=true, startDate/endDate는 "YYYY-MM-DD" (endDate는 마지막 날 포함. 하루짜리면 startDate=endDate).',
    '- 시간 일정: isAllDay=false, startDateTime/endDateTime은 "YYYY-MM-DDTHH:mm:ss+09:00". endDateTime을 절대 비우지 마세요.',
    '- 하루를 넘기는 다일(2일 이상) 일정이나 시각이 "저녁"처럼 모호한 기간 일정은 절대 시간 일정(isAllDay=false)으로 쓰지 말고 종일 일정(isAllDay=true)으로 작성한 뒤 세부 조건·시각은 description에 적으세요.',
    '- 해당 없는 칸은 빈 문자열("") 또는 빈 배열([])로 두세요. 칸 자체를 빼면 안 됩니다.',
    '- 교시로 적힌 시간 일정은 periods에 교시 번호를 모두 넣으세요 (예: 2~4교시 → [2,3,4]). 이때 startDateTime에는 그 날짜만 정확하면 됩니다. 교시가 아닌 시각(예: 오전 8시 50분)은 periods를 비우고 startDateTime/endDateTime을 모두 적으세요.',
    '',
    '[1. 학년별(targetGrades) 분류 규칙]',
    '- 각 일정(event)마다 해당되는 학년을 targetGrades 배열(원소: 1, 2, 3 중 선택)로 정확히 지정하세요.',
    '- 하나의 공지나 첨부 이미지 안에 학년별 일정이 따로 적혀 있다면 개별 event로 분리하세요.',
    '- 전 학년 공통 일정은 targetGrades: [1, 2, 3]으로 지정하세요.',
    `- 채널 ${PRIMARY_CHANNEL_ID}는 ${ownerGrade}학년 전용 공지 채널이므로 별도 학년 표기가 없으면 targetGrades: [${ownerGrade}]로 지정하세요.`,
    '',
    '[2. 교시 및 강의실 약칭 변환 규칙]',
    '- 1교시: 09:00~10:00 | 2교시: 10:00~11:00 | 3교시: 11:00~12:00',
    '- 4교시: 12:00~13:00 | 5교시: 13:00~14:00 | 6교시: 14:00~15:00',
    '- 7교시: 15:00~16:00 | 8교시: 16:00~17:00 | 9교시: 17:00~18:00',
    '- 강의실 약칭: "창405" -> "영진전문대학교 창조관 405호", "창301" -> "영진전문대학교 창조관 301호", "청410" -> "영진전문대학교 청문관 410호"',
    '',
    '[3. 과목별/유형별 정식 제목 양식, 이모지 및 라벨 색상(colorId) 규칙]',
    '- 과목명·이모지·colorId·강의실은 아래 [현재 캘린더에서 스캔된 학년별 정규 시간표]에 등록된 과목 정보를 최우선 기준으로 따르고, 시간표에 없을 때만 기본 가이드를 참고하세요.',
    '[현재 캘린더에서 스캔된 학년별 정규 시간표]',
    ctx.getTimetable(),
    '',
    '[기본 스타일 가이드]',
    DEFAULT_STYLE_GUIDE,
    '',
    '[4. 일정 제목(title) 및 액션(action) 작성 규칙]',
    '- 보강 일정: action="CREATE_OR_UPDATE", 제목은 "[보강] {과목이모지} {정식과목명}"',
    '- 정규 수업 휴강 안내: action="CANCEL_CLASS", 제목은 "[휴강] {과목이모지} {정식과목명}", subjectKeyword에는 정식과목명만, startDateTime/endDateTime에는 휴강되는 수업 시간',
    '- 시험 일정: action="CREATE_OR_UPDATE", 제목은 "📝 [시험] {시험명}" (colorId: "11")',
    '- 마감/신청 기한: action="CREATE_OR_UPDATE", 제목은 "⏰ [마감] {내용}" (colorId: "11")',
    '- 학사일정 / 방학 / 휴일 / 행사 / 특강 / 취업캠프 / 오리엔테이션: action="CREATE_OR_UPDATE", 제목은 "📚 {일정명}" (colorId: "6"). 방학(예: 겨울방학 12/28~12/31)·연휴·다일 행사는 반드시 hasAnySchedule=true 및 종일 일정(isAllDay=true, startDate~endDate)으로 추출하세요.',
    '- 방학 공지 등에 함께 적힌 부수적·조건부 안내(예: 주말 포함 총 휴식일수 설명, "신청이 없으면 특정 기간 강의실 닫힘" 같은 조건부 안내)는 별도 일정으로 중복 생성하지 말고 방학 일정의 description에 핵심 내용을 정리해 넣으세요. 단, 신청 마감일이나 확정된 별도 행사가 명시되어 있다면 각각 별도 event("⏰ [마감] …" 등)로도 함께 추출하세요.',
    '- 이미 공지된 보강·시험·행사 일정의 날짜/시간/장소 변경: action="MOVE", 제목은 원래 일정과 같은 양식, 새 일정은 startDateTime/endDateTime(+periods), 원래 일정은 origDate("YYYY-MM-DD") + origPeriods 또는 origStartDateTime/origEndDateTime. 원래 날짜를 모르면 MOVE 대신 events에서 빼고 summaryReason에 적으세요.',
    '- 이미 공지된 보강·시험·행사 일정의 취소: action="DELETE", 제목은 원래 일정과 같은 양식, 취소되는 일정의 시간은 startDateTime/endDateTime(+periods). 시간을 모르면 startDate에 날짜만 적으세요.',
    '- 정규 수업의 개별 휴강은 DELETE가 아니라 CANCEL_CLASS를 쓰세요.',
    '- 보강, 시험, 마감 등 중요 일정은 isImportantReminder: true 로 설정하세요.'
  ].join('\n');

  const userParts = [{ text: `다음 슬랙 메시지(및 첨부 이미지)를 분석하여 학년별 일정 JSON으로 추출해 주세요:\n\n${announcementText}` }]
    .concat(buildImageParts_(msg, c.slackToken));

  return geminiGenerate_(c, {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: userParts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          hasAnySchedule: { type: 'BOOLEAN' },
          summaryReason: { type: 'STRING' },
          events: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                targetGrades: { type: 'ARRAY', items: { type: 'INTEGER' } },
                action: { type: 'STRING', enum: ['CREATE_OR_UPDATE', 'CANCEL_CLASS', 'MOVE', 'DELETE'] },
                title: { type: 'STRING' },
                subjectKeyword: { type: 'STRING' },
                colorId: { type: 'STRING' },
                isAllDay: { type: 'BOOLEAN' },
                startDate: { type: 'STRING' },
                endDate: { type: 'STRING' },
                startDateTime: { type: 'STRING' },
                endDateTime: { type: 'STRING' },
                periods: { type: 'ARRAY', items: { type: 'INTEGER' } },
                origDate: { type: 'STRING' },
                origEndDate: { type: 'STRING' },
                origStartDateTime: { type: 'STRING' },
                origEndDateTime: { type: 'STRING' },
                origPeriods: { type: 'ARRAY', items: { type: 'INTEGER' } },
                location: { type: 'STRING' },
                description: { type: 'STRING' },
                isImportantReminder: { type: 'BOOLEAN' }
              },
              // 시간 칸은 모두 필수: 해당 없는 칸은 ""(빈 문자열)이나 [](빈 배열)로 채우게 해서 빠뜨리지 못하게 함
              required: ['targetGrades', 'action', 'title', 'colorId', 'isAllDay', 'periods',
                'startDate', 'endDate', 'startDateTime', 'endDateTime', 'description', 'isImportantReminder'],
              // 교시를 먼저 적고 그다음 시각을 적게 해서, 시각이 교시와 어긋나지 않게 함
              propertyOrdering: ['targetGrades', 'action', 'title', 'subjectKeyword', 'colorId', 'isAllDay',
                'periods', 'startDate', 'endDate', 'startDateTime', 'endDateTime',
                'origDate', 'origEndDate', 'origPeriods', 'origStartDateTime', 'origEndDateTime',
                'location', 'description', 'isImportantReminder']
            }
          }
        },
        required: ['hasAnySchedule', 'summaryReason', 'events']
      }
    }
  });
}

function buildImageParts_(msg, slackToken) {
  const parts = [];
  if (!Array.isArray(msg.files)) return parts;
  for (const file of msg.files) {
    if (!String(file.mimetype || '').startsWith('image/')) continue;
    const url = file.url_private_download || file.url_private;
    if (!url || (file.size && file.size > 4 * 1024 * 1024)) continue;
    try {
      const res = UrlFetchApp.fetch(url, {
        headers: { Authorization: 'Bearer ' + slackToken },
        followRedirects: true,
        muteHttpExceptions: true
      });
      const headers = res.getHeaders() || {};
      const type = String(headers['Content-Type'] || headers['content-type'] || file.mimetype || '').toLowerCase();
      if (res.getResponseCode() === 200 && type.startsWith('image/')) {
        parts.push({ inlineData: { mimeType: type.split(';')[0], data: Utilities.base64Encode(res.getContent()) } });
      } else {
        console.warn(`첨부 이미지 다운로드 실패 (${file.name}): ${res.getResponseCode()} ${type} — 토큰에 files:read 권한이 있는지 확인하세요.`);
      }
    } catch (e) {
      console.warn(`첨부 이미지 다운로드 생략 (${file.name}): ${e.message}`);
    }
  }
  return parts;
}

/** 각 학년 캘린더의 정규 수업(자동 생성 일정 제외) 목록을 프롬프트용 텍스트로 만듭니다. */
function buildTimetableContext_() {
  const now = Date.now();
  const timeMin = new Date(now - 7 * 86400 * 1000).toISOString();
  const timeMax = new Date(now + 14 * 86400 * 1000).toISOString();
  const blocks = [];
  for (const g of [1, 2, 3]) {
    const calId = getCalendarIdByGrade_(g);
    const lines = [];
    if (calId) {
      const seen = {};
      for (const ev of listEvents_(calId, { timeMin: timeMin, timeMax: timeMax })) {
        const title = (ev.summary || '').trim();
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        if (!title || ev.status === 'cancelled' || priv.slackKey || seen[title]) continue;
        if (title.startsWith('[보강]') || title.startsWith('[휴강]')) continue;
        seen[title] = true;
        const desc = (ev.description || '').replace(/\n+/g, ' / ').slice(0, 120);
        lines.push(`- ${title} | colorId: "${ev.colorId || '기본'}" | 장소: ${ev.location || ''} | 정보: ${desc}`);
      }
    }
    blocks.push(`[${g}학년 시간표]\n` + (lines.length ? lines.join('\n') : '(등록된 정규 수업 없음)'));
  }
  return blocks.join('\n\n');
}

// ───────────────────────────── 검증 / 변환 ─────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?$/;
const COLOR_RE = /^([1-9]|1[01])$/;

/** 연속된 교시 → { start, end } (n교시 = (8+n)시). 연속이 아니면 contiguous=false */
function periodsToTimes_(day, periods) {
  const ps = (Array.isArray(periods) ? periods : [])
    .map(Number).filter(n => n >= 1 && n <= 9).sort((a, b) => a - b);
  if (!ps.length || !DATE_RE.test(day)) return null;
  const hh = h => String(h).padStart(2, '0');
  return {
    start: `${day}T${hh(8 + ps[0])}:00:00+09:00`,
    end: `${day}T${hh(8 + ps[ps.length - 1] + 1)}:00:00+09:00`,
    contiguous: ps.every((n, i) => i === 0 || n === ps[i - 1] + 1)
  };
}

/** 글에 적힌 "2~4교시", "2-4교시", "2,3교시", "4교시" 표기를 모두 찾아 교시 배열 목록으로 돌려줍니다. */
function parseAllPeriodsFromText_(text) {
  const s = String(text || '');
  const found = [];
  const re = /(\d)\s*(?:([~\-–])\s*(\d)|((?:\s*,\s*\d)+))?\s*교시/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const first = Number(m[1]);
    if (m[3]) {
      const out = [];
      for (let n = first; n <= Number(m[3]); n++) out.push(n);
      found.push(out);
    } else if (m[4]) {
      found.push([first].concat(m[4].split(',').map(x => x.trim()).filter(Boolean).map(Number)));
    } else {
      found.push([first]);
    }
  }
  return found;
}

/**
 * Gemini가 periods를 비웠을 때의 보충: 글의 교시 표기 중 '시작 시각과 첫 교시가 맞는 것'이 정확히 하나일 때만 사용.
 */
function periodsFromTextMatchingStart_(ev) {
  const m = String(ev.startDateTime || '').match(/T(\d{2}):/);
  if (!m) return [];
  const startHour = Number(m[1]);
  const all = parseAllPeriodsFromText_([ev.description, ev.title].join(' '));
  const ok = all.filter(ps => 8 + ps[0] === startHour);
  const uniq = ok.filter((ps, i) => ok.findIndex(q => q.join() === ps.join()) === i);
  return uniq.length === 1 ? uniq[0] : [];
}

/** periods/origPeriods가 있으면 시각을 코드로 계산하고, 24시간 초과 다일 생성 일정은 종일 일정으로 정규화합니다. */
function fillTimesFromPeriods_(ev) {
  if (!ev || ev.isAllDay) return;
  if ((!Array.isArray(ev.periods) || !ev.periods.length) && !ev.endDateTime) {
    ev.periods = periodsFromTextMatchingStart_(ev);
  }
  const t = periodsToTimes_(String(ev.startDateTime || ev.startDate || '').slice(0, 10), ev.periods);
  if (t) {
    ev.startDateTime = t.contiguous ? t.start : (ev.startDateTime || t.start);
    ev.endDateTime = t.contiguous ? t.end : (ev.endDateTime || t.end);
  }
  const o = periodsToTimes_(String(ev.origStartDateTime || ev.origDate || '').slice(0, 10), ev.origPeriods);
  if (o) {
    ev.origStartDateTime = o.contiguous ? o.start : (ev.origStartDateTime || o.start);
    ev.origEndDateTime = o.contiguous ? o.end : (ev.origEndDateTime || o.end);
  }
  // 다일(24시간 초과) 일반 일정을 LLM이 시간 일정으로 뽑은 경우 종일 일정으로 안전 변환
  if (ev.action === 'CREATE_OR_UPDATE' && DATETIME_RE.test(ev.startDateTime || '') && DATETIME_RE.test(ev.endDateTime || '')) {
    const s = new Date(withKstOffset_(ev.startDateTime)).getTime();
    const e = new Date(withKstOffset_(ev.endDateTime)).getTime();
    if (e - s > 24 * 3600 * 1000) {
      ev.isAllDay = true;
      ev.startDate = Utilities.formatDate(new Date(s), TZ, 'yyyy-MM-dd');
      ev.endDate = Utilities.formatDate(new Date(e), TZ, 'yyyy-MM-dd');
    }
  }
}

/** 문제가 있으면 사유 문자열, 괜찮으면 null */
function validateEvent_(ev) {
  if (!ev || !String(ev.title || '').trim()) return '제목 없음';
  if (ev.action === 'DELETE') {
    const day = String(ev.startDateTime || ev.startDate || '').slice(0, 10);
    return DATE_RE.test(day) ? null : '취소할 일정의 날짜를 알 수 없음 — 확인 필요';
  }
  if (ev.action === 'MOVE' && !origSpecOf_(ev)) return '변경 전 일정(원래 날짜)을 알 수 없음 — 확인 필요';
  if (ev.isAllDay) {
    if (!DATE_RE.test(ev.startDate || '')) return `종일 일정 시작일 형식 오류 (${ev.startDate})`;
    if (ev.endDate && !DATE_RE.test(ev.endDate)) return `종일 일정 종료일 형식 오류 (${ev.endDate})`;
    if (ev.endDate && ev.endDate < ev.startDate) return '종료일이 시작일보다 빠름';
    return null;
  }
  if (!DATETIME_RE.test(ev.startDateTime || '') || !DATETIME_RE.test(ev.endDateTime || '')) {
    return `시간 형식 오류 (${ev.startDateTime} ~ ${ev.endDateTime})`;
  }
  const s = new Date(withKstOffset_(ev.startDateTime)).getTime();
  const e = new Date(withKstOffset_(ev.endDateTime)).getTime();
  if (!(e > s)) return '종료 시각이 시작 시각보다 빠르거나 같음';
  if (e - s > 24 * 3600 * 1000) return '시간 일정이 24시간을 넘음';
  return null;
}

function normalizeGrades_(grades, fallback) {
  const list = (Array.isArray(grades) ? grades : []).map(Number).filter(g => g === 1 || g === 2 || g === 3);
  const uniq = list.filter((g, i) => list.indexOf(g) === i);
  return uniq.length ? uniq : [fallback];
}

/** 오프셋이 없는 시각에는 +09:00을 붙입니다. 초가 없으면 :00을 채웁니다. */
function withKstOffset_(s) {
  let v = String(s);
  if (/T\d{2}:\d{2}$/.test(v) || /T\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    v = v.replace(/(T\d{2}:\d{2})/, '$1:00');
  }
  return /(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : v + '+09:00';
}

/** "YYYY-MM-DD"에 n일을 더합니다(시간대 영향 없음). */
function addDays_(dateStr, n) {
  const parts = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + n));
  return d.toISOString().slice(0, 10);
}

function stripDecorations_(s) {
  return String(s || '')
    .replace(/\[(휴강|보강|시험|마감|학사일정)\]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

function fmtWhen_(body) {
  if (body.start.date) {
    const lastDay = addDays_(body.end.date, -1);
    return lastDay === body.start.date ? `${body.start.date} 종일` : `${body.start.date}~${lastDay} 종일`;
  }
  const s = new Date(withKstOffset_(body.start.dateTime));
  const e = new Date(withKstOffset_(body.end.dateTime));
  return Utilities.formatDate(s, TZ, 'M/d(E) HH:mm') + '~' + Utilities.formatDate(e, TZ, 'HH:mm');
}

// ───────────────────────────── 캘린더 반영 ─────────────────────────────

function applyEvent_(calId, grade, ev, slackKey, link, source) {
  const description = [String(ev.description || '').trim(), '', `대상: ${grade}학년`, source]
    .join('\n').trim();

  if (ev.action === 'MOVE') return applyMove_(calId, grade, ev, slackKey, link, source);
  if (ev.action === 'DELETE') return applyDelete_(calId, grade, ev);

  if (ev.action === 'CANCEL_CLASS' && !ev.isAllDay) {
    const target = findRegularClass_(calId, ev);
    if (target) {
      const newTitle = '[휴강] ' + target.summary;
      const patched = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(target.id)}`, {
        summary: newTitle,
        description: (target.description || '') + CANCEL_MARKER_PREFIX + slackKey + ']\n' + description,
        extendedProperties: { private: { cancelledBy: slackKey, origSummary: target.summary } }
      });
      guardRemember_(grade, patched);
      return { grade: grade, kind: '휴강 표시', title: newTitle, when: fmtWhen_(target) };
    }
    // 해당 수업을 못 찾으면 아래에서 [휴강] 일정을 새로 만듭니다.
  }

  const priv = { slackKey: slackKey, grade: String(grade) };
  priv[srcKey_(slackKey)] = '1';
  const body = {
    summary: String(ev.title).trim(),
    description: description,
    location: ev.location || '',
    extendedProperties: { private: priv }
  };
  const times = timesBody_(ev);
  body.start = times.start;
  body.end = times.end;
  if (COLOR_RE.test(String(ev.colorId || ''))) body.colorId = String(ev.colorId);
  if (ev.isImportantReminder) {
    body.reminders = { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }, { method: 'popup', minutes: 720 }] };
  }

  // 같은 일정이 이미 있으면(손으로 넣었거나 다른 공지에서 만든 것) 새로 만들지 않고 출처만 연결
  const twin = findCandidates_(calId, body.summary, specOfBody_(body), false)[0];
  if (twin) return adoptTwin_(calId, grade, twin, body, slackKey, link, source);

  const created = calApi_('post', `/calendars/${enc_(calId)}/events`, body);
  guardRemember_(grade, created);
  return { grade: grade, kind: ev.action === 'CANCEL_CLASS' ? '휴강(새 일정)' : '등록', title: body.summary, when: fmtWhen_(body) };
}

// ───────────────────────────── 출처 표기 ─────────────────────────────

function sourceText_(c, channelId, ts, link) {
  const d = new Date(parseFloat(ts) * 1000 + 9 * 3600 * 1000);
  const p2 = n => String(n).padStart(2, '0');
  const when = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}` +
    `(${'일월화수목금토'.charAt(d.getUTCDay())}) ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  return `출처: ${channelLabel_(c, channelId)} · ${when}\n${link}`;
}

const CHANNEL_NAME_TTL_MS = 7 * 86400 * 1000;

function channelLabel_(c, channelId) {
  const key = 'CHANNEL_NAME_' + channelId;
  let cached = null;
  try {
    cached = JSON.parse(c.props.getProperty(key) || 'null');
  } catch (e) {
    cached = { name: c.props.getProperty(key), at: 0 };
  }
  const fresh = cached && cached.name && Date.now() - (cached.at || 0) < CHANNEL_NAME_TTL_MS;
  if (!fresh) {
    try {
      const data = slackApi_(c.slackToken, 'conversations.info', { channel: channelId });
      const name = data && data.channel && data.channel.name;
      if (name) {
        cached = { name: name, at: Date.now() };
        c.props.setProperty(key, JSON.stringify(cached));
      }
    } catch (e) {
      console.warn(`채널명 조회 실패(${channelId}): ${e.message} — 슬랙 앱에 channels:read / groups:read를 추가했다면 앱을 다시 설치하고 새 토큰으로 바꾸세요.`);
      if (cached && cached.name) {
        c.props.setProperty(key, JSON.stringify({ name: cached.name, at: Date.now() - CHANNEL_NAME_TTL_MS + 86400 * 1000 }));
      }
    }
  }
  return cached && cached.name ? '#' + cached.name : `슬랙 (${channelId})`;
}

// ───────────────────────────── 일정 기준 매칭 ─────────────────────────────

function srcKey_(slackKey) {
  return 'src_' + String(slackKey).replace(/[^A-Za-z0-9]/g, '_');
}

function privOf_(item) {
  return (item && item.extendedProperties && item.extendedProperties.private) || {};
}

function hasAnySource_(item) {
  const priv = privOf_(item);
  return !!priv.slackKey || Object.keys(priv).some(k => k.indexOf('src_') === 0 && priv[k] === '1');
}

function tagOf_(s) {
  return (String(s || '').match(/\[(휴강|보강|시험|마감)\]/) || [])[1] || '';
}

function timesBody_(ev) {
  if (ev.isAllDay) {
    return { start: { date: ev.startDate }, end: { date: addDays_(ev.endDate || ev.startDate, 1) } };
  }
  return {
    start: { dateTime: withKstOffset_(ev.startDateTime), timeZone: TZ },
    end: { dateTime: withKstOffset_(ev.endDateTime), timeZone: TZ }
  };
}

function specOfBody_(body) {
  return body.start.date
    ? { allDay: true, startDate: body.start.date, endDateExcl: body.end.date }
    : { start: body.start.dateTime, end: body.end.dateTime };
}

function origSpecOf_(ev) {
  if (ev.isAllDay) {
    return DATE_RE.test(ev.origDate || '')
      ? { allDay: true, startDate: ev.origDate, endDateExcl: addDays_(ev.origEndDate || ev.origDate, 1) }
      : null;
  }
  if (DATETIME_RE.test(ev.origStartDateTime || '') && DATETIME_RE.test(ev.origEndDateTime || '')) {
    return { start: ev.origStartDateTime, end: ev.origEndDateTime };
  }
  const day = String(ev.origStartDateTime || ev.origDate || '').slice(0, 10);
  return DATE_RE.test(day) ? { day: day } : null;
}

function deleteSpecOf_(ev) {
  if (ev.isAllDay && DATE_RE.test(ev.startDate || '')) {
    return { allDay: true, startDate: ev.startDate, endDateExcl: addDays_(ev.endDate || ev.startDate, 1) };
  }
  if (DATETIME_RE.test(ev.startDateTime || '') && DATETIME_RE.test(ev.endDateTime || '')) {
    return { start: ev.startDateTime, end: ev.endDateTime };
  }
  return { day: String(ev.startDateTime || ev.startDate || '').slice(0, 10) };
}

function dayOf_(item) {
  if (item.start.date) return item.start.date;
  return Utilities.formatDate(new Date(withKstOffset_(item.start.dateTime)), TZ, 'yyyy-MM-dd');
}

function findCandidates_(calId, title, spec, allowRecurring) {
  const wantTag = tagOf_(title);
  const wantName = stripDecorations_(title);
  if (!wantName || !spec) return [];
  let timeMin, timeMax;
  if (spec.allDay) {
    timeMin = spec.startDate + 'T00:00:00+09:00';
    timeMax = spec.endDateExcl + 'T00:00:00+09:00';
  } else if (spec.start) {
    timeMin = withKstOffset_(spec.start);
    timeMax = withKstOffset_(spec.end);
  } else {
    if (!DATE_RE.test(spec.day || '')) return [];
    timeMin = spec.day + 'T00:00:00+09:00';
    timeMax = addDays_(spec.day, 1) + 'T00:00:00+09:00';
  }
  const sameInstant = (a, b) => !!a && !!b && new Date(withKstOffset_(a)).getTime() === new Date(withKstOffset_(b)).getTime();
  return listEvents_(calId, { timeMin: timeMin, timeMax: timeMax }).filter(item => {
    if (item.status === 'cancelled' || privOf_(item).cancelledBy) return false;
    if (item.recurringEventId && !allowRecurring) return false;
    if (tagOf_(item.summary) !== wantTag || stripDecorations_(item.summary) !== wantName) return false;
    if (spec.allDay) return item.start.date === spec.startDate && item.end.date === spec.endDateExcl;
    if (spec.start) return sameInstant(item.start.dateTime, spec.start) && sameInstant(item.end.dateTime, spec.end);
    return dayOf_(item) === spec.day;
  });
}

function findForChange_(calId, title, spec, allowRecurring) {
  let list = findCandidates_(calId, title, spec, allowRecurring);
  if (!list.length && spec && spec.start) {
    list = findCandidates_(calId, title, { day: String(spec.start).slice(0, 10) }, allowRecurring);
  }
  return list;
}

function adoptTwin_(calId, grade, twin, body, slackKey, link, source) {
  const sk = srcKey_(slackKey);
  const priv = privOf_(twin);
  if (priv[sk] === '1') return { grade: grade, kind: '이미 반영됨', title: twin.summary, when: fmtWhen_(body) };

  const manual = !hasAnySource_(twin);
  const newPriv = Object.assign({}, priv);
  newPriv[sk] = '1';
  const patch = { extendedProperties: { private: newPriv } };
  if (manual) {
    patch.description = body.description;
    patch.location = body.location || twin.location || '';
    if (body.colorId) patch.colorId = body.colorId;
    if (body.reminders) patch.reminders = body.reminders;
  } else if (String(twin.description || '').indexOf(link) === -1) {
    patch.description = String(twin.description || '') + `\n\n추가 ${source}`;
  }
  const adopted = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(twin.id)}`, patch);
  guardRemember_(grade, adopted);
  return { grade: grade, kind: manual ? '기존 일정에 출처 연결' : '같은 일정에 출처 추가', title: twin.summary, when: fmtWhen_(body) };
}

function applyMove_(calId, grade, ev, slackKey, link, source) {
  const sk = srcKey_(slackKey);
  const newTimes = timesBody_(ev);
  const allowRecurring = !tagOf_(ev.title);
  const cands = findForChange_(calId, ev.title, origSpecOf_(ev), allowRecurring);

  if (cands.length !== 1) {
    const done = findCandidates_(calId, ev.title, specOfBody_(newTimes), allowRecurring).filter(it => privOf_(it)[sk] === '1');
    if (done.length) return { grade: grade, kind: '이미 반영됨', title: done[0].summary, when: fmtWhen_(newTimes) };
    return {
      grade: grade, skipped: true, title: ev.title,
      reason: cands.length
        ? `변경할 원래 일정 후보가 ${cands.length}개라 고르지 않음 — 확인 필요`
        : '변경할 원래 일정을 캘린더에서 찾지 못함 — 확인 필요'
    };
  }

  const t = cands[0];
  const before = fmtWhen_(t);
  const after = fmtWhen_(newTimes);
  const newPriv = Object.assign({}, privOf_(t));
  newPriv[sk] = '1';
  const patch = {
    start: newTimes.start,
    end: newTimes.end,
    description: String(t.description || '') + `\n\n[변경] ${before} → ${after}\n${source}`,
    extendedProperties: { private: newPriv }
  };
  if (ev.location) patch.location = ev.location;
  const moved = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(t.id)}`, patch);
  guardRemember_(grade, moved);
  return { grade: grade, kind: '변경', title: t.summary, when: `${before} → ${after}` };
}

function applyDelete_(calId, grade, ev) {
  const cands = findForChange_(calId, ev.title, deleteSpecOf_(ev), false);
  if (cands.length !== 1) {
    return {
      grade: grade, skipped: true, title: ev.title,
      reason: cands.length
        ? `취소할 일정 후보가 ${cands.length}개라 고르지 않음 — 확인 필요`
        : '취소할 일정을 캘린더에서 찾지 못함(이미 지웠거나 등록된 적 없음) — 확인 필요'
    };
  }
  const t = cands[0];
  calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(t.id)}`, null, null, true);
  guardForget_(grade, t.id);
  return { grade: grade, kind: '취소(삭제)', title: t.summary, when: fmtWhen_(t) };
}

function findRegularClass_(calId, ev) {
  const keyword = stripDecorations_(ev.subjectKeyword || ev.title);
  if (!keyword) return null;
  const items = listEvents_(calId, {
    timeMin: withKstOffset_(ev.startDateTime),
    timeMax: withKstOffset_(ev.endDateTime)
  });
  return items.find(item => {
    const priv = (item.extendedProperties && item.extendedProperties.private) || {};
    const title = item.summary || '';
    if (item.status === 'cancelled' || priv.slackKey) return false;
    if (title.startsWith('[휴강]') || title.startsWith('[보강]')) return false;
    const norm = stripDecorations_(title);
    return norm.indexOf(keyword) !== -1 || keyword.indexOf(norm) !== -1;
  }) || null;
}

function removePreviousSync_(calId, slackKey, grade) {
  const created = listEvents_(calId, { privateExtendedProperty: 'slackKey=' + slackKey, singleEvents: false });
  const mySrc = srcKey_(slackKey);
  for (const ev of created) {
    const priv = privOf_(ev);
    const others = Object.keys(priv).filter(k => k.indexOf('src_') === 0 && k !== mySrc && priv[k] === '1');
    if (ev.status !== 'cancelled' && others.length) {
      const newPriv = Object.assign({}, priv);
      newPriv[mySrc] = '';
      newPriv.slackKey = others[0].replace(/^src_([A-Z0-9]+)_(\d+)_(\d+)$/, '$1:$2.$3');
      const kept = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, { extendedProperties: { private: newPriv } });
      guardRemember_(grade, kept);
      continue;
    }
    if (ev.status !== 'cancelled') {
      calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, null, null, true);
    }
    guardForget_(grade, ev.id);
  }

  const cancelled = listEvents_(calId, { privateExtendedProperty: 'cancelledBy=' + slackKey });
  for (const ev of cancelled) {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const desc = ev.description || '';
    const markerAt = desc.indexOf(CANCEL_MARKER_PREFIX + slackKey + ']');
    const reverted = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, {
      summary: priv.origSummary || String(ev.summary || '').replace(/^\[휴강\]\s*/, ''),
      description: markerAt === -1 ? desc : desc.slice(0, markerAt),
      extendedProperties: { private: { cancelledBy: '', origSummary: '' } }
    });
    guardRemember_(grade, reverted);
  }
}
