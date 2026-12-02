# 무중단 배포 brief (ocr2 운영) — v5 (구현 기준)

작성 2026-12-02. v1~v4 는 codex 적대 검토 4라운드에서 NO-GO 였다(라운드마다 더 깊은 경합 지적). 2026-12-02 사용자가 수준을 **"실용 무중단"** 으로 정했다. v5 는 그 수준의 구현 기준이며, 아래 §0 의 **허용 잔여 위험**은 구현 리뷰에서 다시 결함으로 올리지 않는다.

## 0. 목표·수락 기준·허용 잔여 위험

**운영 프로필(정기 배포 허용 조건)** — 앱이 실제로 기동한 서비스로 판정(설정값이 아니라 `control status` 의 `services`):
- 켜져 있어도 되는 것: 세션 비서(C1), 매니저 위임(Claude via SH1·Codex), SH1 관리형 세션, 스냅샷 수집, 지시별 답변 조회, 읽기 화면.
- 꺼져 있어야 하는 것: Agent API(매니저·워커), Operator scheduler, 메모리 정제 scheduler. 하나라도 기동돼 있으면 정기 배포 거부(`profile_unsupported`).

**정기 배포**(미적용 migration 0 + SH1 프로토콜 세대 동일)의 수락 기준:
1. **연결 거부 0**: 고정 `.socket` 이 리스너를 소유. 교체 공백 목표 ≤ 15s(측정·기록, 초과는 경고).
2. **정상 배포가 작업을 죽이지 않는다**: 진행 중인 C1 턴·Codex 턴·위임 제출·SH1 제출·스냅샷 수집·답변 조회는 끝날 때까지 기다린 뒤 교체한다. 기한을 넘기면 **배포를 취소**한다. 정상 배포가 새로 만드는 `uncertain` 0.
3. **SH1 관리형 Claude 세션은 정기 배포와 무관**(별도 상시 user service).
4. **새 버전이 작업을 받기 전(held)에만 자동 롤백.** 작업을 받기 시작한(accepting) 새 버전은 절대 자동 롤백하지 않는다.
5. 운영 DB 를 쓰는 프로세스는 하나(잠금).

**허용 잔여 위험(사용자 수용)**:
- drain 시작 이후 들어온 새 작업 제출·오래 걸리는 조회는 503 `restarting` 을 받고, 화면이 같은 요청 키로 재시도한다(최대 수십 초 지연).
- commit 시점에 남은 짧은 HTTP 응답은 최대 5s 기다리고, 그래도 남으면 끊길 수 있다(기록만). 클라이언트는 재시도한다.
- 배포 도구 자체 장애 시 일부 복구는 사람이 한다(§3.4 의 자동 분기 밖).
- 배포 도구가 새 앱을 held 상태로 남기고 중단되면 작업 요청은 계속 503 `restarting` 을 받는다. `deploy.mjs recover` 가 복구 가능한 분기를 완료하거나, 운영자가 기존 intent의 처리를 마친 뒤 held 앱에 `deploy.mjs admit` 을 실행해야 작업을 다시 받는다.
- 교체 공백이 15s 를 넘을 수 있다(기록·경고).

**유지보수 배포**(migration, SH1 갱신, 첫 전환, 프로필 밖): 짧은 중단 허용(§4).

## 1. 현재 상태 (실측, 2026-12-01)
- unit `Type=simple`, `KillMode=mixed`, `TimeoutStopSec=30`, `WorkingDirectory=~/palantir-console`(git checkout), 직접 `listen`. 정지 시 같은 cgroup 의 SH1·Codex 자식까지 SIGKILL.
- SH1 runtime = `cwd/runtime/session-host`, idle 60s 자체 종료. 운영 위임 프로젝트 0개, SH1 미기동, systemd 255, Node v22.23.4.

## 2. 앱 변경

### 2.1 socket activation (`server/index.js` 맨 앞, 다른 require 전)
- `PALANTIR_LISTEN_MODE=socket`: `LISTEN_PID === String(process.pid)`, `LISTEN_FDS === '1'`, `LISTEN_FDNAMES === 'palantir-http'` 아니면 exit 1(직접 bind fallback 금지). `LISTEN_*` 삭제. `PALANTIR_EXPECT_LISTEN=<host>:<port>` 필수, `listen({ fd: 3, backlog: 128 })` 후 `'listening'` 에서 `server.address()` 불일치면 exit 1.
- fd 3 이 자식에게 상속되지 않음(CLOEXEC)을 고정 Node 테스트로 확인. 상속되면 기동 거부.
- 기본 `direct` = 현행.

### 2.2 단일 writer 잠금
- `openOwnedDatabase(inputPath)`: `lstat` 으로 symlink 거부 → `realpath` → `nlink>1` 거부 → `<real>.owner`(SQLite `locking_mode=EXCLUSIVE`, `journal_mode=DELETE`, 쓰기 1회, 종료까지 보유) → `createDatabase(real)`. 실패 `db_owner_locked` exit.
- `index.js` 사용. `scripts/fleet-spike.mjs`·`scripts/diagnose-mcp-conflicts.mjs` 는 `readonly:true` open 으로.

### 2.3 migration plan (읽기 전용)
- `database.js` 에 순수 `planMigrations(db, files)` 추가: 적용 기록 ↔ 후보 파일 **양방향** 비교 → `{pending:[], missing:[], checksumMismatch:[], checksumNull:[]}`. 운영 DB 를 `readonly:true, fileMustExist:true` 로 열어 사용. 하나라도 비어 있지 않으면 정기 배포 불가.
- 기존 `migrate()` 동작은 불변.

### 2.4 작업 추적
`server/services/inflight.js`: `track(kind)` → release. 등록은 서비스 진입점의 **첫 await 전**, 해제는 결과 저장 후. 기존 작업 객체를 그대로 연결한다:
- `c1`: `sessionHubService.message()`/`start()`/`stop` 진입~최종 저장.
- `work`: `managerWork` 의 propose/execute/answer/followup/directFollowup/resolve(진입 첫 줄부터)·`inspect`(원격 조회+DB 갱신)~완료.
- `codex_turn`: reservation INSERT ~ 터미널 상태 저장.
- `owned`: `/api/owned-sessions` 의 start/submit/abandon/interrupt 등 SH1 변경 명령 ~ 호스트 영수증 수신.
- `snapshot`: 수동·자동 공통 `start()` 의 `entry.task`.
- `answer`: `answerQueryService.query()` 실행~종료(클라이언트 연결이 끊겨도).
- `http`: 최초 미들웨어(SSE 제외)에서 `finish`/`close` 까지. `close` 가 먼저면 `aborted++`.

### 2.5 배포 제어 상태기계 + Unix 관리 소켓
- `PALANTIR_CONTROL_SOCKET` 설정 시만 연다(부모 디렉터리 0700, 소켓 0600). 줄 단위 JSON.
- 상태: `held → accepting → draining → committed`, `draining → accepting`(cancel 또는 drain 기한 자동 만료).
- 명령: `status` → `{state, bootId, gitShaFull, deployId, inflight, aborted, ready, services, dbPath}` / `admit {deployId, bootId?}` / `drain {deployId, deadlineMs}` / `cancel {deployId}` / `commit {deployId}`. 도구는 확인한 boot ID를 `admit` 에 포함하며 앱은 이 값이 현재 boot와 다르면 거절한다.
- **held**: 기동 직후. health·정적 파일·부작용 없는 읽기만 응답하며, 그 외 작업 진입점(§2.4 의 kind 전부)은 503 `restarting`. 관리 소켓을 연 앱은 명시적인 `admit` 을 받을 때까지 held 상태를 유지한다. 관리 소켓 미설정(개발·테스트) 은 boot 유지보수 후 즉시 accepting.
- **draining**: §2.4 kind 의 **새** 진입은 503 `restarting`. 예외: 이미 접수된 C1 턴의 handle(token·generation·turn_id)로 들어오는 MCP 호출과 그 턴의 위임 실행. 짧은 읽기는 계속 응답.
- **commit**: `c1, work, codex_turn, owned, snapshot, answer` 가 모두 0 이 아니면 `not_idle` 로 거절(상태 유지). 0 이면: `server.close()` → SSE 3종(`/api/events`, C1 stream, owned-session stream)에 `restarting` 이벤트 후 `res.end()` → 남은 `http` 를 최대 5s 기다림 → `{committed, aborted, closedAt}` 응답. 이후 SIGTERM 은 대기 없이 종료(종료 watchdog 포함 전체 ≤ 3s 목표).
- `/api/health` 추가 필드: `gitShaFull`, `bootId`, `listenMode`, `control`(state), `ready`. 필수 초기화 실패(설정 파싱 오류·orphan 복구 오류)는 `ready=false`, admit 거절.

### 2.6 화면
- 공용: 503 `restarting` → "배포 중입니다. 잠시 뒤 같은 요청으로 다시 시도합니다" + 같은 요청 키로 백오프 재시도(1→2→4→8s, 최대 60s). 대상: C1 메시지, 위임 제출·follow-up, SH1 제출(기존 request_key 계약 재사용). 키 계약이 없는 경로는 재시도하지 않고 안내만.
- `/api/events` bootId 변경 reload 는 미확정 제출이 남아 있으면 확정될 때까지 미룬다(공용 pending 레지스트리). C1 epoch 재동기화도 같은 레지스트리를 보고 대기 중 메시지를 버리지 않는다(초안·키 유지, 새 C1 이 running 이 되면 같은 키로 재전송).
- SSE `restarting` → 재접속 후 스냅샷 재조회.

### 2.7 SH1 상시 서비스
- `PALANTIR_SESSION_HOST_RUNTIME_DIR`(기본 현행) — 앱·`manager-peer.cjs` 공통.
- `PALANTIR_SESSION_HOST_UNIT` 설정 시 launcher 는 spawn 대신 `systemctl --user start <unit>` + handshake 대기(재시도).
- 호스트 `--no-idle-exit`(유휴 종료 분기만 끄고 tick 유지).
- unit `ExecStart=/usr/bin/env -i HOME=… PATH=… LANG=… USER=… TMPDIR=… <node> <SH1 고정 설치>/server/sessionHost/main.js --runtime-dir <고정> --no-idle-exit`, `KillMode=mixed`, `TimeoutStopSec=60`. 정기 배포는 이 unit 을 stop/restart 하지 않는다.
- hello 에 `protocol_generation`(정수). 정기 배포 사전 검사 = 실행 중 호스트의 실제 handshake 값 == 후보 기대값.
- 원격 peer 의 새 op 미지원(`invalid_operation`)은 기능 비활성화로 안내(작업 실패 아님).

## 3. 배포 도구 `scripts/deploy/deploy.mjs`

### 3.1 실행
- 기본은 스스로를 `systemd-run --user --unit=palantir-deploy-<deployId> --collect --property=Type=exec` 로 재실행(SSH 끊김과 무관), 로그는 journal + `deploy/history.jsonl`. `--foreground` 는 테스트·디버그용.
- 레이아웃: `~/palantir-console`(fetch 전용 저장소), `~/.local/share/palantir/releases/<fullsha>/`(불변) + `current` symlink, `run/control.sock`, `deploy/lock.sqlite`(EXCLUSIVE), `deploy/intent.json`(drain 전 기록, 파일+디렉터리 fsync), `deploy/history.jsonl`.
- 운영자의 `deploy.mjs admit` 은 활성 intent가 없는 경우 배포 잠금 아래 `current` 와 동일한 SHA를 실행하는 held·ready 앱의 boot를 확인한 뒤 접수를 연다. 활성 intent가 있으면 phase와 수동 복구 절차를 출력하고 중단한다. 후보나 이전 릴리스에 `admit` 을 보내기 전에 항상 intent에 `admitSentFor: {sha, bootId}` 를 기록하고 이전 시도도 보존한다.

### 3.2 unit 템플릿 `deploy/systemd/`
- socket: `ListenStream=<HOST>:<PORT>`, `Accept=no`, `FileDescriptorName=palantir-http`, `FreeBind=yes`, `Backlog=128`, `FlushPending=no`, `TriggerLimitIntervalSec=0`.
- service: `[Unit] Requires=/After=palantir-console.socket`, `StartLimitIntervalSec=0`; `[Service] WorkingDirectory=%h/.local/share/palantir/current`, `ExecStart=<node> server/index.js`, `Environment=PALANTIR_LISTEN_MODE=socket PALANTIR_EXPECT_LISTEN=… PALANTIR_CONTROL_SOCKET=… PALANTIR_SESSION_HOST_UNIT=… PALANTIR_SESSION_HOST_RUNTIME_DIR=…`, 기존 `EnvironmentFile`·`UMask=0077`, `KillMode=mixed`, `TimeoutStopSec=60`, `Restart=on-failure`, `RestartSec=3`.
- SH1 unit(§2.7). 설치 스크립트 `scripts/deploy/install-units.mjs` 가 env 파일 값으로 템플릿을 채우고 `daemon-reload`.

### 3.3 정기 배포
1. 잠금. 남은 intent 있으면 §3.4.
2. 사전 검사(운영 무영향): `<sha>` ⊂ `origin/main`; socket 모드; `control status` = accepting·ready·`gitShaFull == readlink(current)`; 프로필(`services`); `planMigrations` 비어 있음; SH1 세대 일치.
3. 설치: `git worktree add --detach releases/<sha>` → 같은 Node 로 `npm ci --omit=dev`(CA env 는 이 명령에만) → 임시 fixture 기동 스모크(HOME·TMPDIR·DB·snapshots·C1·SH1 runtime 전부 임시, loopback 임의 포트, direct 모드, 외부 실행 off) + 운영 설정 값을 공유 파서로 검증(실행 없음). 이미 설치됐으면 재사용.
4. intent(phase=`draining`, deployId, from, to, oldBootId) 기록.
5. `drain {deadlineMs}`(기본 210s, `--codex-wait` 로 Codex 대기 연장 기본 600s). `status` 폴링으로 6종 0 대기. 기한 초과 → `cancel` → intent 삭제 → 취소 종료(운영 무변화).
6. phase=`switching` → `current` 원자 교체(tmp symlink + rename + dir fsync) → phase=`committing` → `commit`. 실패(`not_idle` 등)면 symlink 원복 + `cancel` → 취소 종료.
7. phase=`restarting` → `systemctl --user restart palantir-console.service`.
8. 새 앱 확인(상한 60s): `status` = held·ready·`bootId≠old`·`gitShaFull==to` + 공개 주소 TCP 로 `/api/health`. 통과 → `admit` → phase=`admitted`.
9. 8 실패이고 **새 앱이 held(또는 미기동·failed)** 일 때만: phase=`rolling_back` → current 를 from 으로 → `reset-failed` → restart → from 이 held·ready → `admit`. 새 앱이 이미 accepting 이면 롤백하지 않고 경고로 종료.
10. intent 삭제, history 기록(교체 공백, aborted, ListenOverflows 증감).
- `--dry-run` = 1~3(설치 생략 가능 `--no-install`)과 복구 필요 여부 보고만.

### 3.4 중단 복구(재실행 시)
intent·`readlink(current)`·unit 상태·`control status` 대조:
- 정기 배포에서 `draining`·`switching`·`committing` 이고 기존 boot가 commit 전이면 symlink 원복 + `cancel`.
- 후보 SHA의 앱이 accepting이면 현재 릴리스를 유지하고 `accepting_unverified` 로 정리한다.
- 정기 배포에서 후보 unit이 실패·미기동·재시작 대기 상태이고 intent에 어떤 boot에도 admit을 보낸 기록이 없으며 후보 접수가 관측되지 않았으면 이전 코드로 돌아간다. 이전 boot가 held·ready인 것을 확인하고 admit한다.
- 그 외 조합은 상태를 출력하고 운영자가 판단한다. 수동으로 intent 처리를 마친 뒤 정상적인 held 앱의 작업 접수는 `deploy.mjs admit` 으로 연다.

## 4. 유지보수 배포 `deploy.mjs maintenance <sha>` + runbook
설치·스모크 → drain(기한 내 idle 아니면 중단 여부를 운영자가 결정) → `systemctl --user stop palantir-console.socket palantir-console.service` 후 둘 다 inactive 확인 → 도구가 §2.2 잠금 획득 → SQLite 온라인 백업 → `integrity_check` → 후보 migration → 잠금 해제 → current 교체 → socket·service start → held·ready → admit.
- 복원은 두 unit이 정지되어 inactive이고 백업 이후 기동한 후보 또는 이전 boot에 `admit` 을 보낸 기록이 없을 때만 한다. 잠금 아래 현 DB 와 `-wal`/`-shm` 을 옆으로 보존 → 백업을 같은 파일시스템 임시 파일로 복사·검증·fsync → rename → dir fsync. 백업 이후 받은 작업은 복원하면 유실된다.
- 이전 릴리스는 DB 복원 완료 또는 후보 migration 미시작을 intent에 기록한 뒤에만 admit한다. DB 결정을 자동으로 내릴 수 없으면 접수를 열지 않고 수동 복구를 안내한다.
- SH1 갱신: 새 세션 시작 차단 → 활성 세션·대기 명령 0 → SH1 unit restart → 세대 확인.
- 첫 전환: 활성 C1·Codex·SH1 0 → 구 서비스 stop → runtime 이관 → unit 설치 → `Linger=yes`·두 unit cgroup 확인 → start → admit. 구 unit 복원 절차 포함.

## 5. 테스트
- 단위: §2.1~2.5 전 분기(문자열 PID·FDNAMES·주소·CLOEXEC / 잠금 경합·symlink·hardlink / planMigrations 4종 / 각 kind 첫 await 전 등록 / 상태기계 전이·명시적 admit 전까지 held 유지·drain 자동 복귀·commit not_idle·SSE restarting·http 대기·aborted / held·draining 게이트와 C1 handle 예외), 화면 503 재시도·reload 지연·C1 epoch 재동기화 유지.
- 배포 도구: 가짜 systemctl/git/npm/관리 소켓으로 정기 배포 전 단계, 취소, held 롤백, accepting 비롤백, 복구 분기, dry-run 무변경.
- 통합: 부모가 TCP 소켓을 만들어 fd 3 으로 앱을 띄우는 하네스 — 동시 요청 루프(32)를 건 채 drain→commit→재기동 → 연결 거부 0, 공백 측정.
- 실측(ocr2, 첫 전환 후): 같은 시나리오 + C1 턴 진행 중 배포.
