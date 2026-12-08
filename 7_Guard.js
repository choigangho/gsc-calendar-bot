/**
 * [모듈 7] 7_Guard.js
 * 관리자 전용 마스터 캘린더('GSC (편집용)') → 구독자 공유 캘린더('GSC') 단방향 미러링 + GUI 교정 학습
 *
 *  - 관리자 전용 마스터 캘린더(비공개): 운영자가 구글 캘린더 GUI로 자유롭게 드래그·수정·삭제하고, 봇도 여기에 반영
 *  - 구독자 공유 캘린더('GSC', writer 유지): 과목별 색상을 유지하면서 마스터 상태를 5분마다 단방향 미러링
 *    · 운영자가 마스터에서 바꾼 내용 → 5분 내 공유 캘린더에 자동 배포
 *    · 지인이 공유 캘린더를 실수로 수정·삭제·추가 → 마스터 기준으로 자동 복구/삭제
 *  - GUI 교정 학습: 봇이 슬랙 공지로 만든 일정을 운영자가 GUI에서 수정·삭제하면 변경 전/후 차이를
 *    LEARNED_CORRECTIONS에 자동 저장해 다음 Gemini 프롬프트에 반영
 */

const GUARD_PAST_DAYS = 1;
const GUARD_FUTURE_DAYS = 120;
const GUARD_CHUNK = 8000;
const GUARD_MAX_WRITES_PER_RUN = 60;
const LEARNED_CORRECTIONS_KEY = 'LEARNED_CORRECTIONS';
const MAX_LEARNED_CORRECTIONS = 20;

const guardState_ = {}; // grade -> { snap, dirty }

function guardWindow_() {
  const now = Date.now();
  return {
    min: new Date(now - GUARD_PAST_DAYS * 86400 * 1000),
    max: new Date(now + GUARD_FUTURE_DAYS * 86400 * 1000)
  };
}

/** 스냅샷에 저장할 일정 상태. ext/reminders는 비교하지 않고 생성·학습 판별에 씁니다. */
function canon_(ev) {
  return {
    summary: ev.summary || '',
    description: ev.description || '',
    location: ev.location || '',
    colorId: ev.colorId || '',
    start: ev.start || {},
    end: ev.end || {},
    ext: (ev.extendedProperties && ev.extendedProperties.private) || null,
    reminders: ev.reminders || null
  };
}

function instant_(t) {
  if (!t) return NaN;
  if (t.date) return new Date(t.date + 'T00:00:00+09:00').getTime();
  return new Date(t.dateTime).getTime();
}

function timeKey_(t) {
  if (!t) return '';
  return t.date ? 'D' + t.date : 'T' + instant_(t);
}

function eventSig_(ev) {
  return `${timeKey_(ev.start)}|${timeKey_(ev.end)}|${String(ev.summary || '').trim()}`;
}

function diffFields_(snap, liveEv) {
  const c = canon_(liveEv);
  const diffs = ['summary', 'description', 'location', 'colorId'].filter(f => c[f] !== snap[f]);
  if (timeKey_(c.start) !== timeKey_(snap.start)) diffs.push('start');
  if (timeKey_(c.end) !== timeKey_(snap.end)) diffs.push('end');
  return diffs;
}

function restoreBody_(s) {
  return {
    summary: s.summary,
    description: s.description,
    location: s.location,
    colorId: s.colorId || null,
    start: s.start,
    end: s.end
  };
}

function mirrorInsertBody_(masterEv) {
  const s = canon_(masterEv);
  const body = {
    summary: s.summary,
    description: s.description,
    location: s.location,
    start: s.start,
    end: s.end,
    extendedProperties: { private: { mirrorOf: masterEv.id } }
  };
  if (s.colorId) body.colorId = s.colorId;
  if (s.reminders) body.reminders = s.reminders;
  return body;
}

function mirrorPatchBody_(masterEv, existingPriv) {
  const s = canon_(masterEv);
  const priv = Object.assign({}, existingPriv || {}, { mirrorOf: masterEv.id });
  const body = restoreBody_(s);
  body.extendedProperties = { private: priv };
  if (s.reminders) body.reminders = s.reminders;
  return body;
}

function hasBotSourceExt_(ext) {
  if (!ext) return false;
  return Boolean(ext.slackKey || ext.cancelledBy || Object.keys(ext).some(k => k.indexOf('src_') === 0 && ext[k] === '1'));
}

function fmtSnapWhen_(s) {
  if (!s || !s.start) return '';
  if (s.start.date) return s.start.date + ' 종일';
  try {
    const st = new Date(s.start.dateTime);
    const en = new Date(s.end.dateTime);
    return Utilities.formatDate(st, TZ, 'M/d(E) HH:mm') + '~' + Utilities.formatDate(en, TZ, 'HH:mm');
  } catch (e) {
    return String(s.start.dateTime || '');
  }
}

// ───────────────────────────── 스냅샷 저장소 ─────────────────────────────

function guardLoad_(grade) {
  if (guardState_[grade]) return guardState_[grade].snap;
  const props = PropertiesService.getScriptProperties();
  const n = Number(props.getProperty(`GUARD2_G${grade}_N`) || '0');
  let snap = {};
  if (n) {
    let b64 = '';
    for (let i = 0; i < n; i++) b64 += props.getProperty(`GUARD2_G${grade}_${i}`) || '';
    try {
      const gz = Utilities.newBlob(Utilities.base64Decode(b64), 'application/x-gzip');
      snap = JSON.parse(Utilities.ungzip(gz).getDataAsString());
    } catch (e) {
      console.warn(`${grade}학년 마스터 스냅샷을 읽지 못해 새로 만듭니다: ${e.message}`);
      snap = {};
    }
  }
  guardState_[grade] = { snap: snap, dirty: false };
  return snap;
}

function guardSave_(grade) {
  const st = guardState_[grade];
  if (!st || !st.dirty) return;
  const props = PropertiesService.getScriptProperties();
  const blob = Utilities.newBlob(JSON.stringify(st.snap), 'application/json');
  const b64 = Utilities.base64Encode(Utilities.gzip(blob).getBytes());
  const oldN = Number(props.getProperty(`GUARD2_G${grade}_N`) || '0');
  const n = Math.max(1, Math.ceil(b64.length / GUARD_CHUNK));

  const data = {};
  for (let i = 0; i < n; i++) data[`GUARD2_G${grade}_${i}`] = b64.slice(i * GUARD_CHUNK, (i + 1) * GUARD_CHUNK);
  data[`GUARD2_G${grade}_N`] = String(n);
  props.setProperties(data);
  for (let i = n; i < oldN; i++) props.deleteProperty(`GUARD2_G${grade}_${i}`);
  st.dirty = false;
}

/** 메모리에 있는 마스터 스냅샷 변경분을 저장합니다. pollSlack 끝에서 항상 호출됩니다. */
function guardFlush_() {
  for (const g of Object.keys(guardState_)) guardSave_(g);
}

/** 슬랙 동기화가 마스터에 만든/바꾼 일정을 스냅샷에 기록합니다. */
function guardRemember_(grade, ev) {
  if (!ev || !ev.id) return;
  const snap = guardLoad_(grade);
  snap[ev.id] = canon_(ev);
  guardState_[grade].dirty = true;
}

/** 슬랙 동기화가 마스터에서 일부러 지운 일정을 스냅샷에서 뺍니다. */
function guardForget_(grade, eventId) {
  const snap = guardLoad_(grade);
  if (snap[eventId]) {
    delete snap[eventId];
    guardState_[grade].dirty = true;
  }
}

// ───────────────────────────── GUI 교정 학습 메모리 ─────────────────────────────

function loadLearnedCorrections_() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(LEARNED_CORRECTIONS_KEY);
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function recordCorrection_(kind, beforeSnap, afterEv, diffs) {
  const props = PropertiesService.getScriptProperties();
  const list = loadLearnedCorrections_();
  const afterSnap = afterEv ? canon_(afterEv) : null;
  list.push({
    at: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'),
    kind: kind,
    before: {
      summary: beforeSnap.summary,
      when: fmtSnapWhen_(beforeSnap),
      location: beforeSnap.location || '',
      colorId: beforeSnap.colorId || ''
    },
    after: afterSnap ? {
      summary: afterSnap.summary,
      when: fmtSnapWhen_(afterSnap),
      location: afterSnap.location || '',
      colorId: afterSnap.colorId || ''
    } : null,
    diffs: diffs || []
  });
  props.setProperty(LEARNED_CORRECTIONS_KEY, JSON.stringify(list.slice(-MAX_LEARNED_CORRECTIONS)));
}

/** Gemini 시스템 프롬프트에 주입할 운영자 GUI 교정 학습 이력을 만듭니다. */
function buildCorrectionsContext_() {
  const list = loadLearnedCorrections_().slice(-15);
  if (!list.length) return '';
  const lines = list.map(item => {
    const b = item.before || {};
    const bMeta = [b.when, b.location, b.colorId ? 'colorId:' + b.colorId : ''].filter(Boolean).join(', ');
    if (item.kind === '삭제' || !item.after) {
      return `- [${item.at}] 운영자가 봇 등록 일정을 GUI에서 삭제함: "${b.summary}" (${bMeta}) → 유사한 불필요·오등록 일정은 만들지 마세요.`;
    }
    const a = item.after;
    const aMeta = [a.when, a.location, a.colorId ? 'colorId:' + a.colorId : ''].filter(Boolean).join(', ');
    return `- [${item.at}] 봇 등록 "${b.summary}" (${bMeta}) → 운영자 GUI 수정 "${a.summary}" (${aMeta}) [변경: ${(item.diffs || []).join(', ')}]`;
  });
  return [
    '[5. 운영자 GUI 수정에서 학습된 최근 교정 이력]',
    '- 아래는 봇이 이전에 등록한 일정을 운영자가 구글 캘린더 GUI에서 직접 수정·삭제한 기록입니다.',
    '- 같은 과목·유형의 공지가 다시 나오면 운영자가 고친 제목 양식·시간·장소·색상·제외 기준을 우선 반영하세요.',
    lines.join('\n')
  ].join('\n');
}

/** ▶ 학습된 GUI 교정 이력을 로그로 확인합니다. */
function showLearnedCorrections() {
  requireOwner_();
  console.log(buildCorrectionsContext_() || '저장된 GUI 교정 학습 이력이 없습니다.');
}

/** ▶ 학습된 GUI 교정 이력을 초기화합니다. */
function clearLearnedCorrections() {
  requireOwner_();
  PropertiesService.getScriptProperties().deleteProperty(LEARNED_CORRECTIONS_KEY);
  console.log('✅ GUI 교정 학습 이력을 초기화했습니다.');
}

// ───────────────────────────── 마스터 캘린더 자동 준비 ─────────────────────────────

function findExistingMasterCalendar_() {
  let pageToken = null;
  do {
    const res = calApi_('get', '/users/me/calendarList', null, { pageToken: pageToken, maxResults: 250 });
    for (const item of res.items || []) {
      if (item.accessRole === 'owner' && item.summary === MASTER_CALENDAR_SUMMARY) {
        return item.id;
      }
    }
    pageToken = res.nextPageToken;
  } while (pageToken);
  return '';
}

/**
 * 관리자 전용 비공개 마스터 캘린더('GSC (편집용)')가 없으면 자동 생성하고
 * 기존 GSC 공유 캘린더의 일정(반복 규칙 포함)을 1회 복사합니다.
 */
function ensureMasterCalendarReady_(sharedCalId, ownerEmail, report) {
  const props = PropertiesService.getScriptProperties();
  let masterId = props.getProperty('MASTER_CALENDAR_ID') || '';
  if (masterId) return masterId;

  masterId = findExistingMasterCalendar_();
  if (!masterId) {
    const created = calApi_('post', '/calendars', {
      summary: MASTER_CALENDAR_SUMMARY,
      description: '관리자 전용 GSC 마스터 캘린더. 여기서 GUI로 수정·삭제하면 5분 내 공유 GSC 캘린더에 자동 반영되고 AI에 학습됩니다.',
      timeZone: TZ
    });
    masterId = created.id;
  }

  const w = guardWindow_();
  const minT = w.min.getTime();
  const existingMaster = listEvents_(masterId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString() })
    .filter(ev => ev.status !== 'cancelled');

  // 마스터 캘린더가 비어 있을 때만 기존 GSC 공유 캘린더 일정을 초기 복사
  if (!existingMaster.length && sharedCalId) {
    const rawItems = listEvents_(sharedCalId, { singleEvents: false, showDeleted: true });
    const parentMap = {};
    const exceptions = [];

    for (const ev of rawItems) {
      if (ev.recurringEventId) {
        exceptions.push(ev);
        continue;
      }
      if (ev.status === 'cancelled') continue;
      const creator = String((ev.creator && ev.creator.email) || '').toLowerCase();
      if (creator && creator !== ownerEmail) continue;

      const isRecurring = Array.isArray(ev.recurrence) && ev.recurrence.length > 0;
      if (!isRecurring && instant_(ev.end) < minT) continue;

      const body = {
        summary: ev.summary || '',
        description: ev.description || '',
        location: ev.location || '',
        start: ev.start,
        end: ev.end
      };
      if (ev.colorId) body.colorId = ev.colorId;
      if (isRecurring) body.recurrence = ev.recurrence;
      if (ev.extendedProperties && ev.extendedProperties.private) {
        body.extendedProperties = { private: ev.extendedProperties.private };
      }
      if (ev.reminders) body.reminders = ev.reminders;

      try {
        const copied = calApi_('post', `/calendars/${enc_(masterId)}/events`, body);
        if (isRecurring) parentMap[ev.id] = copied.id;
      } catch (e) {
        console.warn(`마스터 초기 복사 생략 (${ev.summary}): ${e.message}`);
      }
    }

    // 반복 일정의 예외(특정 회차 휴강·변경·삭제) 반영
    for (const ex of exceptions) {
      const newParentId = parentMap[ex.recurringEventId];
      if (!newParentId) continue;
      if (ex.originalStartTime && instant_(ex.originalStartTime) < minT) continue;
      const suffix = ex.id.indexOf(ex.recurringEventId + '_') === 0
        ? ex.id.slice(ex.recurringEventId.length)
        : '';
      if (!suffix) continue;
      const targetId = newParentId + suffix;
      const targetPath = `/calendars/${enc_(masterId)}/events/${enc_(targetId)}`;
      try {
        if (ex.status === 'cancelled') {
          calApi_('delete', targetPath, null, null, true);
        } else {
          const patch = restoreBody_(canon_(ex));
          if (ex.extendedProperties && ex.extendedProperties.private) {
            patch.extendedProperties = { private: ex.extendedProperties.private };
          }
          calApi_('patch', targetPath, patch, null, true);
        }
      } catch (e) {
        console.warn(`마스터 예외 회차 복사 생략 (${ex.summary || targetId}): ${e.message}`);
      }
    }
  }

  // 마스터 현재 상태를 초기 스냅샷으로 저장
  const snap = {};
  for (const ev of listEvents_(masterId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString() })) {
    if (ev.status !== 'cancelled') snap[ev.id] = canon_(ev);
  }
  guardState_[1] = { snap: snap, dirty: true };
  guardFlush_();
  props.setProperty('MASTER_CALENDAR_ID', masterId);

  if (report) {
    report.push(`✨ 관리자 전용 마스터 캘린더("${MASTER_CALENDAR_SUMMARY}") 준비 완료 (${Object.keys(snap).length}건 초기 복사). 이제 구글 캘린더에서 기존 "GSC" 체크를 끄고 "${MASTER_CALENDAR_SUMMARY}"에서 GUI로 자유롭게 편집하세요.`);
  }
  return masterId;
}

// ───────────────────────────── 가드 & 미러링 실행 ─────────────────────────────

/**
 * 마스터 캘린더의 운영자 GUI 수정을 감지·학습하고,
 * 마스터 → 공유 캘린더('GSC') 단방향 미러링을 수행합니다.
 */
function runGuard_(ownerEmail) {
  const report = [];
  const budget = { writes: 0 };
  const w = guardWindow_();
  const sharedCalId = getSharedCalendarId_();
  if (!sharedCalId) return report;

  try {
    const masterCalId = ensureMasterCalendarReady_(sharedCalId, ownerEmail, report);
    if (masterCalId && masterCalId !== sharedCalId) {
      detectOwnerGuiEdits_(1, masterCalId, w, report);
      mirrorMasterToShared_(masterCalId, sharedCalId, ownerEmail, w, report, budget);
    }
  } catch (e) {
    console.warn(`마스터·공유 동기화 실패: ${e.message}`);
  }

  guardFlush_();
  if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) {
    report.push(`(공유 캘린더 반영 한도 ${GUARD_MAX_WRITES_PER_RUN}건에 도달해서 나머지는 다음 실행에서 이어서 반영합니다)`);
  }
  return report;
}

/** 슬랙 동기화 직후 공유 캘린더('GSC')에 즉시 반영할 때 호출합니다. */
function mirrorNow_(ownerEmail) {
  const sharedCalId = getSharedCalendarId_();
  const masterCalId = getMasterCalendarId_();
  if (!sharedCalId || !masterCalId || masterCalId === sharedCalId) return [];
  const report = [];
  const budget = { writes: 0 };
  try {
    mirrorMasterToShared_(masterCalId, sharedCalId, ownerEmail, guardWindow_(), report, budget);
  } catch (e) {
    console.warn(`즉시 미러링 실패(다음 5분 실행에서 자동 반영): ${e.message}`);
  }
  return report;
}

/**
 * 마스터 캘린더(관리자 전용)의 변경을 감지해 스냅샷을 최신화합니다(절대 되돌리지 않음).
 * 봇이 만든 일정이 GUI에서 수정·삭제된 경우 교정 학습 메모리에 자동 기록합니다.
 */
function detectOwnerGuiEdits_(grade, masterCalId, w, report) {
  const snap = guardLoad_(grade);
  const st = guardState_[grade];
  const items = listEvents_(masterCalId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString() });
  const live = {};

  for (const ev of items) {
    if (ev.status === 'cancelled') continue;
    live[ev.id] = ev;
    if (!snap[ev.id]) {
      snap[ev.id] = canon_(ev);
      st.dirty = true;
    }
  }

  const minT = w.min.getTime();
  const maxT = w.max.getTime();
  for (const id of Object.keys(snap)) {
    const s = snap[id];
    if (instant_(s.end) < minT) {
      delete snap[id];
      st.dirty = true;
      continue;
    }
    if (instant_(s.start) > maxT) continue;

    const ev = live[id];
    if (ev) {
      const diffs = diffFields_(s, ev);
      if (diffs.length) {
        const learned = hasBotSourceExt_(s.ext);
        if (learned) recordCorrection_('수정', s, ev, diffs);
        snap[id] = canon_(ev);
        st.dirty = true;
        report.push(`✏️ GUI 수정 반영${learned ? ' + AI 학습' : ''} (${diffs.join(', ')}): ${ev.summary}`);
      }
      continue;
    }

    // 마스터에서 삭제됨 → 운영자 의도로 확정
    const learned = hasBotSourceExt_(s.ext);
    if (learned) recordCorrection_('삭제', s, null, ['deleted']);
    delete snap[id];
    st.dirty = true;
    report.push(`🗑️ GUI 삭제 반영${learned ? ' + AI 학습' : ''}: ${s.summary}`);
  }
}

/**
 * 마스터 캘린더 → 공유 캘린더('GSC') 단방향 미러링.
 * - 지인이 공유 캘린더에 추가한 일정은 삭제
 * - 기존 공유 캘린더 일정은 시그니처 매칭으로 mirrorOf만 패치해 무중단 연결
 * - 마스터와 다른 내용은 마스터 기준으로 덮어쓰기(운영자 수정 배포 & 지인 실수 복구)
 */
function mirrorMasterToShared_(masterCalId, sharedCalId, ownerEmail, w, report, budget) {
  const evPath = id => `/calendars/${enc_(sharedCalId)}/events/${enc_(id)}`;
  const masterItems = listEvents_(masterCalId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString() })
    .filter(ev => ev.status !== 'cancelled');
  const sharedItems = listEvents_(sharedCalId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString(), showDeleted: true });

  const masterById = {};
  for (const ev of masterItems) masterById[ev.id] = ev;

  const sharedByMaster = {};   // masterId -> active sharedEv
  const cancelledByMaster = {}; // masterId -> cancelled sharedEv
  const unlinkedShared = [];   // mirrorOf 없는 기존 관리자 공유 이벤트
  const dupToDelete = [];

  for (const ev of sharedItems) {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    if (ev.status === 'cancelled') {
      if (priv.mirrorOf && !cancelledByMaster[priv.mirrorOf]) cancelledByMaster[priv.mirrorOf] = ev;
      continue;
    }
    const creator = String((ev.creator && ev.creator.email) || '').toLowerCase();
    if (creator && creator !== ownerEmail) {
      if (budget.writes < GUARD_MAX_WRITES_PER_RUN) {
        calApi_('delete', evPath(ev.id), null, null, true);
        budget.writes++;
        report.push(`GSC | 다른 사람이 추가한 일정 삭제: ${ev.summary || '(제목 없음)'} (${creator})`);
      }
      continue;
    }
    if (priv.mirrorOf) {
      if (masterById[priv.mirrorOf] && !sharedByMaster[priv.mirrorOf]) {
        sharedByMaster[priv.mirrorOf] = ev;
      } else {
        dupToDelete.push(ev);
      }
    } else {
      unlinkedShared.push(ev);
    }
  }

  // 초기 전환 직후 기존 공유 일정(mirrorOf 없음)을 시그니처로 마스터와 무중단 매칭
  const unlinkedMastersBySig = {};
  for (const m of masterItems) {
    if (sharedByMaster[m.id]) continue;
    const sig = eventSig_(m);
    if (!unlinkedMastersBySig[sig]) unlinkedMastersBySig[sig] = [];
    unlinkedMastersBySig[sig].push(m);
  }

  const orphanShared = [];
  for (const sEv of unlinkedShared) {
    const sig = eventSig_(sEv);
    const bucket = unlinkedMastersBySig[sig];
    if (bucket && bucket.length) {
      const mEv = bucket.shift();
      sharedByMaster[mEv.id] = sEv;
      if (budget.writes < GUARD_MAX_WRITES_PER_RUN) {
        const priv = Object.assign({}, (sEv.extendedProperties && sEv.extendedProperties.private) || {}, { mirrorOf: mEv.id });
        calApi_('patch', evPath(sEv.id), { extendedProperties: { private: priv } });
        budget.writes++;
      }
    } else {
      orphanShared.push(sEv);
    }
  }

  // 1) 마스터에 있는 일정 → 공유에 생성 또는 수정 동기화
  for (const mEv of masterItems) {
    if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) break;
    const sEv = sharedByMaster[mEv.id];
    if (sEv) {
      const diffs = diffFields_(canon_(mEv), sEv);
      if (diffs.length) {
        const priv = (sEv.extendedProperties && sEv.extendedProperties.private) || {};
        calApi_('patch', evPath(sEv.id), mirrorPatchBody_(mEv, priv));
        budget.writes++;
        report.push(`GSC | 공유 캘린더 동기화 (${diffs.join(', ')}): ${mEv.summary}`);
      }
      continue;
    }

    const cancelled = cancelledByMaster[mEv.id];
    let synced = null;
    if (cancelled) {
      const priv = (cancelled.extendedProperties && cancelled.extendedProperties.private) || {};
      synced = calApi_('patch', evPath(cancelled.id), Object.assign(mirrorPatchBody_(mEv, priv), { status: 'confirmed' }), null, true);
    }
    if (!synced) {
      calApi_('post', `/calendars/${enc_(sharedCalId)}/events`, mirrorInsertBody_(mEv));
    }
    budget.writes++;
    report.push(`GSC | 공유 캘린더 반영(추가/복구): ${mEv.summary}`);
  }

  // 2) 마스터에서 삭제되었거나 중복된 공유 일정 정리
  for (const extra of dupToDelete.concat(orphanShared)) {
    if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) break;
    calApi_('delete', evPath(extra.id), null, null, true);
    budget.writes++;
    report.push(`GSC | 공유 캘린더 삭제 반영: ${extra.summary || '(제목 없음)'}`);
  }
}

/**
 * [관리자용] 마스터 스냅샷을 현재 상태로 즉시 동기화하고 공유 캘린더에 바로 미러링합니다.
 * (이제 GUI 수정은 자동 반영되므로 평소에는 실행할 필요가 없습니다.)
 */
function acceptCalendarChanges() {
  requireOwner_();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ownerEmail = Session.getEffectiveUser().getEmail().toLowerCase();
    const report = runGuard_(ownerEmail);
    console.log(report.length ? report.join('\n') : '✅ 변경 사항 없음 (마스터·공유 일치)');
  } finally {
    lock.releaseLock();
  }
}
