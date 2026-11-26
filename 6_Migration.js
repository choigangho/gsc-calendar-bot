/**
 * [모듈 6] 6_Migration.gs
 * v1 → v2 전환용. 편집기에서 setupConfig() 다음에 한 번 실행하세요. 여러 번 실행해도 안전합니다.
 *  1) v1 방탄 가드 스냅샷(GUARD_G*) Property 삭제 (v2 가드는 GUARD2_* 사용)
 *  2) v1 트리거(checkSlackAnnouncements) 삭제, v2 트리거(pollSlack) 등록
 *
 * 권한(writer/reader)은 건드리지 않습니다. 등록된 사람 권한 정리는 syncAccessRoles()로 하세요.
 */
function migrateFromV1() {
  requireOwner_();

  const props = PropertiesService.getScriptProperties();
  const guardKeys = props.getKeys().filter(k => /^GUARD_G\d/.test(k));
  guardKeys.forEach(k => props.deleteProperty(k));

  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === 'checkSlackAnnouncements') ScriptApp.deleteTrigger(t);
  }
  ensureTrigger_();

  console.log(`✅ 전환 완료: v1 가드 스냅샷 키 ${guardKeys.length}개 삭제, 트리거 교체`);
}
