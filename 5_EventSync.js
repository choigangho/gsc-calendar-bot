/**
 * [모듈 5] 5_EventSync.gs
 * 슬랙 메시지 → Gemini 추출 → GSC 1학년 공유 캘린더 / 개인 캘린더(청소 등) 반영.
 *
 *  - 1학년 전용: 2·3학년 전용 공지는 무시합니다.
 *  - 청소·개인 명단 분리: 공유 캘린더에는 절대 올리지 않고, 관리자 본인이 명단에 있을 때만 개인 캘린더('primary')에 등록합니다.
 *  - 멱등성: slackKey = "<채널>:<ts>" 및 src_<채널>_<ts>로 중복 없이 재처리합니다.
 */

const CANCEL_MARKER_PREFIX = '\n\n[휴강 공지 반영 ';
const CLEANING_RE = /청소|당번/;

function syncMessage_(ctx, channelId, msg) {
  const extraction = extractEventsWithGemini_(ctx, channelId, msg);
  const slackKey = channelId + ':' + msg.ts;
  const link = permalink_(ctx.c, channelId, msg.ts);
  const rawText = typeof extractMessageText_ === 'function'
    ? extractMessageText_(msg)
    : String((msg && msg.text) || '').trim();

  // 1) 먼저 전부 검증: 형식 오류가 하나라도 있으면 캘린더를 건드리기 전에 재시도 큐로 보냄
  const events = extraction.hasAnySchedule ? (extraction.events || []) : [];
  const checked = events.map(ev => {
    fillTimesFromPeriods_(ev);
    return { ev: ev, problem: validateEvent_(ev) };
  });
  const formatErrors = checked.filter(x => x.problem && /형식 오류/.test(x.problem));
  if (formatErrors.length) {
    throw new Error('Gemini 출력 형식 오류: ' + formatErrors.map(x => x.problem).join(' / '));
  }

  // 2) 이 메시지로 전에 만든 일정 정리 (hasAnySchedule=true이고 추출된 일정이 있을 때만 기존 일정 교체)
  const applied = [];
  if (!extraction.hasAnySchedule || !checked.length) {
    return { applied: applied, reason: extraction.summaryReason };
  }
  const workCalId = getWorkCalendarId_();
  if (workCalId) removePreviousSync_(workCalId, slackKey, 1);
  removePreviousSync_(getPersonalCalendarId_(), slackKey, null);
  const source = sourceText_(ctx.c, channelId, msg.ts, link);

  // 3) 취소 → 휴강 → 변경 → 추가 순서로 반영
  checked.sort((a, b) => actionOrder_(a.ev.action) - actionOrder_(b.ev.action));
  for (const item of checked) {
    const ev = item.ev;
    if (item.problem) {
      applied.push({ skipped: true, title: ev.title, reason: item.problem });
      continue;
    }

    // 안전장치 0: 기간 일괄 정리(CANCEL_RANGE)는 관리자 @캘린더 직접 지시에서만 허용 (일반 공지 오삭제 방지)
    if (ev.action === 'CANCEL_RANGE' && ANNOUNCEMENT_CHANNEL_IDS.indexOf(channelId) !== -1) {
      applied.push({ skipped: true, title: ev.title, reason: '기간 일괄 정리는 관리자 @캘린더 직접 지시로만 허용 — 확인 필요' });
      continue;
    }

    // 안전장치 1: DM에서 @개인 으로 시작한 메모는 무조건 개인 캘린더로 강제
    let scope = ev.scope === 'PERSONAL' ? 'PERSONAL' : 'SHARED';
    if (/^@개인(?:\s+|$)/.test(rawText)) {
      scope = 'PERSONAL';
    }
    // 안전장치 2: 청소/당번 일정은 절대 공유 캘린더에 올라가지 않게 강제 PERSONAL 처리
    if (CLEANING_RE.test(String(ev.title || '')) || CLEANING_RE.test(String(ev.description || ''))) {
      scope = 'PERSONAL';
      if (!mentionsOwner_(rawText, ctx.c.ownerKeywords) && !mentionsOwner_(ev.description, ctx.c.ownerKeywords)) {
        console.log(`[${channelId}] ts=${msg.ts} 청소 일정이지만 본인(${ctx.c.ownerKeywords.join('/')}) 미해당으로 생략: ${ev.title}`);
        continue;
      }
    }

    if (scope === 'PERSONAL') {
      applied.push(applyEvent_(getPersonalCalendarId_(), null, ev, slackKey, link, source, true));
    } else if (workCalId) {
      applied.push(applyEvent_(workCalId, 1, ev, slackKey, link, source, false));
    }
  }
  return { applied: applied, reason: extraction.summaryReason };
}

function mentionsOwner_(text, keywords) {
  const compact = String(text || '').replace(/\s+/g, '');
  return (keywords || []).some(k => {
    const ck = String(k || '').replace(/\s+/g, '');
    return ck && compact.indexOf(ck) !== -1;
  });
}

function actionOrder_(action) {
  const order = { DELETE: 0, CANCEL_RANGE: 1, CANCEL_CLASS: 2, MOVE: 3, CREATE_OR_UPDATE: 4 };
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
  const ownerNames = (c.ownerKeywords || DEFAULT_OWNER_KEYWORDS).join(', ');

  const slackKey = channelId + ':' + msg.ts;
  const calendarSnapshot = buildCalendarSnapshotContext_(slackKey);
  const learnedCorrections = typeof buildCorrectionsContext_ === 'function' ? buildCorrectionsContext_() : '';

  const systemPrompt = [
    '당신은 영진전문대학교 글로벌시스템융합과(GSC) 24시간 자율 캘린더 관리 AI 에이전트입니다. 슬랙 공지사항, 카톡에서 복붙한 공지, 관리자의 자연어 지시/메모를 현재 실제 구글 캘린더 상태와 대조하여 "GSC" 공유 캘린더 또는 관리자 개인 캘린더를 정확하게 관리합니다.',
    `이 메시지가 작성된 한국 시각(KST, Asia/Seoul) 기준 일시는 ${msgKst} 입니다. "내일", "다음 주 화요일", "12/28" 같은 표현은 이 시각을 기준으로 연도·날짜를 정확히 계산하세요 (예: 11~12월 공지의 "1/3"은 다음 해 1월 3일).`,
    `현재 분석 중인 채널 ID는 ${channelId} 이며, 관리자 나와의 채팅(직접 지시/복붙 메모) 여부는 【${isMyDirectMemo}】입니다.`,
    `관리자 본인 식별 키워드(이름/학번): 【${ownerNames}】`,
    '',
    '[현재 GSC 캘린더 실제 등록 일정 (최근 7일 ~ 향후 45일)]',
    '- 아래 목록은 변경(MOVE)·취소(DELETE) 시 원래 일정을 찾기 위한 참고용입니다.',
    '- **주의**: 새 공지/PDF에 적힌 일정이 아래 목록에 비슷하게 보이더라도 "이미 등록됐다"며 절대 생략하지 마세요! 중복 방지는 코드가 자동으로 처리하므로, 공지·PDF에 적힌 모든 날짜의 일정을 빠짐없이 전부 events에 출력하세요.',
    calendarSnapshot,
    '',
    '[0. 출력 형식 규칙]',
    '- 날짜가 명시되지 않아 추측해야 하는 일정은 events에서 빼세요. 단, 날짜는 확실한데 구체적 시각 없이 "수업 시간"처럼만 적힌 시험·행사(예: 12/1 화 모의시험)는 빼지 말고 종일 일정(isAllDay=true)으로 등록하세요.',
    '- 종일 일정: isAllDay=true, startDate/endDate는 "YYYY-MM-DD" (endDate는 마지막 날 포함. 하루짜리면 startDate=endDate).',
    '- 시간 일정: isAllDay=false, startDateTime/endDateTime은 "YYYY-MM-DDTHH:mm:ss+09:00". endDateTime을 절대 비우지 마세요.',
    '- 하루를 넘기는 다일(2일 이상) 일정이나 시각이 "저녁"처럼 모호한 기간 일정은 시간 일정(isAllDay=false)으로 쓰지 말고 종일 일정(isAllDay=true)으로 작성한 뒤 세부 조건·시각은 description에 적으세요.',
    '- 해당 없는 칸은 빈 문자열("") 또는 빈 배열([])로 두세요. 칸 자체를 빼면 안 됩니다.',
    '- 교시로 적힌 시간 일정은 periods에 교시 번호를 모두 넣으세요 (예: 2~4교시 → [2,3,4]). 교시가 아닌 시각은 periods를 비우고 startDateTime/endDateTime을 모두 적으세요.',
    '',
    '[1. 대상 학년 및 공유(SHARED) / 개인(PERSONAL) 분류 규칙 — 매우 중요]',
    '- 이 봇은 **1학년(26학번) 전용**입니다. 2학년·3학년만 해당하는 공지는 hasAnySchedule=false, events=[]로 두고 summaryReason에 "2·3학년 전용 공지"라고 적으세요.',
    '- **첨부 PDF·다주차 시간표 완전 추출 규칙 (매우 중요)**: 첨부 PDF나 이미지가 여러 페이지이거나 여러 주(12월~2월 등)에 걸친 특강·수업 시간표인 경우, 앞부분만 뽑고 멈추지 말고 **모든 페이지·모든 주차·모든 날짜를 끝까지 하나도 빠뜨리지 말고** 개별 일정으로 전부 추출하세요.',
    '- **종일 일정 유지 vs 자동 대체(중복 방지) 기준**:',
    '  1) **종일 일정으로 유지**: 시험 기간(중간·기말시험), 방학, 공휴일, 등록·복학·수강신청 기간, 과제/신청 마감일처럼 "기간·기한" 자체가 의미인 일정은 종일 일정으로 유지합니다.',
    '  2) **종일 일정 자동 대체(삭제)**: 특강·수업·세미나처럼 처음엔 대략적 기간(종일 배너)으로 등록됐다가 나중에 구체적인 시작·종료 시각이 있는 시간표(예: 09:00~13:00, 10:00~13:00)가 공지되면, ① 모든 날짜의 시간 일정을 빠짐없이 추출하고 ② 같은 기간·같은 성격의 기존 특강 종일 배너는 중복이 남지 않도록 반드시 action="DELETE"로 함께 삭제하세요.',
    '- **첨부 이미지(시간표 표 등)와 본문 텍스트가 충돌할 때**: 본문에 "장소 변경", "시간 변경" 같은 정정이 적혀 있으면 항상 본문 텍스트를 최신 정보로 우선 적용하세요.',
    '- **전 학년·유학생 통합 시험표 이미지**: 아래 [현재 1학년 캘린더 정규 시간표]에 있는 1학년 과목(또는 1학년으로 명시된 행)만 선별해 추출하고, 타학년·유학생 전용 과목은 제외하세요.',
    '- 1학년 전체 또는 전 학년 공통 공지는 scope="SHARED"로 지정하세요.',
    '- **청소 당번 공지 및 개인별 명단 공지(청소 구역 배정, 개별 상담, 미참여자 명단 등)**:',
    '  1) 절대 scope="SHARED"로 넣지 마세요 (공유 캘린더에 동기 실명 노출 금지).',
    `  2) 본문 또는 첨부 이미지의 명단에서 관리자 본인(${ownerNames})이 해당하는 날짜·일정만 골라 scope="PERSONAL"로 추출하세요.`,
    '  3) 제목은 "🧹 [청소] {장소/내용}" (colorId: "10"), description에는 다른 학생 실명을 절대 적지 말고 본인의 청소 일시·구역·주의사항만 적으세요.',
    `  4) 청소/개인 명단 공지인데 관리자 본인(${ownerNames})이 명단에 없으면 hasAnySchedule=false, events=[]로 두고 summaryReason에 "청소/개인 공지 — 본인 해당 없음"이라고 적으세요.`,
    '',
    '[2. 교시 및 강의실 약칭 변환 규칙]',
    '- 1교시: 09:00~10:00 | 2교시: 10:00~11:00 | 3교시: 11:00~12:00',
    '- 4교시: 12:00~13:00 | 5교시: 13:00~14:00 | 6교시: 14:00~15:00',
    '- 7교시: 15:00~16:00 | 8교시: 16:00~17:00 | 9교시: 17:00~18:00',
    '- 강의실 약칭: "창405" -> "영진전문대학교 창조관 405호", "창301" -> "영진전문대학교 창조관 301호", "청410" -> "영진전문대학교 청문관 410호"',
    '',
    '[3. 과목별/유형별 정식 제목 양식, 이모지 및 라벨 색상(colorId) 규칙]',
    '- 과목명·이모지·colorId·강의실은 아래 [현재 1학년 캘린더 정규 시간표]를 최우선 기준으로 따르고, 없을 때만 기본 가이드를 참고하세요.',
    ctx.getTimetable(),
    '',
    '[기본 스타일 가이드]',
    DEFAULT_STYLE_GUIDE,
    '',
    '[4. 일정 제목(title) 및 액션(action) 작성 규칙]',
    '- 보강 일정: action="CREATE_OR_UPDATE", 제목은 "[보강] {과목이모지} {정식과목명}". 단, 일본어 특강·회화·문법처럼 반/레벨(N1/N2/N3, 초급/중급/고급, A/B반)이나 담당 교수님이 다른 보강은 반드시 제목에 반/레벨 또는 교수명을 붙여 구분하세요 (예: "[보강] 🇯🇵 일본어 특강 (N1·황수지)", "[보강] 🇯🇵 일본어 특강 (N2·코이케)").',
    '- 같은 날 떨어진 시간대(예: 1~2교시와 5~6교시)에 보강·행사가 있으면 하나로 합치지 말고 반드시 개별 event로 분리하세요.',
    '- 마감 시각처럼 단일 시각만 적힌 시간 일정(예: 11/30 18:00까지)은 endDateTime을 비우지 말고 종료 시각을 1시간 뒤로 채우거나 종일 일정으로 작성하세요.',
    '- 정규 수업 휴강 안내: action="CANCEL_CLASS", 제목은 "[휴강] {과목이모지} {정식과목명}", subjectKeyword에는 정식과목명만, startDateTime/endDateTime에는 휴강되는 수업 시간',
    '- 시험 일정: action="CREATE_OR_UPDATE", 제목은 "📝 [시험] {시험명}" (colorId: "11")',
    '- 마감/신청 기한: action="CREATE_OR_UPDATE", 제목은 "⏰ [마감] {내용}" (colorId: "11")',
    '- 학사일정 / 방학 / 휴일 / 행사 / 특강 / 취업캠프 / 오리엔테이션: action="CREATE_OR_UPDATE", 제목은 "📚 {일정명}" (colorId: "6"). 방학(예: 겨울방학 12/28~12/31)·연휴·다일 행사는 반드시 hasAnySchedule=true 및 종일 일정(isAllDay=true, startDate~endDate)으로 추출하세요.',
    '- 방학 공지 등에 함께 적힌 부수적·조건부 안내(주말 포함 총 휴식일수, "신청 없으면 강의실 닫힘" 등)는 별도 일정으로 중복 생성하지 말고 방학 일정 description에 정리하세요. 단, 별도 신청 마감일이 있으면 "⏰ [마감] …"으로 분리 추출하세요.',
    '- 이미 공지된 보강·시험·행사 일정의 변경: action="MOVE", 원래 일정은 origDate + origPeriods 또는 origStartDateTime/origEndDateTime.',
    '- 이미 공지된 보강·시험·행사 일정의 취소: action="DELETE" (정규 수업 휴강은 CANCEL_CLASS).',
    '- **나와의 채팅(isMyDirectMemo=true) 처리 규칙**: @ 접두어 없이도 관리자가 자유롭게 카톡 공지를 복붙하거나 자연어로 지시할 수 있습니다. 일정과 무관한 단순 메모/잡담이면 hasAnySchedule=false로 조용히 무시하고, "개인 일정/내 캘린더/병원/약속" 등 개인 용무는 scope="PERSONAL", 학과 공지·시험·보강·기간 정리 지시는 scope="SHARED"로 판단하세요.',
    '- **기간 일괄 정규수업 정리 (관리자 직접 지시 전용)**: isMyDirectMemo=true에서 "12/8~12/11 시험 빼고 정규수업 전부 삭제/휴강"처럼 특정 기간의 정규 수업을 한꺼번에 비우라고 지시한 경우에만 action="CANCEL_RANGE", isAllDay=true, startDate~endDate로 추출하세요. 일반 공지 채널에서는 절대 CANCEL_RANGE를 쓰지 마세요.',
    '- 보강, 시험, 마감, 청소 당번 등 중요 일정은 isImportantReminder: true 로 설정하세요.',
    learnedCorrections ? '\n' + learnedCorrections : ''
  ].filter(Boolean).join('\n');

  const userParts = [{ text: `다음 슬랙 메시지 및 첨부 이미지/PDF 전체 페이지를 끝까지 빠짐없이 분석하여 1학년 일정 JSON으로 추출해 주세요:\n\n${announcementText}` }]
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
                scope: { type: 'STRING', enum: ['SHARED', 'PERSONAL'] },
                action: { type: 'STRING', enum: ['CREATE_OR_UPDATE', 'CANCEL_CLASS', 'MOVE', 'DELETE', 'CANCEL_RANGE'] },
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
              required: ['scope', 'action', 'title', 'colorId', 'isAllDay', 'periods',
                'startDate', 'endDate', 'startDateTime', 'endDateTime', 'description', 'isImportantReminder'],
              propertyOrdering: ['scope', 'action', 'title', 'subjectKeyword', 'colorId', 'isAllDay',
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
    const mime = String(file.mimetype || '').toLowerCase();
    const isSupported = mime.startsWith('image/') || mime === 'application/pdf';
    if (!isSupported) continue;
    const url = file.url_private_download || file.url_private;
    if (!url) continue;
    if (file.size && file.size > 8 * 1024 * 1024) {
      console.warn(`첨부 파일 크기 초과(8MB)로 생략 (${file.name}, ${file.size}B)`);
      continue;
    }
    try {
      const res = UrlFetchApp.fetch(url, {
        headers: { Authorization: 'Bearer ' + slackToken },
        followRedirects: true,
        muteHttpExceptions: true
      });
      const headers = res.getHeaders() || {};
      const type = String(headers['Content-Type'] || headers['content-type'] || mime).toLowerCase();
      if (res.getResponseCode() === 200 && (type.startsWith('image/') || type.indexOf('application/pdf') === 0)) {
        parts.push({ inlineData: { mimeType: type.split(';')[0], data: Utilities.base64Encode(res.getContent()) } });
      } else {
        console.warn(`첨부 파일 다운로드 실패 (${file.name}): ${res.getResponseCode()} ${type}`);
      }
    } catch (e) {
      console.warn(`첨부 파일 다운로드 생략 (${file.name}): ${e.message}`);
    }
  }
  return parts;
}

/** 현재 GSC 캘린더의 실제 일정(최근 7일 ~ 향후 45일)을 미니 에이전트용 컨텍스트로 만듭니다. */
function buildCalendarSnapshotContext_(excludeSlackKey) {
  const now = Date.now();
  const timeMin = new Date(now - 7 * 86400 * 1000).toISOString();
  const timeMax = new Date(now + 45 * 86400 * 1000).toISOString();
  const calId = getWorkCalendarId_();
  if (!calId) return '(캘린더 없음)';
  const excludeSrc = excludeSlackKey ? srcKey_(excludeSlackKey) : '';
  const items = listEvents_(calId, { timeMin: timeMin, timeMax: timeMax })
    .filter(ev => {
      if (ev.status === 'cancelled' || !(ev.summary || '').trim()) return false;
      if (excludeSlackKey) {
        const priv = privOf_(ev);
        if (priv.slackKey === excludeSlackKey || priv[excludeSrc] === '1') return false;
      }
      return true;
    })
    .sort((a, b) => {
      const ta = a.start.dateTime || (a.start.date + 'T00:00:00+09:00');
      const tb = b.start.dateTime || (b.start.date + 'T00:00:00+09:00');
      return new Date(ta).getTime() - new Date(tb).getTime();
    })
    .slice(0, 120);
  if (!items.length) return '(등록된 일정 없음)';
  return items.map(ev => {
    const kind = ev.recurringEventId ? '[정규]' : '[단일]';
    const loc = ev.location ? ` | 장소: ${ev.location}` : '';
    return `- ${fmtWhen_(ev)} | ${ev.summary}${loc} | ${kind}`;
  }).join('\n');
}

/** GSC 캘린더의 정규 수업(자동 생성 일정 제외) 목록을 프롬프트용 텍스트로 만듭니다. */
function buildTimetableContext_() {
  const now = Date.now();
  const timeMin = new Date(now - 14 * 86400 * 1000).toISOString();
  const timeMax = new Date(now + 21 * 86400 * 1000).toISOString();
  const calId = getWorkCalendarId_();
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
  return '[현재 1학년 캘린더 정규 시간표]\n' + (lines.length ? lines.join('\n') : '(등록된 정규 수업 없음)');
}

// ───────────────────────────── 검증 / 변환 ─────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?$/;
const COLOR_RE = /^([1-9]|1[01])$/;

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

function periodsFromTextMatchingStart_(ev) {
  const m = String(ev.startDateTime || '').match(/T(\d{2}):/);
  if (!m) return [];
  const startHour = Number(m[1]);
  const all = parseAllPeriodsFromText_([ev.description, ev.title].join(' '));
  const ok = all.filter(ps => 8 + ps[0] === startHour);
  const uniq = ok.filter((ps, i) => ok.findIndex(q => q.join() === ps.join()) === i);
  return uniq.length === 1 ? uniq[0] : [];
}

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
  // 단일 시각만 나온 생성 일정(endDateTime 누락)은 시작 +1시간으로 보정해 누락 방지
  if (ev.action === 'CREATE_OR_UPDATE' && DATETIME_RE.test(ev.startDateTime || '') && !ev.endDateTime) {
    const endMs = new Date(withKstOffset_(ev.startDateTime)).getTime() + 3600 * 1000;
    ev.endDateTime = Utilities.formatDate(new Date(endMs), TZ, "yyyy-MM-dd'T'HH:mm:ss'+09:00'");
  }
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

function validateEvent_(ev) {
  if (!ev || !String(ev.title || '').trim()) return '제목 없음';
  if (ev.action === 'CANCEL_RANGE') {
    if (!DATE_RE.test(ev.startDate || '')) return `기간 정리 시작일 형식 오류 (${ev.startDate})`;
    const endD = ev.endDate || ev.startDate;
    if (!DATE_RE.test(endD)) return `기간 정리 종료일 형식 오류 (${endD})`;
    if (endD < ev.startDate) return '종료일이 시작일보다 빠름';
    const days = (new Date(endD + 'T00:00:00Z') - new Date(ev.startDate + 'T00:00:00Z')) / 86400000;
    if (days > 14) return '기간 일괄 정리는 최대 14일까지만 허용 — 확인 필요';
    return null;
  }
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

function withKstOffset_(s) {
  let v = String(s);
  if (/T\d{2}:\d{2}$/.test(v) || /T\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    v = v.replace(/(T\d{2}:\d{2})/, '$1:00');
  }
  return /(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : v + '+09:00';
}

function addDays_(dateStr, n) {
  const parts = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + n));
  return d.toISOString().slice(0, 10);
}

function stripDecorations_(s) {
  return String(s || '')
    .replace(/\[(휴강|보강|시험|마감|학사일정|청소)\]/g, '')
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

function applyEvent_(calId, grade, ev, slackKey, link, source, isPersonal) {
  const targetLabel = isPersonal ? '개인' : 'GSC';
  const description = [String(ev.description || '').trim(), '', `대상: ${targetLabel}`, source]
    .join('\n').trim();

  if (ev.action === 'CANCEL_RANGE') return applyCancelRange_(calId, grade, ev, isPersonal);
  if (ev.action === 'MOVE') return applyMove_(calId, grade, ev, slackKey, link, source, isPersonal);
  if (ev.action === 'DELETE') return applyDelete_(calId, grade, ev, isPersonal);

  if (!isPersonal && ev.action === 'CANCEL_CLASS' && !ev.isAllDay) {
    const target = findRegularClass_(calId, ev);
    if (target) {
      const newTitle = '[휴강] ' + target.summary;
      const patched = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(target.id)}`, {
        summary: newTitle,
        description: (target.description || '') + CANCEL_MARKER_PREFIX + slackKey + ']\n' + description,
        extendedProperties: { private: { cancelledBy: slackKey, origSummary: target.summary } }
      });
      if (grade) guardRemember_(grade, patched);
      return { grade: targetLabel, kind: '휴강 표시', title: newTitle, when: fmtWhen_(target) };
    }
  }

  const priv = { slackKey: slackKey, scope: isPersonal ? 'PERSONAL' : 'SHARED' };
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

  const twin = findCandidates_(calId, body.summary, specOfBody_(body), false)[0];
  if (twin) return adoptTwin_(calId, grade, twin, body, slackKey, link, source, isPersonal);

  const created = calApi_('post', `/calendars/${enc_(calId)}/events`, body);
  if (grade) guardRemember_(grade, created);
  return {
    grade: targetLabel,
    kind: isPersonal ? '개인 등록' : (ev.action === 'CANCEL_CLASS' ? '휴강(새 일정)' : '등록'),
    title: body.summary,
    when: fmtWhen_(body)
  };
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
      console.warn(`채널명 조회 실패(${channelId}): ${e.message}`);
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
  return (String(s || '').match(/\[(휴강|보강|시험|마감|청소)\]/) || [])[1] || '';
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

function adoptTwin_(calId, grade, twin, body, slackKey, link, source, isPersonal) {
  const targetLabel = isPersonal ? '개인' : 'GSC';
  const sk = srcKey_(slackKey);
  const priv = privOf_(twin);
  if (priv[sk] === '1') return { grade: targetLabel, kind: '이미 반영됨', title: twin.summary, when: fmtWhen_(body) };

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
  if (grade) guardRemember_(grade, adopted);
  return { grade: targetLabel, kind: manual ? '기존 일정에 출처 연결' : '같은 일정에 출처 추가', title: twin.summary, when: fmtWhen_(body) };
}

function applyMove_(calId, grade, ev, slackKey, link, source, isPersonal) {
  const targetLabel = isPersonal ? '개인' : 'GSC';
  const sk = srcKey_(slackKey);
  const newTimes = timesBody_(ev);
  const allowRecurring = !isPersonal && !tagOf_(ev.title);
  const cands = findForChange_(calId, ev.title, origSpecOf_(ev), allowRecurring);

  if (cands.length !== 1) {
    const done = findCandidates_(calId, ev.title, specOfBody_(newTimes), allowRecurring).filter(it => privOf_(it)[sk] === '1');
    if (done.length) return { grade: targetLabel, kind: '이미 반영됨', title: done[0].summary, when: fmtWhen_(newTimes) };
    return {
      grade: targetLabel, skipped: true, title: ev.title,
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
  if (grade) guardRemember_(grade, moved);
  return { grade: targetLabel, kind: '변경', title: t.summary, when: `${before} → ${after}` };
}

/** 기간 내 반복 정규수업 회차만 일괄 제거합니다(시험·마감·보강·방학·봇 등록 일정은 보존). */
function applyCancelRange_(calId, grade, ev, isPersonal) {
  const targetLabel = isPersonal ? '개인' : 'GSC';
  const startDate = ev.startDate;
  const endDate = ev.endDate || startDate;
  const timeMin = startDate + 'T00:00:00+09:00';
  const timeMax = addDays_(endDate, 1) + 'T00:00:00+09:00';
  const items = listEvents_(calId, { timeMin: timeMin, timeMax: timeMax });
  const keepRe = /시험|마감|보강|방학|📚|📝|⏰/;
  const removed = [];

  for (const item of items) {
    if (item.status === 'cancelled') continue;
    if (!item.recurringEventId) continue; // 반복 정규수업 회차만 대상
    if (hasAnySource_(item)) continue;    // 봇이 등록한 공지 일정은 보존
    const title = String(item.summary || '');
    if (keepRe.test(title)) continue;
    calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(item.id)}`, null, null, true);
    if (grade) guardForget_(grade, item.id);
    removed.push(`${title} (${fmtWhen_(item)})`);
  }

  console.log(`[CANCEL_RANGE] ${startDate}~${endDate} 정규수업 ${removed.length}건 제거` +
    (removed.length ? ':\n- ' + removed.join('\n- ') : ''));
  return {
    grade: targetLabel,
    kind: '기간 정규수업 정리',
    title: `${ev.title || '정규수업 정리'} (${removed.length}건 제거)`,
    when: `${startDate}~${endDate}`
  };
}

function applyDelete_(calId, grade, ev, isPersonal) {
  const targetLabel = isPersonal ? '개인' : 'GSC';
  const cands = findForChange_(calId, ev.title, deleteSpecOf_(ev), false);
  if (cands.length !== 1) {
    return {
      grade: targetLabel, skipped: true, title: ev.title,
      reason: cands.length
        ? `취소할 일정 후보가 ${cands.length}개라 고르지 않음 — 확인 필요`
        : '취소할 일정을 캘린더에서 찾지 못함(이미 지웠거나 등록된 적 없음) — 확인 필요'
    };
  }
  const t = cands[0];
  calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(t.id)}`, null, null, true);
  if (grade) guardForget_(grade, t.id);
  return { grade: targetLabel, kind: '취소(삭제)', title: t.summary, when: fmtWhen_(t) };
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
      if (grade) guardRemember_(grade, kept);
      continue;
    }
    if (ev.status !== 'cancelled') {
      calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, null, null, true);
    }
    if (grade) guardForget_(grade, ev.id);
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
    if (grade) guardRemember_(grade, reverted);
  }
}
