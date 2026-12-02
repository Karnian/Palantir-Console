# ocr2 운영 runbook (Palantir Console)

2026-11-18 운영 위치를 codev2에서 **ocr2**로 옮겼다. codev2는 팀 공용 서버로 남아 있다. 현재 운영 범위는 세션 관측, 지시별 답변, 세션 비서다. 매니저 작업 위임은 2026-12-02 사용자 결정으로 **꺼 둔다**(`PALANTIR_MANAGER_WORK=0`, SH1 S1-d 먼저 — 방향 brief §0.2.8·§0.2.10). 기존 Agent API capability(매니저·워커)는 별도의 격리 설정을 따르며 운영에서 꺼져 있다. [이전 배포 기록](runbook-codev2-ops.md)

## 접속
- 주소: `http://ocr2:4177/#manager` (tailnet MagicDNS 호스트명). 서버는 ocr2 의 tailnet IP 에만 바인딩한다 — LAN 에는 열지 않는다.
- 로그인 토큰: `~/.config/palantir/server.env` 의 `PALANTIR_TOKEN`(codev2 때 값 그대로). tailnet 바인딩이 경계다.
- ocr2 안에서는 `ocr2` 가 `127.0.1.1` 로 풀려 바인딩 밖이다. 서버 안에서 확인할 때는 `curl --resolve ocr2:4177:<ocr2 tailnet IP> http://ocr2:4177/...` 처럼 tailnet IP 로 붙인다(Origin 은 `http://ocr2:4177`).

## 구성 (ocrusr 사용자)
| 항목 | 위치 |
|---|---|
| 코드 | `~/palantir-console` (fetch 전용), `~/.local/share/palantir/releases/<full SHA>/` (릴리스), `~/.local/share/palantir/current` (실행 릴리스 링크) |
| 환경 파일 | `/home/ocrusr/.config/palantir/server.env` (0600) |
| systemd user unit | `~/.config/systemd/user/`의 `palantir-console.socket`, `palantir-console.service`, `palantir-session-host.service` (linger 사용) |
| Node | `/home/ocrusr/.local/opt/node/v22.23.4` (unit 의 `ExecStart` 가 이 절대경로를 쓴다. 기본 `~/.local/bin/node` 는 v26) |
| 데이터 | `/home/ocrusr/.local/share/palantir/` (0700): `palantir.db`, `observe-snapshots/`, `session-hub/`, `tmp/`(TMPDIR·TMUX_TMPDIR 격리) |
| 머신 설정 | **관측 대상 각 서버의** `~/.config/palantir/observe.json`(ocr2 자신, ocr1). 파일이 machine id 를 정한다 — **지우지 말 것**(지우면 새 ID → `machine_mismatch`). |

환경 파일 주요 값: `PORT=4177`, `HOST=<ocr2 tailnet IP>`, `PALANTIR_SKIP_DOTENV=1`, `PALANTIR_SESSION_HUB=1`, `PALANTIR_MEMORY_DISTILL=0`, `PALANTIR_OPERATOR_SCHEDULER=0`(정기 무중단 배포의 운영 프로필 조건 — 빠지면 `deploy` 가 `profile_unsupported` 로 거부), `PALANTIR_SHUTDOWN_WATCHDOG_MS=20000`, `PATH=/home/ocrusr/.local/opt/node/v22.23.4/bin:/home/ocrusr/.local/bin:/usr/local/bin:/usr/bin:/bin`, 데이터 경로는 모두 `/home/ocrusr/.local/share/palantir/...` 절대경로(`~`·`$HOME` 확장 없음). JSON 값은 작은따옴표로 감싼다.

기존 환경변수 `PALANTIR_SNAPSHOT_TARGETS`에 지정된 수집 대상은 다음 두 곳이다. Fleet에 추가한 SSH 실행 노드도 수집 대상에 동적으로 반영된다.
- `ocr1` — `kind:"ssh"`, `host:"ocrusr@ocr1"`, `remoteNode`(ocr1 의 Node 22+ 절대경로), `orcaBin`(ocr1 Orca 절대경로). ocr2 의 전용 키로 접속하며 ocr1 `authorized_keys` 에는 ocr2 에서만 쓰도록 출발지를 제한해 두었다. 개발 세션이 도는 곳이 ocr1 이다.
- `ocr2` — `kind:"local"`, `orcaBin`(ocr2 Orca 절대경로).

공개 리스너는 `palantir-console.socket`이 소유한다. 앱 서비스는 `current`에서 기동하고 `EnvironmentFile`로 위 설정을 읽는다. 앱과 SH1은 각각 별도 user service이며 둘 다 `KillMode=mixed`, `TimeoutStopSec=60`, `UMask=0077`을 사용한다. 앱은 실패하면 3초 뒤 재기동한다. 최신 unit 템플릿은 기존 환경 파일에 남은 `PALANTIR_ADMIT_TIMEOUT_MS`를 앱에 전달하지 않는다.

## 상태 확인
```sh
systemctl --user status palantir-console.socket palantir-console.service palantir-session-host.service
journalctl --user -u palantir-console -n 50 --no-pager
curl -s http://ocr2:4177/api/health    # tailnet 클라이언트에서. gitShaFull, bootId, listenMode, control, ready
```
수집 확인은 202(접수)가 아니라 결과로 본다: 로그인 → `POST /api/session-hub/snapshots/refresh`(Origin `http://ocr2:4177`) → `GET /api/session-hub/snapshots/status` 에서 대상마다 `running=false`, `last_result.code=ok`, 새 `last_success_at` → `GET /api/observe/snapshots` 에 두 machine 의 최신 `generated_at`. 자동 수집은 부팅 5분 뒤부터 5분마다.

## 갱신

개발 저장소는 맥에 있고 GitHub를 거쳐 받는다. 평소에는 [무중단 배포](#무중단-배포)를 사용한다. migration 적용, SH1 갱신, 운영 프로필 밖의 배포와 첫 전환은 [유지보수 배포](#유지보수-배포)에서 진행한다. 구 방식은 [비상 수동 갱신](#비상-수동-갱신)에 있다.

### 무중단 배포

앱이 socket 모드로 기동했고 제어 상태가 `accepting`·`ready`여야 한다. Agent API(매니저·워커), Operator scheduler, 메모리 정제 scheduler의 실제 기동 상태가 모두 꺼져 있어야 한다. 후보는 `origin/main`에 포함된 검토 SHA이며 운영 DB의 migration 기록과 후보 파일이 양방향으로 일치해야 한다. SH1이 실행 중이면 실제 handshake 세대도 후보의 기대 세대와 일치해야 한다.

ocr2의 `ocrusr` 사용자에서 실행한다. `SHA`에 검토한 커밋을 입력한다.

```sh
deploy_root="$HOME/.local/share/palantir/deploy"
node="$HOME/.local/opt/node/v22.23.4/bin/node"
tool="$deploy_root/tooling/scripts/deploy/deploy.mjs"
git -C "$HOME/palantir-console" fetch -q origin
read -r SHA
"$node" "$tool" deploy "$SHA" --dry-run --foreground
"$node" "$tool" deploy "$SHA"
# 바로 위 출력의 deployId 입력
read -r deploy_id
journalctl --user -u "palantir-deploy-$deploy_id" -f
```

`--dry-run`은 설치가 필요하면 임시 worktree에서 스모크까지 검사한다. 검사를 기존 설치본으로만 하려면 `--no-install`을 붙인다. 기본 실행은 SSH가 끊겨도 user systemd의 일회성 unit에서 계속된다. `--foreground`는 점검용이다.

drain은 접수된 C1 턴, 매니저 위임 제출·조회, Codex 턴, SH1 명령, 스냅샷 수집, 답변 조회가 끝날 때까지 기다린다. 일반 기한은 210초다. Codex 턴만 남았을 때는 시작 시점부터 기본 600초까지 기다리며 `--codex-wait <초>`로 이 상한을 조정한다. 기한을 넘기거나 commit이 `not_idle`이면 기존 앱을 그대로 운영하고 배포를 취소한다. 정기 배포는 SH1 서비스를 재기동하지 않는다.

새 앱이 관리 소켓과 공개 `/api/health`에서 같은 boot ID와 후보 SHA를 보고하고 `held`·`ready`이면 작업 접수를 연다. 확인에 실패하면 held·미기동·실패 상태에서만 이전 릴리스로 돌아간다. 이미 accepting이면 현재 릴리스를 유지하고 경고를 남긴다.

- drain 이후 들어온 작업 제출과 오래 걸리는 조회는 503 `restarting`을 받을 수 있다. 요청 키가 있는 화면은 같은 키로 재시도하며 최대 수십 초 지연될 수 있다.
- commit 시 남은 짧은 HTTP 응답은 최대 5초 기다린다. 그 뒤에도 남으면 연결이 끊길 수 있고 클라이언트가 재시도한다.
- 리스너는 교체 중 연결을 대기열에 받는다. 교체 공백 목표는 15초 이내이며 초과할 수 있다. `history.jsonl`에 공백(ms), 끊긴 응답 수, Linux `ListenOverflows` 증감을 남긴다.
- 도구가 중간에 종료되면 `status`로 현재 릴리스·unit·제어 상태·intent를 확인한 뒤 `recover`를 실행한다. `manual_recovery_required`면 [중단된 배포 수동 복구](#중단된-배포-수동-복구)를 따른다.
- 새 앱이 held에 남으면 자동 복구가 접수를 열거나, 운영자가 남은 intent를 마무리한 뒤 `admit`을 실행할 때까지 새 작업에 503 `restarting`을 응답한다.

```sh
"$node" "$tool" status
"$node" "$tool" recover
tail -n 5 "$deploy_root/history.jsonl"
# 오래된 설치본 정리. 실행 중 릴리스, intent에 적힌 릴리스와 직전 배포본은 보존한다.
"$node" "$tool" gc
```

### 유지보수 배포

짧은 중단을 공지하고 새 작업 제출을 중지한다. 아래 블록은 ocr2에서 Bash로 실행한다.

```bash
set -euo pipefail
root="$HOME/.local/share/palantir"
node="$HOME/.local/opt/node/v22.23.4/bin/node"
tool="$root/deploy/tooling/scripts/deploy/deploy.mjs"
test -L "$root/current"
test -d "$root/current"
git -C "$HOME/palantir-console" fetch -q origin
read -r SHA
"$node" "$tool" maintenance "$SHA" --foreground
```

설치·스모크 후 작업을 drain한다. 도구는 unit의 `EnvironmentFile`, 파일의 `PALANTIR_DB`, 실행 중인 앱의 관리 소켓이 보고하는 DB 경로가 일치해야 진행한다. 기한에 걸리면 배포가 취소된다. 운영자가 기존 작업을 더 기다릴지, 작업별 절차로 중단할지 결정한 뒤 다시 실행한다. 소켓과 앱 서비스를 둘 다 중지하고 inactive를 확인한 뒤 DB owner lock을 잡는다. SQLite 온라인 백업과 `integrity_check`를 거쳐 후보 migration을 적용하고, 새 앱을 검증한 뒤 작업 접수를 연다. 백업은 `deploy/maintenance-<deployId>.sqlite`에 남는다.

자동 DB 복원은 같은 유지보수 실행에서 배포 잠금을 계속 보유한 채 후보 앱을 시작하기 전에 migration이 실패했을 때만 한다. 도구는 DB 복원이 끝났거나 후보 migration이 시작되지 않았음을 intent에 기록한 뒤에만 이전 릴리스의 접수를 연다. 이 판단을 내릴 수 없으면 접수를 열지 않고 [수동 복구](#중단된-배포-수동-복구)를 안내한다.

SH1 갱신은 같은 유지보수 창에서 따로 한다. 새 관리형 세션 시작을 막고 활성 세션·대기 명령이 모두 0인지 확인한다. 새 고정 checkout을 설치하고 SH1 unit의 `ExecStart` 경로를 갱신한 뒤 다음 순서로 확인한다. 마지막 명령은 실제 handshake 세대와 고정 checkout의 기대 세대를 비교한다.

```bash
set -euo pipefail
node="$HOME/.local/opt/node/v22.23.4/bin/node"
systemctl --user daemon-reload
systemctl --user restart palantir-session-host.service
systemctl --user is-active palantir-session-host.service
read -r sh1_checkout  # 새 SH1 고정 checkout의 절대경로
"$node" - "$sh1_checkout" "$HOME/.local/share/palantir/run/session-host" <<'JS'
const { join } = require('node:path');
const [root, runtimeDir] = process.argv.slice(2);
const { createClient } = require(join(root, 'server/sessionHost/launcher.js'));
const { PROTOCOL_GENERATION } = require(join(root, 'server/sessionHost/protocol.js'));
const client = createClient({ runtimeDir });
(async () => {
  try {
    await client.connect();
    if (client.hostProtocolGeneration !== PROTOCOL_GENERATION) throw new Error('SH1 generation mismatch');
    console.log(client.hostProtocolGeneration);
  } finally { client.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
JS
```

### 중단된 배포 수동 복구

`recover`가 자동으로 처리하는 경우는 세 가지다. 정기 배포에서 기존 boot가 commit 전이면 drain을 취소한다. 후보가 accepting이면 boot ID와 관계없이 후보를 유지하고 `accepting_unverified`를 기록한다. 정기 배포에서 후보 unit이 실패·미기동·재시작 대기 상태이고 이 intent에서 어떤 boot에도 admit을 보낸 기록이 없으며 후보의 접수가 관측되지 않았으면 이전 코드로 돌아가 held 상태를 확인한 뒤 admit한다. 유지보수 중단에서 후보의 accepting을 확인한 경우에는 기록만 정리한다.

그 밖의 경우 `recover`가 출력한 intent, `current` 링크, 두 unit의 `ActiveState`·`SubState`·`Job`, 관리 소켓 상태와 공개 health를 확인한다. 서비스가 응답하지 않으면 health 연결이 앱을 새로 기동시킬 수 있어 출력을 생략한다. 아래 `deploy_id`에는 intent의 `deployId`를 입력한다.

```bash
set -euo pipefail
deploy_root="$HOME/.local/share/palantir/deploy"
read -r deploy_id
[[ "$deploy_id" =~ ^[a-zA-Z0-9-]{1,80}$ ]]
journalctl --user -u "palantir-deploy-$deploy_id" -u palantir-console.service -u palantir-console.socket --no-pager
systemctl --user show --all -p ActiveState,SubState,Job palantir-console.socket palantir-console.service
cat "$deploy_root/intent.json"
if [ -f "$deploy_root/history.jsonl" ]; then
  tail -n 20 "$deploy_root/history.jsonl"
fi
```

정기 배포는 DB를 보존한다. 기존 boot가 committed이면 배포 기록의 승인 SHA와 `current`를 대조하고 어느 릴리스를 띄울지 결정한다. 기존 요청이 마무리된 것을 확인했고 `current`가 운영자가 선택한 릴리스를 가리키면 `systemctl --user restart palantir-console.service`로 기동한다. 이미 accepting이거나 기존 요청의 처리 여부가 불분명하면 재기동 전에 journal을 확인한다. 후보가 정상적으로 accepting이면 다시 `recover`를 실행해 intent를 정리한다.

held 앱에 대해 운영자가 `admit`을 실행하려면 활성 intent가 없어야 한다. `admit_pending_intent`가 나오면 출력된 phase를 확인하고 아래 절차로 배포를 마무리하거나 중단 기록을 보관한다. 도구는 배포 잠금 아래 `current`와 동일한 SHA, held·ready, 공개 health와 일치하는 boot ID를 확인한다. `admit`을 보내기 전에 별도 intent의 `admitSentFor`에 SHA와 boot ID를 기록한다.

```bash
set -euo pipefail
node="$HOME/.local/opt/node/v22.23.4/bin/node"
tool="$HOME/.local/share/palantir/deploy/tooling/scripts/deploy/deploy.mjs"
"$node" "$tool" status
"$node" "$tool" admit
```

**유지보수 DB 복원.** 백업 이후 기동한 앱에 `admit`을 보낸 기록이 없고 두 unit이 중지되어 inactive임을 확인한 경우에만 복원한다. 후보와 복원 뒤 다시 띄운 이전 릴리스 모두 확인한다. `intent.json`의 `admitSentFor`·`previousAdmitSentFor`·`acceptingObserved`, 같은 deploy ID의 `history.jsonl`, 각 boot의 journal과 관리 상태를 대조한다. 이 배포의 admit 단계는 백업 뒤에만 시작되므로 송신 기록이 하나라도 있거나 접수 여부가 불확실하면 복원하지 않는다. 백업 이후 받은 작업이 유실될 수 있다. 아래 명령은 `deploy/lock.sqlite`에 SQLite 배타 잠금을 잡고 두 unit을 중지한 뒤 inactive 및 대기 job 0을 확인한다. DB owner 잠금 아래 기존 DB와 WAL/SHM을 보존하고, SQLite 온라인 백업을 DB와 같은 파일시스템의 임시 파일로 복사해 `integrity_check`·fsync를 거쳐 rename한다. 복원 중에는 다른 터미널에서 unit을 시작하지 않는다.

```bash
set -euo pipefail
umask 077
node="$HOME/.local/opt/node/v22.23.4/bin/node"
tool="$HOME/.local/share/palantir/deploy/tooling/scripts/deploy/deploy.mjs"
read -r deploy_id
read -r confirmation  # 백업 이후 각 boot가 작업을 받지 않았음이 확인되면 NEVER_ADMITTED 입력
test "$confirmation" = NEVER_ADMITTED
"$node" --input-type=module - "$tool" "$deploy_id" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [tool, deployId] = process.argv.slice(2);
const load = name => import(pathToFileURL(path.join(path.dirname(tool), name)));
const { atomicWrite, readSettings, runCommand, syncDirectory, SERVICE, SOCKET, SHA } = await load('common.mjs');
const { acquireLock, canonicalDb, restoreBeforeAdmit, verifyBackup } = await load('database.mjs');
const { createControlClient } = await load('probes.mjs');
if (!/^[a-zA-Z0-9-]{1,80}$/.test(deployId)) throw new Error('invalid_deploy_id');
const settings = readSettings();
const unlock = acquireLock(settings.lock, 'deploy_locked');
try {
  const intent = JSON.parse(fs.readFileSync(settings.intent, 'utf8'));
  const history = fs.existsSync(settings.history)
    ? fs.readFileSync(settings.history, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  if (intent.mode !== 'maintenance' || intent.deployId !== deployId || intent.phase === 'admitted'
    || Object.hasOwn(intent, 'admitSentFor') || Object.hasOwn(intent, 'previousAdmitSentFor')
    || Object.hasOwn(intent, 'admitBootId') || intent.acceptingObserved || history.some(row => row.deployId === deployId)
    || !SHA.test(intent.to) || (intent.from !== null && !SHA.test(intent.from))) throw new Error('restore_intent_unverified');

  const ctl = (...argv) => runCommand('systemctl', ['--user', ...argv]);
  const { stdout } = await ctl('show', '--property=EnvironmentFiles', '--value', SERVICE);
  const envFile = /^(\/[^\r\n]+) \(ignore_errors=(?:yes|no)\)$/.exec(stdout.trim())?.[1];
  if (!envFile || fs.realpathSync(envFile) !== fs.realpathSync(settings.envFile)
    || canonicalDb(settings.db) !== intent.dbPath) throw new Error('db_path_unverified');
  const backup = path.join(settings.deployDir, `maintenance-${deployId}.sqlite`);
  verifyBackup(backup, intent.backupSha256);
  const archive = path.join(settings.deployDir, `intent-manual-${deployId}.json`);
  if (fs.existsSync(archive)) throw new Error('intent_archive_exists');
  let current = null;
  try { current = path.resolve(settings.root, fs.readlinkSync(settings.current)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const target = intent.from === null ? null : path.join(settings.releases, intent.from);
  if (current !== target && current !== path.join(settings.releases, intent.to)) {
    throw new Error('current_release_unverified');
  }
  if (target && !fs.statSync(target).isDirectory()) throw new Error('previous_release_missing');

  const control = createControlClient(settings.controlSocket);
  const running = await control('status').catch(error => {
    if (error.message !== 'control_unavailable') throw error;
    return null;
  });
  if (running && (running.state !== 'held' || ![intent.to, intent.from].includes(running.gitShaFull))) {
    throw new Error('app_may_have_admitted');
  }
  await ctl('stop', SOCKET, SERVICE);
  for (const unit of [SOCKET, SERVICE]) {
    const { stdout } = await ctl('show', '--all', '--property=ActiveState,Job', unit);
    const lines = stdout.split('\n');
    if (!lines.includes('ActiveState=inactive') || !lines.some(line => /^Job=0?$/.test(line))) {
      throw new Error('unit_not_inactive');
    }
  }

  if (target) {
    const tmp = `${settings.current}.${randomUUID()}.tmp`;
    try {
      fs.symlinkSync(path.relative(settings.root, target), tmp);
      fs.renameSync(tmp, settings.current);
    } finally { fs.rmSync(tmp, { force: true }); }
  } else {
    fs.rmSync(settings.current, { force: true });
  }
  syncDirectory(settings.root);
  restoreBeforeAdmit(settings.db, backup, deployId, { expectedChecksum: intent.backupSha256 });
  atomicWrite(settings.intent, JSON.stringify({ ...intent, phase: 'maintenance_rolling_back',
    rollbackStep: 'db_restored', dbRollbackDecision: 'restored' }) + '\n');
  fs.linkSync(settings.intent, archive);
  syncDirectory(settings.deployDir);
  fs.unlinkSync(settings.intent);
  syncDirectory(settings.deployDir);
  console.log(archive);
} finally { unlock(); }
JS
```

복원이 끝나면 두 unit은 중지 상태로 남고 완료된 intent의 사본 경로가 출력된다. 이전 socket 릴리스를 복구하는 경우에는 `current`가 이전 SHA를 가리키는지 확인한 뒤 `systemctl --user start palantir-console.socket palantir-console.service`를 실행한다. 이전 앱의 SHA·boot ID·ready와 활성 intent가 사라졌음을 확인하고 `"$node" "$tool" admit`으로 작업 접수를 연다. 첫 전환의 구 direct unit은 아래 복원 절차를 따른다.

**수동으로 배포를 마무리하거나 중단한 뒤 intent 보관.** `current`가 운영자가 선택한 릴리스를 가리키고 그 앱이 held·ready 또는 accepting·ready인 경우에 사용한다. 정기 배포 또는 중단된 단독 admit은 `FINISH`를 입력한다. 유지보수에서 후보와 이미 적용한 DB를 유지하려면 `KEEP_MIGRATED_DB`를 입력한다. 이전 릴리스에서는 복원이 완료된 `dbRollbackDecision=restored`를 확인한 경우에만 `RESTORED`를 사용한다. 후보 migration이 시작되지 않은 것이 확인된 경우에만 `NO_MIGRATION`을 사용한다. 판단 근거가 부족하면 intent를 보관 처리하지 말고 위 DB 복원 또는 추가 점검을 진행한다. 이 명령은 서비스와 DB를 건드리지 않는다. 사본을 남긴 뒤 held 앱에만 위 단독 `admit`을 사용한다.

```bash
set -euo pipefail
node="$HOME/.local/opt/node/v22.23.4/bin/node"
tool="$HOME/.local/share/palantir/deploy/tooling/scripts/deploy/deploy.mjs"
read -r deploy_id
read -r decision
"$node" --input-type=module - "$tool" "$deploy_id" "$decision" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [tool, deployId, decision] = process.argv.slice(2);
const load = name => import(pathToFileURL(path.join(path.dirname(tool), name)));
const { readSettings, syncDirectory, SHA } = await load('common.mjs');
const { acquireLock } = await load('database.mjs');
const { createControlClient, healthProbe } = await load('probes.mjs');
if (!/^[a-zA-Z0-9-]{1,80}$/.test(deployId)) throw new Error('invalid_deploy_id');
const settings = readSettings();
const unlock = acquireLock(settings.lock, 'deploy_locked');
try {
  const intent = JSON.parse(fs.readFileSync(settings.intent, 'utf8'));
  const current = path.resolve(settings.root, fs.readlinkSync(settings.current));
  const sha = path.basename(current);
  if (intent.deployId !== deployId || !SHA.test(sha) || path.dirname(current) !== settings.releases
    || ![intent.from, intent.to].includes(sha)) throw new Error('selected_release_unverified');
  const mode = intent.mode ?? 'deploy';
  if (mode === 'maintenance') {
    const keep = decision === 'KEEP_MIGRATED_DB' && sha === intent.to && intent.phase === 'maintenance_starting'
      && /^[a-f0-9]{64}$/.test(intent.backupSha256 ?? '');
    const restored = decision === 'RESTORED' && sha === intent.from && intent.dbRollbackDecision === 'restored';
    const noMigration = decision === 'NO_MIGRATION' && sha === intent.from
      && (intent.dbRollbackDecision === 'migration_not_started'
        || (['draining', 'maintenance_stopping'].includes(intent.phase) && !intent.backupSha256));
    if (!keep && !restored && !noMigration) throw new Error('maintenance_db_decision_unverified');
  } else if (!['deploy', 'admit'].includes(mode) || decision !== 'FINISH') {
    throw new Error('finish_decision_required');
  }
  const control = await createControlClient(settings.controlSocket)('status');
  const health = await healthProbe(settings);
  if (!control.ready || !['held', 'accepting'].includes(control.state) || control.gitShaFull !== sha
    || !health.ready || health.control !== control.state || health.listenMode !== 'socket'
    || health.bootId !== control.bootId || health.gitShaFull !== sha) throw new Error('selected_boot_unverified');
  const archive = path.join(settings.deployDir, `intent-manual-${deployId}.json`);
  fs.linkSync(settings.intent, archive);
  syncDirectory(settings.deployDir);
  fs.unlinkSync(settings.intent);
  syncDirectory(settings.deployDir);
  console.log(archive);
} finally { unlock(); }
JS
```

### 첫 전환(1회)

ocr2의 `ocrusr`에서 실행한다. 작업 제출을 중지하고 화면에서 활성 C1 턴과 Codex 턴이 모두 끝났는지 확인한다. 기존 SH1 세션과 대기 명령도 0이어야 한다. 아래 조회는 기존 runtime DB가 있을 때 읽기 전용으로 개수를 확인하며 하나라도 0이 아니면 중단한다. 전환 블록은 같은 Bash 세션에서 차례로 실행한다.

```bash
set -euo pipefail
repo="$HOME/palantir-console"
root="$HOME/.local/share/palantir"
deploy_root="$root/deploy"
units="$HOME/.config/systemd/user"
node="$HOME/.local/opt/node/v22.23.4/bin/node"
if [ -f "$repo/runtime/session-host/host.db" ]; then
  "$node" - "$repo/runtime/session-host/host.db" <<'JS'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const counts = db.prepare(`
  SELECT 'active_sessions' AS kind, count(*) AS total FROM owned_sessions WHERE state = 'active'
  UNION ALL SELECT 'pending_controls', count(*) FROM control_requests WHERE state = 'accepted'
  UNION ALL SELECT 'pending_deliveries', count(*) FROM deliveries
    WHERE state IN ('queued','sending','written','provider_observed') AND outcome IS NULL
`).all();
db.close();
console.table(counts);
if (counts.some(row => row.total !== 0)) process.exitCode = 1;
JS
fi
```

검토한 통합 SHA를 입력한다. 설치 도구와 SH1은 각각 고정 checkout에 둔다. 구 앱 checkout과 unit 사본은 되돌리기에 쓴다.

```bash
set -euo pipefail
test ! -e "$root/current"
test ! -L "$root/current"
read -r SHA
git -C "$repo" fetch -q origin
sha=$(git -C "$repo" rev-parse --verify "$SHA^{commit}")
git -C "$repo" merge-base --is-ancestor "$sha" origin/main
install -d -m 700 "$deploy_root" "$root/run" "$root/tmp"
old_units=$(mktemp -d "$deploy_root/old-units.XXXXXX")
cp -p "$units/palantir-console.service" "$old_units/"
cp -p "$HOME/.config/palantir/server.env" "$old_units/server.env"
git -C "$repo" rev-parse HEAD > "$old_units/legacy.sha"
printf '%s\n' "$old_units"  # 되돌릴 때 쓸 사본 위치
git -C "$repo" worktree add --detach "$deploy_root/tooling" "$sha"
sh1_checkout="$root/sh1-$sha"
git -C "$repo" worktree add --detach "$sh1_checkout" "$sha"
(
  cd "$sh1_checkout"
  PATH="$(dirname "$node"):$PATH" NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    "$node" "$(dirname "$node")/npm" ci --omit=dev
)
```

`server.env`의 `HOST`가 ocr2 tailnet IP인지, `PORT=4177`과 `PALANTIR_DB=$root/palantir.db`에 해당하는 절대경로가 들어 있는지 확인한다. 앱·SH1 runtime 경로를 환경 파일로 덮어쓸 경우 아래 값과 일치시킨다. 구 unit의 drop-in이 있으면 먼저 `systemctl --user cat palantir-console.service`로 확인하고 앱 전용 설정을 환경 파일로 옮긴다.

```bash
set -euo pipefail
systemctl --user disable --now palantir-console.service
app_state=$(systemctl --user show -p ActiveState --value palantir-console.service)
test "$app_state" = inactive
# 기존 SH1 프로세스가 종료된 것을 확인한 뒤 runtime을 이관한다.
if [ -d "$repo/runtime/session-host" ]; then
  test ! -e "$root/run/session-host"
  mv -T "$repo/runtime/session-host" "$root/run/session-host"
fi

tool="$deploy_root/tooling/scripts/deploy/deploy.mjs"
installer="$deploy_root/tooling/scripts/deploy/install-units.mjs"
"$node" "$installer" --env-file "$HOME/.config/palantir/server.env" --dry-run
"$node" "$installer" --env-file "$HOME/.config/palantir/server.env"

umask 077
sed -e "s|@HOME@|$HOME|g" -e "s|@PATH@|$(dirname "$node"):$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin|g" \
  -e "s|@USER@|$USER|g" -e "s|@TMPDIR@|$root/tmp|g" -e "s|@NODE@|$node|g" \
  -e "s|@SH1_ROOT@|$sh1_checkout|g" -e "s|@RUNTIME_DIR@|$root/run/session-host|g" \
  "$deploy_root/tooling/deploy/systemd/palantir-session-host.service.in" > "$units/palantir-session-host.service"
systemctl --user daemon-reload
loginctl enable-linger "$USER"
linger=$(loginctl show-user "$USER" -p Linger --value)
test "$linger" = yes
systemctl --user enable --now palantir-session-host.service
systemctl --user is-active --quiet palantir-session-host.service
for unit in palantir-console.socket palantir-console.service; do
  state=$(systemctl --user show -p ActiveState --value "$unit")
  test "$state" = inactive
done
test ! -e "$root/current"
test ! -L "$root/current"
"$node" "$tool" maintenance "$sha" --foreground
test -L "$root/current"
test -d "$root/current"
active_release=$(readlink -f "$root/current")
test "$active_release" = "$root/releases/$sha"
systemctl --user is-active --quiet palantir-console.socket
systemctl --user is-active --quiet palantir-console.service
app_pid=$(systemctl --user show -p MainPID --value palantir-console.service)
sh1_pid=$(systemctl --user show -p MainPID --value palantir-session-host.service)
test "$app_pid" -gt 0
test "$sh1_pid" -gt 0
app_group=$(systemctl --user show -p ControlGroup --value palantir-console.service)
sh1_group=$(systemctl --user show -p ControlGroup --value palantir-session-host.service)
test -n "$app_group"
test -n "$sh1_group"
test "$app_group" != "$sh1_group"
"$node" "$tool" status | "$node" -e '
const { control } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (control?.gitShaFull !== process.argv[1] || control.state !== "accepting" || !control.ready) process.exitCode = 1;
' "$sha"
systemctl --user enable palantir-console.socket
```

소켓은 도구가 후보 `current`를 만든 뒤에 기동한다. 위 검사를 모두 통과한 뒤에만 부팅 시 소켓이 시작되도록 등록한다. tailnet 클라이언트에서 공개 health의 동일 SHA·boot ID와 `listenMode=socket`을 확인한다.

**구 unit 복원.** 첫 전환이 작업 접수를 열기 전에 실패한 경우에만 사용한다. intent가 남아 있으면 `"$node" "$tool" status`로 상태를 확인한다. DB 복원이 필요하면 위 [수동 복구](#중단된-배포-수동-복구) 절차를 실행한다. migration 단계까지 진행했다면 복원 완료와 보관된 intent 사본을 먼저 확인한다. `current` 또는 intent가 남아 있거나 앱이 이미 accepting이면 여기서 멈추고 유지보수로 후속 조치를 계획한다. 아래 입력에는 앞서 출력한 구 unit 사본 디렉터리를 넣는다.

```bash
set -euo pipefail
repo="$HOME/palantir-console"
root="$HOME/.local/share/palantir"
units="$HOME/.config/systemd/user"
read -r old_units
test ! -e "$root/current"
test ! -L "$root/current"
test ! -e "$root/deploy/intent.json"
test -f "$old_units/palantir-console.service"
test -f "$old_units/server.env"
legacy_sha=$(cat "$old_units/legacy.sha")
checked_out=$(git -C "$repo" rev-parse HEAD)
test "$checked_out" = "$legacy_sha"
for unit in palantir-console.socket palantir-session-host.service; do
  load_state=$(systemctl --user show -p LoadState --value "$unit")
  if [ "$load_state" != not-found ]; then
    systemctl --user disable --now "$unit"
    state=$(systemctl --user show -p ActiveState --value "$unit")
    test "$state" = inactive
  fi
done
systemctl --user stop palantir-console.service
app_state=$(systemctl --user show -p ActiveState --value palantir-console.service)
test "$app_state" = inactive
if [ -d "$root/run/session-host" ]; then
  test ! -e "$repo/runtime/session-host"
  install -d -m 700 "$repo/runtime"
  mv -T "$root/run/session-host" "$repo/runtime/session-host"
fi
for unit in palantir-console.socket palantir-session-host.service; do
  if [ -f "$units/$unit" ]; then
    test ! -e "$old_units/$unit.cutover"
    mv "$units/$unit" "$old_units/$unit.cutover"
  fi
done
cp -p "$old_units/server.env" "$HOME/.config/palantir/server.env"
cp -p "$old_units/palantir-console.service" "$units/palantir-console.service"
systemctl --user daemon-reload
systemctl --user enable --now palantir-console.service
systemctl --user is-active --quiet palantir-console.service
```

구 unit이 direct 모드로 기동했는지와 앞서 운영하던 SHA를 tailnet 클라이언트에서 확인한다.

### 비상 수동 갱신

구 direct unit으로 복구한 상태에서 배포 도구를 쓸 수 없는 경우의 비상 절차다. 서비스 중단을 공지하고 활성 작업이 끝났는지 확인한 뒤 Bash에서 실행한다.

```bash
set -euo pipefail
umask 077
cd "$HOME/palantir-console"
root="$HOME/.local/share/palantir"
db="$root/palantir.db"
command -v sqlite3 >/dev/null
test -f "$db"
git fetch -q origin
read -r SHA
git log --oneline -1 "$SHA"
systemctl --user stop palantir-console.service
state=$(systemctl --user show -p ActiveState --value palantir-console.service)
test "$state" = inactive
install -d -m 700 "$root/deploy-backups"
backup_dir=$(mktemp -d "$root/deploy-backups/manual.XXXXXX")
backup="$backup_dir/palantir.sqlite"
sqlite3 -readonly "$db" ".backup \"$backup\""
integrity=$(sqlite3 -readonly "$backup" 'PRAGMA integrity_check;')
test "$integrity" = ok
printf '%s\n' "$backup"
git checkout -q "$SHA"
PATH=/home/ocrusr/.local/opt/node/v22.23.4/bin:$PATH \
NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
  npm ci --omit=dev --no-audit --no-fund
systemctl --user start palantir-console.service
```

사내 CA는 `npm ci`에만 전달한다. 네이티브 SQLite 모듈의 ABI를 맞추기 위해 unit과 같은 Node를 쓴다. tailnet 클라이언트에서 `/api/health`의 SHA를 확인한다.

## 다른 서버 추가
매니저의 **기기 등록·관리**에서 SSH 기기를 등록한다. ocr2에서 그 계정으로 비대화형 SSH 접속이 가능하고 원격에서 Node를 실행할 수 있어야 한다. 매니저로 돌아와 기기를 선택한 뒤 **새로 만들기**를 누르면 해당 계정의 기존 Claude·Codex 기록을 수집한다. [기기 등록과 기존 기록 연결](runbook-i0a-session-snapshot.md)

작업 위임에는 실행 기기와 연결된 프로젝트 폴더가 필요하다. 원격 Codex는 해당 계정의 CLI를 사용하고, 원격 Claude 관리 세션은 일치하는 릴리스의 브리지와 `PALANTIR_MANAGER_PEERS` 설정이 필요하다. [위임 설정](../README.ko.md#매니저에서-기기별-작업-맡기기)

## 철수
`systemctl --user disable --now palantir-console.socket palantir-console.service palantir-session-host.service` (데이터는 남는다).

## 알려진 한계
- **Mac 세션은 수집하지 않는다**(2026-10-14 사용자 결정).
- 세션 비서는 ocr2 의 Claude CLI 로그인으로 돈다(Palantir 는 자격 값을 읽지 않는다 — S1-pre 이후).
- 관리형 세션 호스트는 Linux x86_64 glibc도 지원한다. 세션을 생성할 때 대상 기기의 CLI·인증·폴더 권한을 확인한다.

## 배포 기록
- 2026-11-18 codev2 → ocr2 이전, 운영 rev `d099635`(codev2 와 같음). DB·관측 스냅샷·세션 허브 기록을 함께 옮겼고 관측 대상은 codev2 local 하나 → ocr1(ssh)·ocr2(local). 확인: `/api/health` 가 `gitSha d099635`·`sessionHubActive true`.
- 2026-12-01 기능 버전 `8d350d6` 배포. 운영 DB·환경 설정의 전환 전 사본은 `~/.local/share/palantir/deploy-backups/20261201T051435Z-d099635/`에 보관했다. DB 무결성, 세션 허브, 작업 위임 API, ocr1·ocr2의 신규 수집과 스냅샷 상세 조회를 확인했다. 배포 당시 등록된 위임용 프로젝트는 0개였고 codev2의 11월 18일 기록은 보존돼 있었다.
- 2026-12-02 무중단 배포 구조로 첫 전환, 운영 rev `7004dbc`(#625~#629). 런북 "첫 전환(1회)" 그대로 진행했다: 구 unit·`server.env` 사본 `~/.local/share/palantir/deploy/old-units.iXBCXV/`, SH1 고정 checkout `~/.local/share/palantir/sh1-7004dbc…`, `maintenance` 로 migration 101 적용(백업 `deploy/maintenance-c1c2a716-….sqlite`). 구 서비스 정지부터 새 버전 접수 개방까지 약 15.6초 중단. 앱과 SH1 이 서로 다른 cgroup(`app.slice/palantir-console.service`, `app.slice/palantir-session-host.service`)인 것과 공개 health `listenMode=socket`·같은 SHA·boot ID 를 확인했다. 이어서 `server.env` 에 `PALANTIR_OPERATOR_SCHEDULER=0` 을 추가(사본 `deploy/server.env.before-scheduler-off-*`)하고 앱만 재시작 → `deploy.mjs admit` 으로 접수 개방. 배포 도구 checkout(`deploy/tooling`)은 `npm ci` 없이 동작한다(내장 SQLite 사용, migration 검사는 후보 릴리스의 모듈을 쓴다).
- 2026-12-02 #631 Linux 프로세스 신원 수정 반영: 앱 무중단 배포 `0d33521`(health 7,568 요청 오류 0, 공백 0.9s) + SH1 고정 checkout 을 `sh1-0d33521…` 로 바꿔 SH1 unit 재시작(활성 세션 0 확인 후, 이전 checkout·unit 사본 보존). 이어 `PALANTIR_MANAGER_WORK=0` 으로 바꿔 앱만 재시작 → `admit`(사본 `deploy/server.env.before-manager-work-off-*`). 위임 API 404·`내 세션` 200 확인.
- 2026-12-02 #632(매니저 작업 초안 전용·사람 승인 기록·클릭재킹 방지) 반영: migration 102 가 있어 정기 배포는 `migration_plan_not_empty` 로 거부됐고 `maintenance` 로 `7651c57` 배포(백업 `deploy/maintenance-568b8423-….sqlite`). 소켓까지 정지하는 구간 13.4초 동안 health 요청 1,687 중 31 실패(거부 25·리셋 6) — 유지보수 배포의 예상된 짧은 중단. SH1 미재시작, `X-Frame-Options: DENY`·`frame-ancestors 'none'` 와 `manager_work_approvals`·`manager_work_decisions` 테이블 확인.
