# GSC 캘린더 봇 인수인계 & 운영 가이드 (최신화: 2026-12-08)

이 저장소는 영진전문대학교 글로벌시스템융합과(GSC) 슬랙 공지 및 관리자 나와의 채팅 지시를 5분마다 읽어
**`GSC` 공유 구글 캘린더**와 **관리자 개인 기본 캘린더(`primary`)**에 자동 반영하는 24시간 클라우드 미니 에이전트(Google Apps Script)입니다.

> **자동 배포**: `main` 브랜치에 `.js` / `.html` / `appsscript.json` 변경이 푸시되면
> GitHub Actions([deploy.yml](.github/workflows/deploy.yml))가 전역 문법 검사 후 자동으로 `clasp push --force`를 실행합니다.
> (피클 앱, 다른 노트북, Antigravity Remote Agent 어디서 커밋해도 Apps Script에 자동 반영됩니다.)

## 1. 핵심 구성

| 항목 | 값 |
|---|---|
| 실행 | Apps Script 시간 트리거 `pollSlack`(1분마다 슬랙 폴링) + `runGuardTrigger`(5분마다 GUI 학습·미러링) |
| 구독 웹앱 | `3_WebApp.js` + `Index.html` (단일 `GSC` 캘린더 구독, `INVITE_CODE` 선택) |
| LLM | Gemini 5단 폴백 체인 (`gemini-3.6-flash` → `3.5-flash-lite` → `3.8-flash` → `2.5-flash` → `2.5-flash-lite`) |
| 공유 캘린더 (`GSC`) | `242f38cd3bdd94195bf3f9b67572fe96bfe3c64e4d7527288200d5331117b2d7@group.calendar.google.com` (구독자 배포용 · `writer` 색상 유지 · 마스터에서 단방향 미러링) |
| 마스터 캘린더 (`GSC (편집용)`) | 비공개 관리자 전용 (`MASTER_CALENDAR_ID` 자동 생성 · GUI 자유 수정/삭제 + 봇 작업 공간) |
| 개인 캘린더 | `primary` (청소 당번·개인 일정 전용, 공유 캘린더에 타인 실명 절대 금지) |
| 슬랙 공지 채널 | `C0B068U7C7P` (#26학번-1학년-공지사항), `C0A4YETPNDP` (#공지사항) |
| 관리자 나와의 채팅 | `D0AJ30YMW1L` (`@` 접두어 없이 자연어 지시·카톡 공지 복붙 가능, 봇 발송 메시지 이중 차단) |
| 관리자 식별 | `최강호`, `2623123` (Script Properties `OWNER_NAME`, `OWNER_STUDENT_ID`로 확장 가능) |

## 2. 파일 구조

- `1_Config.js`: 설정·상수·캘린더 ID·Gemini 폴백 체인·채널 목록(`D0AJ30YMW1L` 자동 포함)
- `2_Api.js`: Google Calendar REST / Slack Web API / Gemini API(429·503 자동 폴백, Thinking 파트 안전 파싱)
- `3_WebApp.js`, `Index.html`: `GSC` 구독 웹앱 (쓰기 권한 부여 + `7_Guard.js` 보호)
- `4_SlackPoller.js`: 5분 폴링, 락, 채널별 오류 격리, 재시도 큐, `BOT_SENT_TS` 자기루프 방지, 공지 채널 '일정 없음' 가시화
- `5_EventSync.js`: 24시간 미니 에이전트 핵심 — 실제 `GSC` 캘린더 스냅샷(-7일~+45일) 주입, 이미지·PDF(8MB) 분석, 교시→시각 계산, `CREATE_OR_UPDATE`/`CANCEL_CLASS`/`MOVE`/`DELETE`/`CANCEL_RANGE`(관리자 DM 전용), 청소 개인 분리
- `6_Migration.js`: v1→v2 이관 스크립트
- `7_Guard.js`: 관리자 전용 마스터(`GSC (편집용)`) → 공유(`GSC`) 단방향 미러링, 지인 실수 자동 복구, 운영자 GUI 수정 감지 및 AI 교정 학습(`LEARNED_CORRECTIONS`)
- `8_Reprocess.js`: `NEEDS_REVIEW` 자동 재처리, 1회성 점검/정리 훅

## 3. 보안 및 설계 불변 원칙

1. **시크릿 금지**: `SLACK_TOKEN`, `GEMINI_API_KEY`, `.clasprc.json` 등은 절대 코드나 Git에 커밋하지 않습니다 (Apps Script Properties 및 GitHub Secrets에만 보관).
2. **개인정보 차단**: 청소 당번 등 개인 명단 공지는 절대 `GSC` 공유 캘린더에 올리지 않고, 관리자 본인 해당분만 `primary`로 등록합니다.
3. **파괴적 작업 제한**: `CANCEL_RANGE`(기간 정규수업 일괄 제거)는 일반 공지 채널에서는 코드 단에서 차단하며, 관리자 나와의 채팅 직접 지시로만 최대 14일 범위 내에서 허용합니다.
4. **OAuth 스코프 유지**: `appsscript.json`에 미승인 스코프(예: `script.send_mail`)를 추가하면 웹 편집기 수동 재승인 전까지 5분 트리거 전체가 멈추므로 주의합니다.

## 4. 남은 선택 개선 사항

- **Slack DM 알림 복구**: Slack 앱 설정 → `chat:write` 권한 추가 후 Reinstall → 새 토큰을 Apps Script `SLACK_TOKEN`에 교체.
- **1분 트리거 + 가드 10분 분리**: 실시간성을 1분 이내로 줄이고 싶을 때 적용.
- **장기 발전(v3)**: Apps Script 의존성을 벗어나 Cloudflare Workers 또는 Python 통합 에이전트로 확장 가능.
