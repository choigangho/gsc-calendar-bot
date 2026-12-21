/**
 * [모듈 8] 8_Reprocess.js
 * 코드를 고친 뒤, 전에 '건너뜀'이나 '최종 실패'였던 슬랙 공지를 새 코드로 다시 처리합니다.
 *
 *  ▶ reprocessNeedsReview : 실행 버튼 한 번 → 확인 필요 목록 전체를 다시 처리
 *  ▶ reprocessLinks       : 아래 REPROCESS_LINKS에 슬랙 링크를 넣고 실행 → 그 공지만 다시 처리
 *  ⟳ 자동                 : 일정 처리 코드(5_EventSync.js)가 바뀐 걸 감지하면 다음 pollSlack 때 목록을 자동 재처리
 *  ▶ migrateSourceFormat  : 기존 일정의 출처 표기를 새 양식(#채널명 · 날짜(요일) 시각 + 링크)으로 수동 일괄 변경
 */

/** 특정 공지를 다시 처리하고 싶을 때 슬랙 링크(메시지 링크 복사)를 넣으세요. */
const REPROCESS_LINKS = [];

const REVIEW_KEY = 'NEEDS_REVIEW';       // { "<채널>:<ts>": { at, reason } }
const SYNC_HASH_KEY = 'SYNC_CODE_HASH';  // 마지막으로 재처리한 일정 처리 코드의 지문
const SOURCE_FORMAT_KEY = 'SOURCE_FORMAT_VERSION';
const SOURCE_FORMAT_VERSION = '2';       // 2 = "#채널명 · 2026-11-16(월) 13:59" 양식
const REVIEW_MAX_AGE_DAYS = 30;

// 2026-11-16 16:01 KST 이후 누락 공지(겨울방학 공지 포함) 1회 자동 점검·소급 반영 버전 키
const AUDIT_BACKFILL_KEY = 'AUDIT_BACKFILL_VERSION';
const AUDIT_BACKFILL_VERSION = '2026-11-26-v1';
const AUDIT_SINCE_TS = '1794812460.000000'; // 2026-11-16T16:01:00+09:00

// 기존 공유 캘린더에 남아 있는 청소 일정을 정리하고 본인 당번만 개인 캘린더로 이관하는 1회 키
const CLEANING_MIGRATE_KEY = 'CLEANING_MIGRATE_VERSION';
const CLEANING_MIGRATE_VERSION = '2026-11-26-v2';

// 2026-2 기말시험 주간(12/8 화 ~ 12/11 금) 시험 외 정규수업 일괄 제거 1회 키
const FINALS_CLEANUP_KEY = 'FINALS_CLEANUP_VERSION';
const FINALS_CLEANUP_VERSION = '2026-12-08-v1';

// 캘린더 이름을 'GSC 1학년' → 'GSC'로 1회 자동 변경
const CAL_RENAME_KEY = 'CAL_RENAME_VERSION';
const CAL_RENAME_VERSION = '2026-12-08-gsc';

// 2026-12-21 18:56 동계 특강 PDF 공지(1/18 이후 누락분 포함) 1회 자동 재처리 키
const REPROCESS_1221_KEY = 'REPROCESS_1221_PDF_VERSION';
const REPROCESS_1221_VERSION = '2026-12-21-v2';
const REPROCESS_1221_TARGET = 'C0B068U7C7P:1797847013.149719';

// ───────────────────────────── 실행 버튼용 ─────────────────────────────

/** ▶ 확인 필요 목록 전체를 다시 처리합니다. */
function reprocessNeedsReview() {
  withScriptLock_(ctx => {
    const keys = Object.keys(loadReview_(ctx.c.props));
    if (!keys.length) {
      console.log('확인 필요 목록이 비어 있습니다.');
      return;
    }
    reprocessKeys_(ctx, keys, '▶ 수동 재처리 (확인 필요 목록)');
  });
}

/** ▶ REPROCESS_LINKS에 넣은 공지만 다시 처리합니다. */
function reprocessLinks() {
  const keys = REPROCESS_LINKS.map(parseSlackLink_).filter(Boolean);
  if (!keys.length) {
    console.log('REPROCESS_LINKS에 올바른 슬랙 메시지 링크가 없습니다.');
    return;
  }
  withScriptLock_(ctx => reprocessKeys_(ctx, keys, '▶ 수동 재처리 (링크 지정)'));
}

/** ▶ 지금 목록에 무엇이 있는지 로그로 봅니다. */
function showNeedsReview() {
  const props = PropertiesService.getScriptProperties();
  const review = loadReview_(props);
  const keys = Object.keys(review);
  console.log(keys.length
    ? keys.map(k => `${k} | ${review[k].at} | ${review[k].reason}`).join('\n')
    : '확인 필요 목록이 비어 있습니다.');
}

/** ▶ 기존 일정의 출처 표기를 새 양식으로 바꿉니다(수동 실행 전용). */
function migrateSourceFormat() {
  requireOwner_();
  withScriptLock_(ctx => {
    const report = migrateSourceFormat_(ctx);
    ctx.c.props.setProperty(SOURCE_FORMAT_KEY, SOURCE_FORMAT_VERSION);
    notifyOwner_(ctx, report);
    console.log(report);
  });
}

// ───────────────────────────── 자동 재처리 & 1회 점검 ─────────────────────────────

/** pollSlack_ 안(락을 잡은 상태)에서 호출됩니다. */
function autoReprocessIfCodeChanged_(ctx, run) {
  const props = ctx.c.props;

  // 1) 기존 공유 캘린더 청소 일정 정리 → 본인 당번만 개인 캘린더로 이관·복구 (1회)
  if (props.getProperty(CLEANING_MIGRATE_KEY) !== CLEANING_MIGRATE_VERSION) {
    migrateCleaningEventsOnce_(ctx, run);
  }

  // 1-b) 2026-2 기말시험 주간(12/8 화 ~ 12/11 금) 시험 외 정규수업 1회 정리
  if (props.getProperty(FINALS_CLEANUP_KEY) !== FINALS_CLEANUP_VERSION) {
    const workCalId = getWorkCalendarId_();
    if (workCalId) {
      const res = applyCancelRange_(workCalId, 1, {
        title: '기말시험 주간 정규수업 정리',
        startDate: '2026-12-08',
        endDate: '2026-12-11'
      }, false);
      props.setProperty(FINALS_CLEANUP_KEY, FINALS_CLEANUP_VERSION);
      if (ctx.invalidateSnapshot) ctx.invalidateSnapshot();
      notifyOwner_(ctx, `🧹 [기말시험 주간 반영 완료] ${res.title} (${res.when})`);
    }
  }

  // 1-c) 캘린더 이름을 'GSC'로 1회 자동 변경
  if (props.getProperty(CAL_RENAME_KEY) !== CAL_RENAME_VERSION) {
    const sharedCalId = getSharedCalendarId_();
    if (sharedCalId) {
      calApi_('patch', `/calendars/${enc_(sharedCalId)}`, {
        summary: 'GSC',
        description: '영진전문대학교 글로벌시스템융합과(GSC) 시간표 및 공지 자동화 캘린더 (자동 복구 보호 중)'
      });
      props.setProperty(CAL_RENAME_KEY, CAL_RENAME_VERSION);
      console.log('✅ 캘린더 이름을 "GSC"로 변경했습니다.');
    }
  }

  // 1-d) 2026-12-21 18:56 동계 특강 PDF 공지 1회 자동 재처리 (1/18 이후 전체 주차 반영)
  if (props.getProperty(REPROCESS_1221_KEY) !== REPROCESS_1221_VERSION && !outOfBudget_(run)) {
    reprocessKeys_(ctx, [REPROCESS_1221_TARGET], '⟳ 12/21 동계특강 PDF 전체 재처리', run);
    props.setProperty(REPROCESS_1221_KEY, REPROCESS_1221_VERSION);
  }

  // 2) 11/16 16:01 이후 공지 수신 현황 점검 및 미반영 공지(11/26 겨울방학 공지 등) 1회 자동 반영
  if (props.getProperty(AUDIT_BACKFILL_KEY) !== AUDIT_BACKFILL_VERSION) {
    runNov26AuditOnce_(ctx, run);
  }

  // 2) 일정 처리 코드 해시 변경 감지 → 확인 필요 목록 자동 재처리
  const hash = syncCodeHash_();
  const prev = props.getProperty(SYNC_HASH_KEY);
  if (prev === hash) return;
  if (!prev) {
    props.setProperty(SYNC_HASH_KEY, hash);
    return;
  }
  const keys = Object.keys(loadReview_(props));
  if (keys.length && !outOfBudget_(run)) {
    console.log(`일정 처리 코드가 바뀌어 확인 필요 공지 ${keys.length}건을 다시 처리합니다.`);
    reprocessKeys_(ctx, keys, '⟳ 코드 변경 감지 → 자동 재처리', run);
  }
  props.setProperty(SYNC_HASH_KEY, hash);
}

/**
 * 기존 1학년 공유 캘린더(방금 삭제된 이력 포함)에서 청소/당번 일정을 점검해
 * 공유 캘린더에서는 제거하고, 관리자 본인(최강호/2623123)이 포함된 일정만 개인 캘린더('primary')로 복구·이관합니다.
 * 캘린더 이력에서 본인 일정을 못 찾으면 최근 90일 슬랙 공지의 청소 글(이미지/PDF 포함)에서 직접 재추출합니다.
 */
function migrateCleaningEventsOnce_(ctx, run) {
  const sharedCalId = getWorkCalendarId_();
  const personalCalId = getPersonalCalendarId_();
  if (!sharedCalId) return;

  const now = Date.now();
  const timeMin = new Date(now - 30 * 86400 * 1000).toISOString();
  const timeMax = new Date(now + 180 * 86400 * 1000).toISOString();
  const items = listEvents_(sharedCalId, { timeMin: timeMin, timeMax: timeMax, showDeleted: true });

  let removed = 0;
  let movedMine = 0;
  const logs = [];

  for (const ev of items) {
    const title = String(ev.summary || '').trim();
    if (!title || !CLEANING_RE.test(title)) continue;

    const full = title + '\n' + String(ev.description || '');
    const isMine = mentionsOwner_(full, ctx.c.ownerKeywords);

    if (isMine && ev.start && ev.end) {
      const already = listEvents_(personalCalId, {
        privateExtendedProperty: 'migratedFrom=' + ev.id,
        singleEvents: false
      }).some(x => x.status !== 'cancelled');

      if (!already) {
        const sourceLines = String(ev.description || '')
          .split('\n')
          .filter(l => /^(?:추가 )?출처:|https?:\/\/\S+slack\.com/.test(l.trim()));
        const cleanDesc = ['개인 청소 당번 일정 (공유 캘린더에서 자동 분리)', '']
          .concat(sourceLines)
          .join('\n').trim();
        const body = {
          summary: title.startsWith('🧹') ? title : '🧹 ' + title,
          description: cleanDesc,
          location: ev.location || '',
          start: ev.start,
          end: ev.end,
          colorId: '10',
          extendedProperties: { private: { migratedFrom: ev.id, scope: 'PERSONAL' } }
        };
        calApi_('post', `/calendars/${enc_(personalCalId)}/events`, body);
        movedMine++;
        logs.push(`  - 🧹 개인 캘린더 복구·이관: ${body.summary} (${fmtWhen_(body)})`);
      }
    }

    if (ev.status !== 'cancelled') {
      calApi_('delete', `/calendars/${enc_(sharedCalId)}/events/${enc_(ev.id)}`, null, null, true);
      guardForget_(1, ev.id);
      removed++;
    }
  }

  // 캘린더 이력에서 본인 청소 일정을 못 찾았으면 최근 90일 슬랙 공지에서 청소 글(이미지/PDF 포함) 직접 재추출
  if (movedMine === 0) {
    const oldest = String(Math.floor((now - 90 * 86400 * 1000) / 1000));
    for (const channelId of ANNOUNCEMENT_CHANNEL_IDS) {
      if (ctx.c.channelIds.indexOf(channelId) === -1) continue;
      const msgs = fetchMessagesSince_(ctx.c.slackToken, channelId, oldest);
      for (const msg of msgs) {
        if (run && outOfBudget_(run)) break;
        const txt = extractMessageText_(msg);
        const fileNames = (msg.files || []).map(f => f.name || '').join(' ');
        if (!CLEANING_RE.test(txt) && !CLEANING_RE.test(fileNames)) continue;
        try {
          if (run && run.geminiCalls > 0) Utilities.sleep(1200);
          if (run) run.geminiCalls++;
          const res = syncMessage_(ctx, channelId, msg);
          for (const a of res.applied || []) {
            if (!a.skipped) {
              movedMine++;
              logs.push(`  - 🧹 슬랙 원문에서 개인 복구: ${a.title} (${a.when})`);
            }
          }
        } catch (e) {
          console.warn(`청소 공지 재추출 실패(${channelId}:${msg.ts}): ${e.message}`);
        }
      }
    }
  }

  ctx.c.props.setProperty(CLEANING_MIGRATE_KEY, CLEANING_MIGRATE_VERSION);
  const report = `🧹 [청소 일정 복구·정리 완료] 공유 캘린더 삭제 ${removed}건 / 본인(${ctx.c.ownerKeywords.join('·')}) 개인 캘린더 반영 ${movedMine}건` +
    (logs.length ? '\n' + logs.join('\n') : '');
  console.log(report);
  notifyOwner_(ctx, report);
}

/** 2026-11-16 16:01 KST 이후 공지 채널 메시지를 점검하고 아직 반영되지 않은 일정을 반영합니다. */
function runNov26AuditOnce_(ctx, run) {
  const props = ctx.c.props;
  const lines = [];
  let incomplete = false;

  for (const channelId of ANNOUNCEMENT_CHANNEL_IDS) {
    if (ctx.c.channelIds.indexOf(channelId) === -1) continue;
    const lastTs = props.getProperty('LAST_SLACK_TS_' + channelId);
    if (!lastTs || parseFloat(lastTs) <= parseFloat(AUDIT_SINCE_TS)) continue;

    const chLabel = channelLabel_(ctx.c, channelId);
    const msgs = fetchMessagesSince_(ctx.c.slackToken, channelId, AUDIT_SINCE_TS)
      .filter(m => parseFloat(m.ts) <= parseFloat(lastTs) && isCandidate_(m, channelId, ctx.c.props));

    if (!msgs.length) {
      lines.push(`• ${chLabel}: 11/16 16:01 이후 후보 공지 0건`);
      continue;
    }

    lines.push(`• ${chLabel}: 11/16 16:01 이후 후보 공지 ${msgs.length}건 확인`);
    for (const msg of msgs) {
      if (outOfBudget_(run)) {
        incomplete = true;
        lines.push('  - ⏸ 실행 시간 한도로 나머지는 다음 주기에 이어서 점검');
        break;
      }
      const slackKey = channelId + ':' + msg.ts;
      const link = permalink_(ctx.c, channelId, msg.ts);
      const whenKst = Utilities.formatDate(new Date(parseFloat(msg.ts) * 1000), TZ, 'M/d HH:mm');

      if (hasExistingSync_(slackKey)) {
        lines.push(`  - ✅ [${whenKst}] 이미 캘린더에 반영됨 (<${link}|원문>)`);
        continue;
      }

      try {
        if (run.geminiCalls > 0) Utilities.sleep(1200);
        run.geminiCalls++;
        const result = syncMessage_(ctx, channelId, msg);
        const skipped = result.applied.some(a => a.skipped);
        if (skipped) {
          markNeedsReview_(props, channelId, msg.ts, result.applied.filter(a => a.skipped).map(a => a.reason).join(' / '));
        } else {
          clearNeedsReview_(props, channelId, msg.ts);
        }
        if (!result.applied.length) {
          lines.push(`  - ℹ️ [${whenKst}] 일정 없음 판단: ${result.reason || '(사유 없음)'} (<${link}|원문>)`);
        } else {
          const summary = result.applied.map(a => a.skipped
            ? `⚠️ 건너뜀(${a.title}: ${a.reason})`
            : `${a.grade} ${a.kind}: ${a.title} (${a.when})`).join(' / ');
          lines.push(`  - 📅 [${whenKst}] 새로 반영 → ${summary} (<${link}|원문>)`);
        }
      } catch (e) {
        incomplete = true;
        lines.push(`  - ❌ [${whenKst}] 점검 중 오류(다음 주기에 재시도): ${String(e.message).slice(0, 120)} (<${link}|원문>)`);
      }
    }
  }

  if (lines.length) {
    const report = '🔍 [자동 점검] 11/16 16:01 이후 공지 누락 점검 및 재처리 결과\n' + lines.join('\n');
    console.log(report);
    notifyOwner_(ctx, report);
  }
  if (!incomplete) {
    props.setProperty(AUDIT_BACKFILL_KEY, AUDIT_BACKFILL_VERSION);
  }
}

/** 해당 슬랙 메시지로 생성·연결·휴강 처리된 일정이 이미 있는지 확인합니다 (1학년 공유 + 개인 캘린더). */
function hasExistingSync_(slackKey) {
  const sk = srcKey_(slackKey);
  const cals = [getWorkCalendarId_(), getPersonalCalendarId_()].filter(Boolean);
  for (const calId of cals) {
    if (listEvents_(calId, { privateExtendedProperty: 'slackKey=' + slackKey, singleEvents: false }).some(e => e.status !== 'cancelled')) return true;
    if (listEvents_(calId, { privateExtendedProperty: sk + '=1', singleEvents: false }).some(e => e.status !== 'cancelled')) return true;
    if (listEvents_(calId, { privateExtendedProperty: 'cancelledBy=' + slackKey }).some(e => e.status !== 'cancelled')) return true;
  }
  return false;
}

/** 일정 처리 핵심 함수들의 소스로 만든 지문. 5_EventSync.js를 고치면 값이 바뀝니다. */
function syncCodeHash_() {
  const fns = [syncMessage_, extractEventsWithGemini_, validateEvent_, applyEvent_];
  if (typeof fillTimesFromPeriods_ === 'function') fns.push(fillTimesFromPeriods_);
  if (typeof findCandidates_ === 'function') fns.push(findCandidates_);
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, fns.map(String).join('\n'), Utilities.Charset.UTF_8);
  return Utilities.base64Encode(bytes);
}

// ───────────────────────────── 공통 ─────────────────────────────

function reprocessKeys_(ctx, keys, label, run) {
  const results = [];
  for (const key of keys) {
    if (run && outOfBudget_(run)) {
      results.push('• ⏸ 처리 한도 도달 — 나머지는 다음 실행에서');
      break;
    }
    const sep = key.indexOf(':');
    const channelId = key.slice(0, sep);
    const ts = key.slice(sep + 1);
    const link = permalink_(ctx.c, channelId, ts);
    try {
      const msg = fetchSingleMessage_(ctx.c.slackToken, channelId, ts);
      if (!msg) {
        clearNeedsReview_(ctx.c.props, channelId, ts);
        results.push(`• 🗑 원문이 삭제되어 목록에서 뺌 (<${link}|원문>)`);
        continue;
      }
      if (run) run.geminiCalls++;
      const result = syncMessage_(ctx, channelId, msg);
      finishMessageSync_(ctx, channelId, ts, result);
      const skippedCount = result.applied.filter(a => a.skipped).length;
      results.push(skippedCount
        ? `• ⚠️ 아직 건너뜀 ${skippedCount}건 (<${link}|원문>)`
        : `• ✅ 해결 (<${link}|원문>)`);
    } catch (e) {
      markNeedsReview_(ctx.c.props, channelId, ts, '재처리 실패: ' + e.message);
      results.push(`• ❌ 재처리 실패: ${String(e.message).slice(0, 120)} (<${link}|원문>)`);
    }
  }
  notifyOwner_(ctx, `${label}\n` + results.join('\n'));
  console.log(`${label}\n` + results.join('\n'));
}

function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    console.log('pollSlack이 실행 중입니다. 잠시 뒤 다시 실행하세요.');
    return;
  }
  try {
    const c = cfg_();
    let timetable = null;
    let calendarSnapshot = null;
    const ctx = {
      c: c,
      ownerGrade: getOwnerAcademicGrade_(c.props),
      getTimetable: function () { return timetable || (timetable = buildTimetableContext_()); },
      getCalendarSnapshot: function () { return calendarSnapshot || (calendarSnapshot = buildCalendarSnapshotContext_()); },
      invalidateSnapshot: function () { calendarSnapshot = null; }
    };
    fn(ctx);
  } finally {
    try {
      guardFlush_();
    } catch (e) {
      console.warn('가드 스냅샷 저장 실패: ' + e.message);
    }
    lock.releaseLock();
  }
}

function parseSlackLink_(url) {
  const m = String(url || '').match(/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/);
  return m ? `${m[1]}:${m[2]}.${m[3]}` : null;
}

function loadReview_(props) {
  const review = JSON.parse(props.getProperty(REVIEW_KEY) || '{}');
  const limit = Date.now() - REVIEW_MAX_AGE_DAYS * 86400 * 1000;
  let changed = false;
  for (const k of Object.keys(review)) {
    if (new Date(review[k].at).getTime() < limit) {
      delete review[k];
      changed = true;
    }
  }
  if (changed) props.setProperty(REVIEW_KEY, JSON.stringify(review));
  return review;
}

function markNeedsReview_(props, channelId, ts, reason) {
  const review = loadReview_(props);
  review[channelId + ':' + ts] = { at: new Date().toISOString(), reason: String(reason || '').slice(0, 200) };
  props.setProperty(REVIEW_KEY, JSON.stringify(review));
}

function clearNeedsReview_(props, channelId, ts) {
  const review = loadReview_(props);
  const k = channelId + ':' + ts;
  if (!(k in review)) return;
  delete review[k];
  props.setProperty(REVIEW_KEY, JSON.stringify(review));
}

// ───────────────────────────── 출처 양식 일괄 변경 ─────────────────────────────

const SLACK_LINK_RE = /^https:\/\/\S+\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})\s*$/;

function rewriteSourceLines_(c, description) {
  const lines = String(description || '').split('\n');
  let changed = false;
  for (let i = 0; i + 1 < lines.length; i++) {
    const m = lines[i + 1].trim().match(SLACK_LINK_RE);
    const head = lines[i].match(/^(추가 )?출처:\s*(.*)$/);
    if (!m || !head) continue;
    const channelId = m[1];
    const ts = m[2] + '.' + m[3];
    const keep = head[2].split(/,\s*/).map(x => x.trim())
      .filter(x => x && x.charAt(0) !== '#' && x.indexOf('슬랙') !== 0);
    const fresh = sourceText_(c, channelId, ts, lines[i + 1].trim()).split('\n')[0];
    const rebuilt = (head[1] || '') + (keep.length ? fresh.replace('출처: ', '출처: ' + keep.join(', ') + ', ') : fresh);
    if (rebuilt !== lines[i]) {
      lines[i] = rebuilt;
      changed = true;
    }
  }
  return changed ? lines.join('\n') : null;
}

function migrateSourceFormat_(ctx) {
  const timeMin = new Date(Date.now() - 180 * 86400 * 1000).toISOString();
  const timeMax = new Date(Date.now() + 365 * 86400 * 1000).toISOString();
  let updated = 0;
  const samples = [];
  const calId = getWorkCalendarId_();
  if (calId) {
    for (const ev of listEvents_(calId, { timeMin: timeMin, timeMax: timeMax })) {
      if (ev.status === 'cancelled' || ev.recurringEventId) continue;
      const next = rewriteSourceLines_(ctx.c, ev.description);
      if (next === null) continue;
      const patched = calApi_('patch', `/calendars/${enc_(calId)}/events/${enc_(ev.id)}`, { description: next });
      guardRemember_(1, patched);
      updated++;
      if (samples.length < 5) samples.push(`• 1학년 | ${ev.summary}`);
    }
  }
  return `출처 표기 일괄 변경: ${updated}건` + (samples.length ? '\n' + samples.join('\n') + (updated > samples.length ? '\n• …' : '') : '');
}
