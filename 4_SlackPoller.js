/**
 * [모듈 4] 4_SlackPoller.gs
 * 5분마다 슬랙 채널을 읽어 새 메시지를 일정 동기화로 넘깁니다.
 *  - LockService: 실행이 겹치면 건너뜀(중복 일정 방지)
 *  - 페이지네이션: 메시지가 많아도 빠뜨리지 않음
 *  - 메시지 단위 커밋: 처리한 메시지까지만 LAST_SLACK_TS를 앞으로 옮김
 *  - 재시도 큐: 실패한 메시지는 최대 3번 다시 시도, 그래도 안 되면 관리자에게 DM
 *  - 확인 필요 목록: 건너뜀/최종 실패가 있던 메시지를 기억해 두고, 코드가 바뀌면 자동 재처리 (8_Reprocess.js)
 *  - 일정 없음 가시화: 공지 채널 글이 '일정 없음'으로 판정되면 사유를 로그와 ℹ️ DM으로 남김
 */

const MAX_GEMINI_CALLS_PER_RUN = 15;
const RUN_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script 6분 제한 전에 여유 있게 멈춤
const MAX_RETRY = 3;
const MAX_HISTORY_PAGES = 10;
const BOT_NOTICE_RE = /^(?:📅|🛡️|❌|ℹ️|⟳|🔍|▶|🧹|🤖)/;
const BOT_SENT_TS_KEY = 'BOT_SENT_TS';

/** 시간 트리거 진입점 (1분마다: 슬랙 폴링 + 새 공지 즉시 미러링) */
function pollSlack() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    console.log('이전 실행이 아직 진행 중이라 이번 실행은 건너뜁니다.');
    return;
  }
  try {
    pollSlack_();
  } finally {
    try {
      guardFlush_(); // 슬랙 동기화가 바꾼 스냅샷 저장 (중간에 멈춰도 저장)
    } catch (e) {
      console.warn('가드 스냅샷 저장 실패: ' + e.message);
    }
    lock.releaseLock();
  }
}

/** 시간 트리거 진입점 (5분마다: 마스터 GUI 수정 감지·학습 + 마스터→공유 단방향 미러링) */
function runGuardTrigger() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    console.log('다른 작업이 진행 중이라 이번 가드 실행은 건너뜁니다.');
    return;
  }
  try {
    let c = null;
    try { c = cfg_(); } catch (e) { console.warn(e.message); }
    const report = runGuard_(Session.getEffectiveUser().getEmail().toLowerCase());
    if (report.length) {
      console.log(report.join('\n'));
      if (c) notifyOwner_({ c: c }, '🛡️ GSC 캘린더 동기화·학습\n' + report.slice(0, 20).map(r => '• ' + r).join('\n'));
    }
  } catch (e) {
    console.warn('가드·미러링 실행 실패: ' + e.message);
  } finally {
    try { guardFlush_(); } catch (e) { /* 무시 */ }
    lock.releaseLock();
  }
}

function pollSlack_() {
  const props = PropertiesService.getScriptProperties();
  // 트리거를 1분(슬랙) + 5분(가드·미러링)으로 1회 자동 재정비
  if (props.getProperty(TRIGGER_MIGRATE_KEY) !== TRIGGER_MIGRATE_VERSION) {
    try {
      ensureTrigger_();
    } catch (e) {
      console.warn('트리거 자동 재정비 실패: ' + e.message);
    }
  }

  let c = null;
  try {
    c = cfg_();
  } catch (e) {
    console.warn(e.message);
  }

  // 마스터 캘린더가 아직 미생성 상태면 최초 1회만 즉시 부트스트랩
  if (!getMasterCalendarId_()) {
    try {
      const report = runGuard_(Session.getEffectiveUser().getEmail().toLowerCase());
      if (report.length) {
        console.log(report.join('\n'));
        if (c) notifyOwner_({ c: c }, '🛡️ GSC 캘린더 초기화\n' + report.slice(0, 20).map(r => '• ' + r).join('\n'));
      }
    } catch (e) {
      console.warn('마스터 캘린더 초기화 실패: ' + e.message);
    }
  }
  if (!c) return;

  // 2) 슬랙 동기화 (미니 에이전트 컨텍스트: 정규 시간표 + 실제 캘린더 일정 스냅샷)
  const run = { startedAt: Date.now(), geminiCalls: 0, calendarChanged: false };
  let timetable = null;
  let calendarSnapshot = null;
  const ctx = {
    c: c,
    ownerGrade: getOwnerAcademicGrade_(c.props),
    getTimetable: function () { return timetable || (timetable = buildTimetableContext_()); },
    getCalendarSnapshot: function () { return calendarSnapshot || (calendarSnapshot = buildCalendarSnapshotContext_()); },
    invalidateSnapshot: function () { calendarSnapshot = null; run.calendarChanged = true; }
  };

  // 일정 처리 코드 변경 시 확인 필요 목록 자동 재처리 + 1회성 누락 공지 점검
  autoReprocessIfCodeChanged_(ctx, run);

  for (const channelId of c.channelIds) {
    try {
      processRetryQueue_(ctx, channelId, run);

      const stateKey = 'LAST_SLACK_TS_' + channelId;
      let lastTs = c.props.getProperty(stateKey);
      if (!lastTs) {
        lastTs = String(Math.floor(Date.now() / 1000) - 7 * 86400);
        console.log(`[${channelId}] 최초 실행: 최근 7일 메시지부터 읽습니다.`);
      }

      const messages = fetchMessagesSince_(c.slackToken, channelId, lastTs);
      for (const msg of messages) {
        if (outOfBudget_(run)) {
          console.log('이번 실행의 처리 한도에 도달했습니다. 나머지는 다음 실행에서 이어서 처리합니다.');
          break;
        }
        if (handleMessage_(ctx, channelId, msg)) run.geminiCalls++;
        c.props.setProperty(stateKey, msg.ts); // 처리한 메시지까지만 커밋
      }
      if (outOfBudget_(run)) break;
    } catch (e) {
      console.warn(`[${channelId}] 채널 폴링 실패(다른 채널은 계속 진행): ${e.message}`);
    }
  }

  // 3) 슬랙 공지로 마스터 캘린더가 변경됐으면 공유 캘린더('GSC')에 지연 없이 즉시 미러링
  if (run.calendarChanged) {
    const mirrorReport = mirrorNow_(c.ownerEmail);
    if (mirrorReport.length) console.log(mirrorReport.join('\n'));
  }
}

function outOfBudget_(run) {
  return run.geminiCalls >= MAX_GEMINI_CALLS_PER_RUN || Date.now() - run.startedAt > RUN_BUDGET_MS;
}

/** oldest 이후의 모든 메시지를 오래된 순서로 반환합니다. */
function fetchMessagesSince_(token, channelId, oldest) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const data = slackApi_(token, 'conversations.history', {
      channel: channelId, oldest: oldest, inclusive: false, limit: 200, cursor: cursor
    });
    all.push.apply(all, data.messages || []);
    cursor = data.response_metadata && data.response_metadata.next_cursor;
    if (!data.has_more || !cursor) break;
    if (page === MAX_HISTORY_PAGES - 1) {
      console.warn(`[${channelId}] 메시지가 ${all.length}개를 넘어 일부만 읽었습니다.`);
    }
  }
  return all.sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
}

function fetchSingleMessage_(token, channelId, ts) {
  const data = slackApi_(token, 'conversations.history', {
    channel: channelId, latest: ts, oldest: ts, inclusive: true, limit: 1
  });
  return (data.messages || []).find(m => m.ts === ts) || null;
}

/** 본문(msg.text)과 전달·공유된 첨부 글(msg.attachments)을 합쳐 반환합니다. */
function extractMessageText_(msg) {
  const chunks = [];
  const main = String((msg && msg.text) || '').trim();
  if (main) chunks.push(main);
  if (msg && Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) {
      const sub = [att.title, att.text || att.fallback].filter(Boolean).join('\n').trim();
      if (sub && chunks.indexOf(sub) === -1) chunks.push(sub);
    }
  }
  return chunks.join('\n\n').trim();
}

function isBotSentTs_(props, ts) {
  if (!props || !ts) return false;
  try {
    const list = JSON.parse(props.getProperty(BOT_SENT_TS_KEY) || '[]');
    return list.indexOf(String(ts)) !== -1;
  } catch (e) {
    return false;
  }
}

function rememberBotSentTs_(props, ts) {
  if (!props || !ts) return;
  try {
    const list = JSON.parse(props.getProperty(BOT_SENT_TS_KEY) || '[]');
    list.push(String(ts));
    props.setProperty(BOT_SENT_TS_KEY, JSON.stringify(list.slice(-60)));
  } catch (e) {
    // 무시
  }
}

function isCandidate_(msg, channelId, props) {
  // 일반 글, 파일 첨부 글, 스레드 채널 공유 글, 학사/공지 봇 글만 처리 (입장/퇴장/삭제 이벤트 등은 제외)
  const okSubtypes = [undefined, 'file_share', 'thread_broadcast', 'bot_message'];
  if (!msg || okSubtypes.indexOf(msg.subtype) === -1) return false;
  const text = extractMessageText_(msg);
  // 봇 자신이 보낸 알림 메시지는 이중 차단 (이모지 접두어 + 발송 ts 기록 → @ 없이도 무한 루프 0)
  if (BOT_NOTICE_RE.test(text) || isBotSentTs_(props, msg.ts)) return false;
  const hasFiles = Array.isArray(msg.files) && msg.files.length > 0;
  return text.length >= 4 || hasFiles;
}

/** 반영된 일정이 있으면 스냅샷을 무효화(즉시 미러링 대상 표시 포함)하고 결과를 알립니다. */
function finishMessageSync_(ctx, channelId, ts, result) {
  if (result && result.applied && result.applied.length && ctx.invalidateSnapshot) {
    ctx.invalidateSnapshot(); // 캘린더가 바뀌었으므로 다음 메시지는 최신 스냅샷으로 판단
  }
  notifyOwnerResult_(ctx, channelId, ts, result);
}

/** 메시지 하나를 처리합니다. 예외를 던지지 않고, Gemini를 호출했으면 true를 반환합니다. */
function handleMessage_(ctx, channelId, msg) {
  if (!isCandidate_(msg, channelId, ctx.c.props)) return false;
  try {
    const result = syncMessage_(ctx, channelId, msg);
    finishMessageSync_(ctx, channelId, msg.ts, result);
  } catch (e) {
    console.error(`[${channelId}] ts=${msg.ts} 처리 실패, 재시도 큐에 넣습니다: ${e.message}`);
    updateRetryQueue_(ctx.c.props, channelId, q => {
      q[msg.ts] = { attempts: 1, lastError: String(e.message).slice(0, 300) };
    });
  }
  return true;
}

function processRetryQueue_(ctx, channelId, run) {
  const key = 'RETRY_' + channelId;
  const queue = JSON.parse(ctx.c.props.getProperty(key) || '{}');
  const tsList = Object.keys(queue);
  if (!tsList.length) return;

  for (const ts of tsList) {
    if (outOfBudget_(run)) break;
    const item = queue[ts];
    try {
      const msg = fetchSingleMessage_(ctx.c.slackToken, channelId, ts);
      if (msg && isCandidate_(msg, channelId, ctx.c.props)) {
        run.geminiCalls++;
        const result = syncMessage_(ctx, channelId, msg);
        finishMessageSync_(ctx, channelId, ts, result);
      }
      delete queue[ts]; // 성공했거나, 원문이 삭제됨
    } catch (e) {
      item.attempts++;
      item.lastError = String(e.message).slice(0, 300);
      if (item.attempts >= MAX_RETRY) {
        markNeedsReview_(ctx.c.props, channelId, ts, '최종 실패: ' + item.lastError);
        notifyOwner_(ctx, `❌ 슬랙 메시지를 ${MAX_RETRY}번 시도했지만 캘린더에 반영하지 못했습니다.\n` +
          `<${permalink_(ctx.c, channelId, ts)}|원문 보기>\n마지막 오류: ${item.lastError}`);
        delete queue[ts];
      }
    }
  }
  ctx.c.props.setProperty(key, JSON.stringify(queue));
}

function updateRetryQueue_(props, channelId, mutate) {
  const key = 'RETRY_' + channelId;
  const queue = JSON.parse(props.getProperty(key) || '{}');
  mutate(queue);
  props.setProperty(key, JSON.stringify(queue));
}

function permalink_(c, channelId, ts) {
  return `${c.workspaceUrl}/archives/${channelId}/p${String(ts).replace('.', '')}`;
}

/** 반영 결과를 로그와 관리자 DM으로 알립니다. 공지 채널 글은 '일정 없음'이어도 사유를 남깁니다. */
function notifyOwnerResult_(ctx, channelId, ts, result) {
  const link = permalink_(ctx.c, channelId, ts);
  const skipped = !!result && result.applied.some(a => a.skipped);
  if (skipped) {
    markNeedsReview_(ctx.c.props, channelId, ts, result.applied.filter(a => a.skipped).map(a => a.reason).join(' / '));
  } else {
    clearNeedsReview_(ctx.c.props, channelId, ts);
  }

  if (!result || !result.applied.length) {
    const reason = (result && result.reason) || '(사유 없음)';
    console.log(`[${channelId}] ts=${ts} 일정 없음 판단: ${reason} (${link})`);
    if (ANNOUNCEMENT_CHANNEL_IDS.indexOf(channelId) !== -1) {
      const ch = typeof channelLabel_ === 'function' ? channelLabel_(ctx.c, channelId) : channelId;
      notifyOwner_(ctx, `ℹ️ GSC 공지 일정 없음 판단 (${ch} · <${link}|원문>)\n• 사유: ${reason}`);
    }
    return;
  }

  const lines = result.applied.map(a => a.skipped
    ? `• ⚠️ 건너뜀: ${a.title || '(제목 없음)'} — ${a.reason}`
    : `• ${a.grade} | ${a.kind} | ${a.title} | ${a.when}`);
  const tail = skipped ? '\n↻ 건너뛴 항목이 있어 확인 필요 목록에 올렸습니다. 코드를 고치면 자동으로 다시 처리합니다.' : '';
  console.log(`[${channelId}] ts=${ts} 캘린더 반영:\n${lines.join('\n')}`);
  notifyOwner_(ctx, `📅 GSC 캘린더 반영 (<${link}|원문>)\n` + lines.join('\n') + tail);
}

function notifyOwner_(ctx, text) {
  try {
    const res = slackApi_(ctx.c.slackToken, 'chat.postMessage', { channel: ctx.c.ownerSlackId, text: text }, 'post');
    if (res && res.ts && ctx.c && ctx.c.props) rememberBotSentTs_(ctx.c.props, res.ts);
  } catch (e) {
    console.warn('관리자 DM 발송 실패: ' + e.message);
  }
}
