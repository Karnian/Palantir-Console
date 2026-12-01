# I0a 세션 스냅샷 반출 runbook

아래 CLI는 보드 서버의 Palantir checkout에서 실행한다. 원격 기기에는 Node 18 이상과
SSH 접속이 필요하다. 수집할 때마다 번들을 SSH 표준 입력으로 보내 실행하고, 민감 정보를 제거한 결과를 보드 서버로 받는다.
원격 checkout, scp, 원본 transcript 반출, 중간 스냅샷 파일은 없다. 운영 codev1은 observe off를 유지한다.

## 준비

Mac 보드 서버 사용자로 전용 디렉터리를 만들고 아래 환경변수를 CLI와 서버에 함께 설정한다.
`PALANTIR_TOKEN`은 사람 로그인 토큰이며 PM 토큰으로 대체할 수 없다.

```sh
export PALANTIR_OBSERVE_SNAPSHOT_DIR="$HOME/.local/share/palantir/observe-snapshots"
mkdir -p "$PALANTIR_OBSERVE_SNAPSHOT_DIR"
chmod 700 "$PALANTIR_OBSERVE_SNAPSHOT_DIR"
export PALANTIR_TOKEN='<사람 로그인 토큰>'
ls -ld "$PALANTIR_OBSERVE_SNAPSHOT_DIR"
npm start
```

디렉터리는 서버 사용자 소유여야 한다. 설정 경로는 symlink를 포함하지 않는 실제 절대경로를 쓴다.
출력 폴더를 `server/public` 아래에 두지 말 것(CLI가 `out_dir_public`으로 거부한다).
끝 슬래시나 `.`·`..`를 붙이지 않는다. 미설정 부팅은 무음이며 설정 후 검사 실패만 고정 코드로 경고한다.
활성 상태는 부팅 때 한 번 봉인한다. 토큰·경로·권한을 바꾼 뒤에는 서버를 재시작한다.
브라우저는 사람 토큰으로 로그인한다. endpoint는 cookie만 허용하고 bearer는 403이다.
파일은 `<machine_id>.json` 하나씩 원자적으로 덮어쓰며 권한은 0600이다.

## 생성

```sh
# Mac 로컬
node scripts/session-snapshot.mjs snapshot --label Mac

# Mac에서 codev2 실행 후 같은 Mac 디렉터리에 기록
node scripts/session-snapshot.mjs remote --host codev@codev2 snapshot --label codev2

# 비대화형 SSH PATH에 node가 없으면 실제 절대경로 지정
node scripts/session-snapshot.mjs remote --host codev@codev2 \
  --remote-node /home/codev/.local/bin/node snapshot
```

`--label <name>`은 해당 머신의 표시 이름을 설정에 저장한다. 허용 문자는 영문·숫자·`.`·`_`·`-`이며,
길이는 1~32자이고 `-`로 시작할 수 없다. 생략하면 기존 이름을 유지한다.
Orca 연동은 **기본 꺼짐**이다(방향 brief §0.2.1). 꺼져 있으면 Orca를 실행하지 않고 coverage에 `off`로 표시한다.
켜려면 `--orca`(PATH의 `orca`) 또는 `--orca-bin /home/<user>/.local/bin/orca`(그 경로)를 준다. 둘을 함께 주면 `request_invalid`다.
켜졌는데 Orca를 쓸 수 없으면 기존처럼 `unavailable`로 표시하고 수집은 계속한다.

**기존 사용자 전환(2026-10-21, SH0)**: 이전에는 플래그 없이도 Orca를 조회했다. 업데이트 뒤 플래그·대상 키 없이 수집하면 Orca 정보가 빠진다.
- 빠지는 것: Orca 워크스페이스·터미널 연결(`orca_link` 확정), Orca 기준 세션 상태(상태 출처가 `기록`/`근거 없음`이 된다), 보드의 Orca agent 정보.
- 남는 것: Claude Code·Codex 기록에서 읽는 세션·지시·답변 전부.
- 이전처럼 쓰려면 CLI에 `--orca`(또는 `--orca-bin`), 서버 대상에 `"orca":true`(또는 `"orcaBin"`)를 넣고 다시 수집한다. 이미 만든 스냅샷 파일은 새로 수집하기 전까지 그대로다.
- codev2 운영 설정은 `orcaBin`이 있어 켜진 상태가 유지된다([codev2 runbook](./runbook-codev2-ops.md)).

`--out-dir <실제 절대경로>`로 출력 디렉터리를 명시할 수도 있다. 실행 실패나 수신 검증 실패 시
기존 파일은 보존된다. 목록과 상세 응답에는 `Cache-Control: no-store`가 붙는다.

## 서버에서 새로 만들기·자동 수집

인증과 스냅샷 디렉터리를 설정한 콘솔에서 **리소스 → 노드**로 SSH 실행 기기를 등록한다. 등록 정보의 SSH 계정·호스트·포트로 접속하며 첫 수집에서 네이티브 기기 ID를 연결한다. 현재 기기와 등록된 SSH 실행 노드가 매니저 머신 필터에 표시된다. 파일 전용 노드는 머신 목록에서 확인할 수 있고, 이전에 수집한 스냅샷은 계속 조회할 수 있다. 새 수집에는 실행 권한이 필요하다. 기기를 선택하고 **새로 만들기**를 누르면 해당 계정의 최근 Claude·Codex 기록을 수집한다. SSH 계정에서 Node를 실행할 수 있어야 하며 필요하면 **Node prefix** 첫 경로에 Node 실행 파일의 디렉터리를 지정한다.

기기 이름 변경·등록 해제·SSH 접속 대상 변경은 재시작 없이 반영된다. 등록이 해제되면 해당 등록으로 수집한 기록은 목록에서 숨기고 파일은 보존한다. 이전에 직접 가져온 스냅샷을 연결할 때는 노드 편집의 **기존 스냅샷 연결**에 그 파일의 `machine.id`를 입력한다. 두 기기가 같은 ID를 보고하면 먼저 연결한 쪽의 기록을 보존한다.

기존 `PALANTIR_SNAPSHOT_TARGETS`는 명시한 기기 ID를 고정하거나 Orca 경로를 지정할 때 사용할 수 있다. 같은 SSH 계정·호스트의 등록과 일치하면 해당 설정을 재사용한다. 별도로 설정한 대상도 계속 수집한다. 다음은 수동 설정 예시다.

```sh
export PALANTIR_SNAPSHOT_TARGETS='[
  {"name":"mac","kind":"local","machineId":"5d1c09d0d3cf2cfc","label":"mac"},
  {"name":"codev2","kind":"ssh","host":"codev@codev2","machineId":"26de0b2b4038dfff",
   "label":"codev2","orcaBin":"/home/codev/.local/bin/orca"}
]'
export PALANTIR_SNAPSHOT_REFRESH_MS=300000
export PALANTIR_SNAPSHOT_TIMEOUT_MS=120000
npm start
```

원격 Node 경로가 필요하면 SSH 대상에 `"remoteNode":"/home/codev/.local/bin/node"`를 넣는다.
환경변수로 지정한 대상·주기·timeout 변경은 서버 재시작 후 적용된다.
observe가 비활성화되면 수집도 비활성화된다.

`#work` 보드 상단의 **새로 만들기**는 등록된 대상을 수집한다.
대상별 진행·결과·마지막 성공 시각을 표시한다.
완료하면 보드 데이터를 다시 읽는다.
기존 새로고침 버튼은 이미 게시된 스냅샷을 다시 읽는다.
사람 로그인 cookie로만 실행할 수 있고 세션 비서 hub 토큰이나 bearer로 실행할 수 없다.

자동 수집은 기본 5분마다 실행하며 실행 중인 대상은 건너뛴다.
`PALANTIR_SNAPSHOT_REFRESH_MS=0`이면 자동 수집만 끈다. 수동 버튼은 계속 사용할 수 있다.
서비스는 `.staging/.lock`을 배타적으로 생성한다(0600).
observe 루트당 서버 하나만 수집하도록 보장한다.
잠금에는 서버 PID와 시작 시각이 기록된다. PID가 살아 있거나 EPERM이면 두 번째 서비스는
`snapshot_refresh_locked`로 비활성화되며 staging을 정리하지 않는다.
죽은 PID의 잠금은 인수한 뒤에만 staging을 정리한다. 정상 shutdown은 자기 잠금만 제거한다.
죽은 잠금 인수는 임시 `.lock.reclaim`으로 직렬화한다.
인수 도중 서버가 죽어 이 파일이 남으면 기록된 PID와 수집 그룹을 확인한다.
모두 사라진 상태여야 한다.
그 뒤 해당 파일을 지우고 서버를 재시작한다.
각 실행은 `.staging/<machineId>/run-<고유 ID>/`를 새로 만든다(0700).
해당 실행 디렉터리의 검증된 파일만 게시한다.
성공·실패·취소 후 그 디렉터리만 삭제한다.
서버 부팅 시 이전 실행 디렉터리 등 staging 잔재를 정리한다.
기존 observe 크기·닫힌 스키마 검증과 예상 machine id 확인 후에만 정본으로 원자 rename한다.
실패·timeout·shutdown에서는 마지막 성공 파일을 유지한다.

상태는 `GET /api/session-hub/snapshots/status`, 수동 요청은
`POST /api/session-hub/snapshots/refresh`(본문 없음 또는 `{"targets":["mac"]}`)이며 수락 응답은 202다.
POST는 서버 scheme·host·port와 정확히 같은 Origin이 필요하다.
결과는 `ok`, `timeout`, `failed`(CLI 종료 코드 포함), `machine_mismatch`, `invalid_output`, `cancelled`다.
stdout·stderr 내용은 상태에 포함하지 않는다.
서버는 자식 CLI에 `PALANTIR_SNAPSHOT_EXECUTOR_GROUP=inherit`를 설정한다.
로컬 executor와 SSH는 CLI 그룹을 상속한다. timeout·종료 시 서버가 이 그룹을 회수하며
5초 뒤 SIGKILL로 승격하고 ESRCH를 확인한다.
CLI가 SIGSTOP되어도 손자까지 같은 그룹으로 회수한다.
사람이 터미널에서 실행할 때 이 변수가 없으면 기존 detached executor 동작을 유지한다.
ESRCH를 확인하지 못하면 `reap_failed`와 잠금 상태를 표시한다.
해당 대상의 다음 실행을 거부한다.
회수 실패로 그룹이 남으면 루트 잠금도 유지한다.
shutdown에서 회수가 확인된 뒤에만 잠금을 해제한다.
남은 프로세스를 확인·정리하고 서버를 재시작한다.

## 제외·삭제 등록

보드에서 `<INSTR_ID>#<ref>`를 복사한다. 지시가 나온 머신에 맞춰 Mac 터미널에서 실행한다.
조회 결과의 시각·살균 미리보기·동치 제외 개수를 확인한 뒤 Mac 터미널에서 확인한다(기본값 No).
id 없는 Codex 지시는 같은 세션의 같은 내용·블록 구조·첨부 개수 메시지가 모두 제외된다.
`target_changed`면 스냅샷을 새로 만들고 지정자를 다시 복사한다.

```sh
# Mac 지시
node scripts/session-snapshot.mjs exclude --instruction '<INSTR_ID>#<ref>'
node scripts/session-snapshot.mjs snapshot

# codev2 지시
node scripts/session-snapshot.mjs remote --host codev@codev2 \
  exclude --instruction '<INSTR_ID>#<ref>'
node scripts/session-snapshot.mjs remote --host codev@codev2 snapshot

# 세션 전체 제외: 지정자 대신 provider:session_id
node scripts/session-snapshot.mjs exclude --session 'claude:<session_id>'
```

등록 후 해당 머신의 스냅샷을 재생성하고 보드를 새로고침한다. 기록 단계는 원본·머신·대상·번들과
확인 토큰을 다시 대조한다. 원본이 바뀌면 `confirm_mismatch`로 거부하며 제외 규칙은 합집합으로 유지한다.

## 상태 코드와 잠금

공유 정책의 `STATUS_CODES` 의미는 아래와 같다. 상태 envelope와 endpoint 오류 코드는 별개다.

| 상태 코드 | 의미·조치 |
|---|---|
| `ok` | 작업 완료(제외 등록 결과 등) |
| `node_unsupported` | 실행 머신의 Node 버전 미지원. Node 18 이상으로 실행 |
| `config_busy` | `observe.json.lock`이 이미 있음. 실행 중인 작업을 확인하고 완료 후 재시도 |
| `key_unavailable` | local_key 누락·읽기 실패·키 지문 불일치. 새 키를 만들지 말고 기존 설정 확인 |
| `target_changed` | 보드 지정자의 ref와 현재 원본이 다름. 재생성 후 다시 지정 |
| `confirm_mismatch` | 확인 토큰과 현재 대상·원본·머신·빌드가 다름. 조회부터 다시 실행 |
| `target_not_found` | 현재 원본에 대상이 없음. 지정자와 머신 확인 |
| `request_invalid` | 요청·설정·정책 검증 실패. 인자와 설정 확인 |
| `internal_error` | 고정 코드로 보고된 내부 실패. 기존 파일 보존 상태에서 원인 점검 |
| `orca_unavailable` | Orca를 켰는데 관측 실패. 스냅샷은 coverage에 실패를 표시하고 계속 생성할 수 있음 |
| `orca_off` | Orca 연동이 꺼져 있음(기본). coverage에만 표시되며 실패가 아님 |

`config_busy`는 기다리지 않고 끝난다. 잠금에는 자동 만료가 없다. 오래된 잠금을 지우려면
**그 머신에서 실행 중인 snapshot/exclude 및 관련 번들 Node 프로세스가 없음을 확인한 뒤에만** 삭제한다.
아래 명령은 로컬에서 실행하며, 원격 잠금은 해당 머신 터미널에서 같은 절차로 처리한다.
프로세스가 남아 있으면 삭제하지 않는다.

```sh
ps -u "$(id -u)" -o pid,ppid,etime,args
# snapshot/exclude 및 node --no-warnings - 실행이 없음을 확인한 뒤에만:
rm -- "$HOME/.config/palantir/observe.json.lock"
node scripts/session-snapshot.mjs snapshot
```

endpoint 오류는 고정 코드만 돌려준다.

| HTTP | reason |
|---|---|
| 400 | `invalid_machine_id`, `request_invalid` |
| 401 | `authentication_required` (observe 무인증) |
| 403 | `cookie auth required`, `authentication_failed` |
| 404 | `observe_off`, `not_found`, `route_not_found` (GET 외 메서드 포함) |
| 413 | 상세의 `too_large` (단일 파일 16MB 초과), 목록 전체의 `total_limit` (대상 파일 256개 초과) |
| 422 | `symlink`, `not_regular`, `identity_mismatch`, `parse_error`, `policy_violation` |
| 503 | `observe_root_changed`, `read_error` |
| 500 | `internal_error` |

목록은 200 안에 실패 항목의 `{name_id, error_code}`를 포함할 수 있다.
목록 읽기 합계 64MB 초과는 전체 200을 유지하고 해당 항목에 `total_limit`을 표시한다.
목록의 단일 파일 16MB 초과도 항목의 `too_large`로 표시한다. 파일 수 256개 초과만 목록 전체 413이다.
루트 변경은 상태를 바꾸지 않고 503으로 거부한다. 원래 실제 디렉터리를 복원하거나 설정을 고쳐 재시작한다.

## 평가 종료

Mac 서버를 종료하고 보드 디렉터리만 지운다. 서버 환경에서 observe 경로를 해제한 뒤 재시작하면 off다.
운영 codev1에는 `PALANTIR_OBSERVE_SNAPSHOT_DIR`를 설정하지 않는다.

```sh
# 전용 평가 디렉터리인지 값을 확인한 뒤 실행
printf '%s\n' "$PALANTIR_OBSERVE_SNAPSHOT_DIR"
rm -r -- "$PALANTIR_OBSERVE_SNAPSHOT_DIR"
unset PALANTIR_OBSERVE_SNAPSHOT_DIR
```

각 머신의 `~/.config/palantir/observe.json`은 삭제 목록과 키를 보존하므로 유지한다.
원격에는 지울 스냅샷 파일이 없다. path_salt를 회전해 path_gen이 올라가도 삭제 신원·규칙은 유지한다.
