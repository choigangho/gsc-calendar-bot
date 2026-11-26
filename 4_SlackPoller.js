/**
 * [모듈 4] 4_SlackPoller.gs
 * 5분마다 슬랙 채널을 읽어 새 메시지를 일정 동기화로 넘깁니다.
 *  - LockService: 실행이 겹치면 건너뜀(중복 일정 방지)
 *  - 페이지네이션: 메시지가 많아도 빠뜨리지 않음
 *  - 메시지 단위 커밋: 처리한 메시지까지만 LAST_SLACK_TS를 앞으로 옮김
 *  - 재시도 큐: 실패한 메시지는 최대 3번 다시 시도, 그래도 안 되면 관리자에게 DM
 */

const MAX_GEMINI_CALLS_PER_RUN = 15;
const RUN_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script 6분 제한 전에 여유 있게 멈춤
const MAX_RETRY = 3;
const MAX_HISTORY_PAGES = 10;

/** 시간 트리거 진입점 */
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

function pollSlack_() {
  // 1) 가드 먼저: Slack 설정이 비어 있어도 캘린더는 지킨다
  let c = null;
  try {
    c = cfg_();
  } catch (e) {
    console.warn(e.message);
  }
  try {
    const report = runGuard_(Session.getEffectiveUser().getEmail().toLowerCase());
    if (report.length) {
      console.log(report.join('\n'));
      if (c) notifyOwner_({ c: c }, '🛡️ GSC 캘린더 가드\n' + report.slice(0, 20).map(r => '• ' + r).join('\n'));
    }
  } catch (e) {
    console.warn('가드 실행 실패: ' + e.message);
  }
  if (!c) return;

  // 2) 슬랙 동기화
  const run = { startedAt: Date.now(), geminiCalls: 0 };
  let timetable = null;
  const ctx = {
    c: c,
    ownerGrade: getOwnerAcademicGrade_(c.props),
    getTimetable: function () { return timetable || (timetable = buildTimetableContext_()); }
  };

  for (const channelId of c.channelIds) {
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
        return;
      }
      if (handleMessage_(ctx, channelId, msg)) run.geminiCalls++;
      c.props.setProperty(stateKey, msg.ts); // 처리한 메시지까지만 커밋
    }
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

function isCandidate_(msg) {
  // 일반 글, 파일 첨부 글, 스레드에서 채널로도 보낸 글만 처리 (입장/퇴장/수정/삭제 이벤트 등은 제외)
  const okSubtypes = [undefined, 'file_share', 'thread_broadcast'];
  if (okSubtypes.indexOf(msg.subtype) === -1) return false;
  const text = (msg.text || '').trim();
  const hasFiles = Array.isArray(msg.files) && msg.files.length > 0;
  return text.length >= 4 || hasFiles;
}

/** 메시지 하나를 처리합니다. 예외를 던지지 않고, Gemini를 호출했으면 true를 반환합니다. */
function handleMessage_(ctx, channelId, msg) {
  if (!isCandidate_(msg)) return false;
  try {
    const result = syncMessage_(ctx, channelId, msg);
    notifyOwnerResult_(ctx, channelId, msg.ts, result);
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
      if (msg && isCandidate_(msg)) {
        run.geminiCalls++;
        const result = syncMessage_(ctx, channelId, msg);
        notifyOwnerResult_(ctx, channelId, ts, result);
      }
      delete queue[ts]; // 성공했거나, 원문이 삭제됨
    } catch (e) {
      item.attempts++;
      item.lastError = String(e.message).slice(0, 300);
      if (item.attempts >= MAX_RETRY) {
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

/** 반영 결과를 관리자에게 DM으로 알립니다. 일정이 없는 메시지는 알리지 않습니다. */
function notifyOwnerResult_(ctx, channelId, ts, result) {
  if (!result || !result.applied.length) return;
  const lines = result.applied.map(a => a.skipped
    ? `• ⚠️ 건너뜀: ${a.title || '(제목 없음)'} — ${a.reason}`
    : `• ${a.grade}학년 | ${a.kind} | ${a.title} | ${a.when}`);
  notifyOwner_(ctx, `📅 GSC 캘린더 반영 (<${permalink_(ctx.c, channelId, ts)}|원문>)\n` + lines.join('\n'));
}

function notifyOwner_(ctx, text) {
  try {
    slackApi_(ctx.c.slackToken, 'chat.postMessage', { channel: ctx.c.ownerSlackId, text: text }, 'post');
  } catch (e) {
    console.warn('관리자 DM 발송 실패: ' + e.message);
  }
}
