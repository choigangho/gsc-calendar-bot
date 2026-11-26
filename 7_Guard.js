/**
 * [모듈 7] 7_Guard.gs
 * 쓰기 권한을 받은 사람이 실수로 바꾼 일정을 되돌리는 가드 (v1 방탄 가드 개선판)
 *  - 관리자 외 사람이 만든 일정 → 삭제
 *  - 관리자 일정이 수정·삭제됨 → 스냅샷 기준으로 복구
 *  - 스냅샷은 gzip 압축 후 Script Properties에 나눠 저장하고, 지난 일정은 자동으로 정리
 *  - 관리자가 캘린더에서 직접 고치거나 지운 건 acceptCalendarChanges()를 실행해야 확정됨
 *
 * v1과 다른 점: 페이지네이션, 지난 일정 정리(무한 복구 없음), 압축 저장(용량 문제 없음),
 *              한 번 실행에 복구 횟수 제한, 슬랙 동기화가 바꾼 일정은 스냅샷에 바로 반영
 */

const GUARD_PAST_DAYS = 1;
const GUARD_FUTURE_DAYS = 120;
const GUARD_CHUNK = 8000;
const GUARD_MAX_WRITES_PER_RUN = 60;

const guardState_ = {}; // grade -> { snap, dirty }

function guardWindow_() {
  const now = Date.now();
  return {
    min: new Date(now - GUARD_PAST_DAYS * 86400 * 1000),
    max: new Date(now + GUARD_FUTURE_DAYS * 86400 * 1000)
  };
}

/** 스냅샷에 저장할 일정 상태. ext/reminders는 비교하지 않고 새로 만들 때만 씁니다. */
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

function insertBody_(s) {
  const body = {
    summary: s.summary,
    description: s.description,
    location: s.location,
    start: s.start,
    end: s.end
  };
  if (s.colorId) body.colorId = s.colorId;
  if (s.ext) body.extendedProperties = { private: s.ext };
  if (s.reminders) body.reminders = s.reminders;
  return body;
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
      console.warn(`${grade}학년 가드 스냅샷을 읽지 못해 새로 만듭니다: ${e.message}`);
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

/** 메모리에 있는 스냅샷 변경분을 저장합니다. pollSlack 끝에서 항상 호출됩니다. */
function guardFlush_() {
  for (const g of Object.keys(guardState_)) guardSave_(g);
}

/** 슬랙 동기화가 만든/바꾼 일정을 '정상 상태'로 기록합니다. */
function guardRemember_(grade, ev) {
  if (!ev || !ev.id) return;
  const snap = guardLoad_(grade);
  snap[ev.id] = canon_(ev);
  guardState_[grade].dirty = true;
}

/** 슬랙 동기화가 일부러 지운 일정을 스냅샷에서 뺍니다(복구 대상 아님). */
function guardForget_(grade, eventId) {
  const snap = guardLoad_(grade);
  if (snap[eventId]) {
    delete snap[eventId];
    guardState_[grade].dirty = true;
  }
}

// ───────────────────────────── 가드 실행 ─────────────────────────────

/** 3개 학년 캘린더를 점검하고, 한 일을 사람이 읽을 수 있는 문장 목록으로 반환합니다. */
function runGuard_(ownerEmail) {
  const report = [];
  const budget = { writes: 0 };
  const w = guardWindow_();
  for (const g of [1, 2, 3]) {
    const calId = getCalendarIdByGrade_(g);
    if (!calId) continue;
    try {
      guardCalendar_(g, calId, ownerEmail, w, report, budget);
    } catch (e) {
      console.warn(`${g}학년 가드 점검 실패: ${e.message}`);
    }
  }
  guardFlush_();
  if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) {
    report.push(`(한 번에 고칠 수 있는 한도 ${GUARD_MAX_WRITES_PER_RUN}건에 도달해서 나머지는 다음 실행에서 계속합니다)`);
  }
  return report;
}

function guardCalendar_(grade, calId, ownerEmail, w, report, budget) {
  const snap = guardLoad_(grade);
  const st = guardState_[grade];
  const evPath = id => `/calendars/${enc_(calId)}/events/${enc_(id)}`;
  const items = listEvents_(calId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString(), showDeleted: true });

  // 1) 지금 캘린더 상태 훑기: 다른 사람이 만든 일정은 삭제, 관리자 새 일정은 스냅샷에 추가
  const live = {};
  for (const ev of items) {
    live[ev.id] = ev;
    if (ev.status === 'cancelled') continue;
    const creator = String((ev.creator && ev.creator.email) || '').toLowerCase();
    if (creator && creator !== ownerEmail) {
      if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) continue;
      calApi_('delete', evPath(ev.id), null, null, true);
      budget.writes++;
      report.push(`${grade}학년 | 다른 사람이 추가한 일정 삭제: ${ev.summary || '(제목 없음)'} (${creator})`);
      continue;
    }
    if (!snap[ev.id]) {
      snap[ev.id] = canon_(ev);
      st.dirty = true;
    }
  }

  // 2) 스냅샷과 비교해서 수정·삭제된 관리자 일정 복구
  const minT = w.min.getTime();
  const maxT = w.max.getTime();
  for (const id of Object.keys(snap)) {
    const s = snap[id];
    if (instant_(s.end) < minT) { // 지난 일정은 더 지키지 않음
      delete snap[id];
      st.dirty = true;
      continue;
    }
    if (instant_(s.start) > maxT) continue; // 점검 범위 밖
    if (budget.writes >= GUARD_MAX_WRITES_PER_RUN) break;

    const ev = live[id];
    if (ev && ev.status !== 'cancelled') {
      const diffs = diffFields_(s, ev);
      if (diffs.length) {
        calApi_('patch', evPath(id), restoreBody_(s));
        budget.writes++;
        report.push(`${grade}학년 | 수정된 일정 복구 (${diffs.join(', ')}): ${s.summary}`);
      }
      continue;
    }

    // 삭제됨: 같은 ID로 되살리고, 안 되면 새로 만든다
    let restored = calApi_('patch', evPath(id), Object.assign(restoreBody_(s), { status: 'confirmed' }), null, true);
    if (!restored) {
      restored = calApi_('post', `/calendars/${enc_(calId)}/events`, insertBody_(s));
      delete snap[id];
      snap[restored.id] = canon_(restored);
      st.dirty = true;
    }
    budget.writes++;
    report.push(`${grade}학년 | 삭제된 일정 복구: ${s.summary}`);
  }
}

/**
 * [관리자용] 캘린더에서 직접 고치거나 지운 내용을 '정상 상태'로 확정합니다.
 * 편집기에서 실행하세요. 실행하지 않으면 가드가 다음 실행 때 원래대로 되돌립니다.
 */
function acceptCalendarChanges() {
  requireOwner_();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ownerEmail = Session.getEffectiveUser().getEmail().toLowerCase();
    const w = guardWindow_();
    for (const g of [1, 2, 3]) {
      const calId = getCalendarIdByGrade_(g);
      if (!calId) continue;
      const snap = {};
      for (const ev of listEvents_(calId, { timeMin: w.min.toISOString(), timeMax: w.max.toISOString() })) {
        const creator = String((ev.creator && ev.creator.email) || '').toLowerCase();
        if (!creator || creator === ownerEmail) snap[ev.id] = canon_(ev);
      }
      guardState_[g] = { snap: snap, dirty: true };
      console.log(`${g}학년: 일정 ${Object.keys(snap).length}개를 현재 상태로 확정`);
    }
    guardFlush_();
  } finally {
    lock.releaseLock();
  }
}
