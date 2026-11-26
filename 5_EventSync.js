/**
 * [모듈 5] 5_EventSync.gs
 * 슬랙 메시지 → Gemini 추출 → 학년별 캘린더 반영.
 *
 * 멱등성: 이 메시지로 만든 일정에는 extendedProperties.private.slackKey = "<채널>:<ts>"를 붙입니다.
 * 같은 메시지를 다시 처리하면(재시도 등) 먼저 그 slackKey가 붙은 일정을 정리하고 새로 만듭니다.
 * → LLM이 제목을 조금 다르게 뽑아도 중복 일정이 생기지 않습니다.
 */

const CANCEL_MARKER_PREFIX = '\n\n[휴강 공지 반영 ';

function syncMessage_(ctx, channelId, msg) {
  const extraction = extractEventsWithGemini_(ctx, channelId, msg);
  const slackKey = channelId + ':' + msg.ts;
  const link = permalink_(ctx.c, channelId, msg.ts);

  for (const g of [1, 2, 3]) {
    const calId = getCalendarIdByGrade_(g);
    if (calId) removePreviousSync_(calId, slackKey, g);
  }

  const applied = [];
  if (!extraction.hasAnySchedule) return { applied: applied, reason: extraction.summaryReason };

  for (const ev of extraction.events || []) {
    const problem = validateEvent_(ev);
    if (problem) {
      applied.push({ skipped: true, title: ev.title, reason: problem });
      continue;
    }
    const grades = normalizeGrades_(ev.targetGrades, ctx.ownerGrade);
    for (const g of grades) {
      const calId = getCalendarIdByGrade_(g);
      if (calId) applied.push(applyEvent_(calId, g, ev, slackKey, link, channelId));
    }
  }
  return { applied: applied, reason: extraction.summaryReason };
}

// ───────────────────────────── Gemini 추출 ─────────────────────────────

function extractEventsWithGemini_(ctx, channelId, msg) {
  const c = ctx.c;
  const announcementText = (msg.text || '').trim();
  const isMyDirectMemo = msg.user === c.ownerSlackId || ANNOUNCEMENT_CHANNEL_IDS.indexOf(channelId) === -1;
  const msgKst = Utilities.formatDate(new Date(parseFloat(msg.ts) * 1000), TZ, "yyyy-MM-dd'T'HH:mm:ss'+09:00' (EEEE)");
  const ownerGrade = ctx.ownerGrade;

  const systemPrompt = [
    '당신은 영진전문대학교 글로벌시스템융합과(GSC) 1학년·2학년·3학년 전체의 슬랙 공지사항 및 일정 메모를 분석하여 각 학년별 "GSC" 구글 캘린더에 일정을 분류·등록하는 AI 비서입니다.',
    `이 메시지가 작성된 한국 시각(KST, Asia/Seoul) 기준 일시는 ${msgKst} 입니다. "내일", "다음 주 화요일" 같은 표현은 이 시각을 기준으로 계산하세요.`,
    `현재 분석 중인 채널 ID는 ${channelId} 이며, 관리자(${ownerGrade}학년)가 직접 적은 개인 메모 여부는 【${isMyDirectMemo}】입니다.`,
    '',
    '[0. 출력 형식 규칙]',
    '- 날짜/시간 정보가 확실하지 않은 일정은 추측하지 말고 events에서 빼세요.',
    '- 종일 일정: isAllDay=true, startDate/endDate는 "YYYY-MM-DD" (endDate는 마지막 날 포함).',
    '- 시간 일정: isAllDay=false, startDateTime/endDateTime은 "YYYY-MM-DDTHH:mm:ss+09:00".',
    '',
    '[1. 학년별(targetGrades) 분류 규칙]',
    '- 각 일정(event)마다 해당되는 학년을 targetGrades 배열(원소: 1, 2, 3 중 선택)로 정확히 지정하세요.',
    '- 하나의 공지나 첨부 이미지 안에 학년별 일정이 따로 적혀 있다면 개별 event로 분리하세요.',
    '- 전 학년 공통 일정은 targetGrades: [1, 2, 3]으로 지정하세요.',
    `- 채널 ${PRIMARY_CHANNEL_ID}는 26학번(현재 ${ownerGrade}학년) 전용 공지 채널이므로 별도 학년 표기가 없으면 targetGrades: [${ownerGrade}]로 지정하세요.`,
    '',
    '[2. 교시 및 강의실 약칭 변환 규칙]',
    '- 1교시: 09:00~10:00 | 2교시: 10:00~11:00 | 3교시: 11:00~12:00',
    '- 4교시: 12:00~13:00 | 5교시: 13:00~14:00 | 6교시: 14:00~15:00',
    '- 7교시: 15:00~16:00 | 8교시: 16:00~17:00 | 9교시: 17:00~18:00',
    '- 강의실 약칭: "창405" -> "영진전문대학교 창조관 405호", "창301" -> "영진전문대학교 창조관 301호", "청410" -> "영진전문대학교 청문관 410호"',
    '',
    '[3. 과목별/유형별 정식 제목 양식, 이모지 및 라벨 색상(colorId) 규칙]',
    DEFAULT_STYLE_GUIDE,
    '',
    '[현재 캘린더에서 스캔된 학년별 정규 시간표]',
    ctx.getTimetable(),
    '',
    '[4. 일정 제목(title) 및 액션(action) 작성 규칙]',
    '- 보강 일정: action="CREATE_OR_UPDATE", 제목은 "[보강] {과목이모지} {정식과목명}"',
    '- 정규 수업 휴강 안내: action="CANCEL_CLASS", 제목은 "[휴강] {과목이모지} {정식과목명}", subjectKeyword에는 정식과목명만, startDateTime/endDateTime에는 휴강되는 수업 시간',
    '- 시험 일정: action="CREATE_OR_UPDATE", 제목은 "📝 [시험] {시험명}" (colorId: "11")',
    '- 마감/신청 기한: action="CREATE_OR_UPDATE", 제목은 "⏰ [마감] {내용}" (colorId: "11")',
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
                action: { type: 'STRING', enum: ['CREATE_OR_UPDATE', 'CANCEL_CLASS'] },
                title: { type: 'STRING' },
                subjectKeyword: { type: 'STRING' },
                colorId: { type: 'STRING' },
                isAllDay: { type: 'BOOLEAN' },
                startDate: { type: 'STRING' },
                endDate: { type: 'STRING' },
                startDateTime: { type: 'STRING' },
                endDateTime: { type: 'STRING' },
                location: { type: 'STRING' },
                description: { type: 'STRING' },
                isImportantReminder: { type: 'BOOLEAN' }
              },
              required: ['targetGrades', 'action', 'title', 'colorId', 'isAllDay', 'description', 'isImportantReminder']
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
      const type = String(res.getHeaders()['Content-Type'] || '').toLowerCase();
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

/** 문제가 있으면 사유 문자열, 괜찮으면 null */
function validateEvent_(ev) {
  if (!ev || !String(ev.title || '').trim()) return '제목 없음';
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
    .replace(/\[(휴강|보강|시험|마감)\]/g, '')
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

function applyEvent_(calId, grade, ev, slackKey, link, channelId) {
  const description = [String(ev.description || '').trim(), '', `대상: ${grade}학년`, `출처: 슬랙 (${channelId})`, link]
    .join('\n').trim();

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

  const body = {
    summary: String(ev.title).trim(),
    description: description,
    location: ev.location || '',
    extendedProperties: { private: { slackKey: slackKey, grade: String(grade) } }
  };
  if (ev.isAllDay) {
    body.start = { date: ev.startDate };
    body.end = { date: addDays_(ev.endDate || ev.startDate, 1) }; // API의 종료일은 '다음 날'(exclusive)
  } else {
    body.start = { dateTime: withKstOffset_(ev.startDateTime), timeZone: TZ };
    body.end = { dateTime: withKstOffset_(ev.endDateTime), timeZone: TZ };
  }
  if (COLOR_RE.test(String(ev.colorId || ''))) body.colorId = String(ev.colorId);
  if (ev.isImportantReminder) {
    body.reminders = { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }, { method: 'popup', minutes: 720 }] };
  }

  const created = calApi_('post', `/calendars/${enc_(calId)}/events`, body);
  guardRemember_(grade, created);
  return { grade: grade, kind: ev.action === 'CANCEL_CLASS' ? '휴강(새 일정)' : '등록', title: body.summary, when: fmtWhen_(body) };
}

/** 휴강 대상이 되는 정규 수업(자동 생성 일정이 아닌 것)을 찾습니다. */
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

/** 이 슬랙 메시지로 만든/바꾼 일정을 원래대로 되돌립니다(재처리 대비). */
function removePreviousSync_(calId, slackKey, grade) {
  const created = listEvents_(calId, { privateExtendedProperty: 'slackKey=' + slackKey, singleEvents: false });
  for (const ev of created) {
    if (ev.status !== 'cancelled') {
      calApi_('delete', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, null, null, true);
    }
    guardForget_(grade, ev.id); // 일부러 지운 것이므로 가드가 복구하지 않게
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
