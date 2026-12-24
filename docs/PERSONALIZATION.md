# 개인화 기능 개발 가이드

범용 전사 앱은 오디오 수집·전사·저장과, 사용자가 자신의 업무에 맞게 제작한 개인화 모듈의 연결 환경을 제공한다. Codex 또는 Claude 같은 외부 코딩 에이전트에게 이 문서와 [스타터 예제](personalization-starter/)를 제공하면 된다. 기본 제품은 개인화 모듈이 없는 상태로 설치된다.

## 빠른 시작

1. 앱의 **설정 → 개인화 기능 → 모듈 폴더 열기**를 선택한다.
2. 이 저장소의 `docs/personalization-starter` 파일을 `services/personalizations/my-personalization` 디렉터리에 복사한다.
3. Codex 또는 Claude에서 다음과 같이 필요한 로직을 요청한다.

   > 이 폴더의 personalization.json 및 client.cjs 계약을 유지하면서 완료된 회의의 전사에서 결정 사항과 후속 작업을 추출하여 .state/notes에 저장하는 기능을 만들어 줘. 필요한 최소 API 권한만 선언하고 자격 증명은 직접 입력받도록 해 줘.

4. 앱 설정에서 모듈을 확인하고 요청된 요청 권한을 검토한 뒤 활성화한다. 기존 모듈의 요청 권한을 바꾸면 다시 활성화해야 한다.

개인화 모듈 디렉터리는 기본 Git 제외 영역이다. 각 사용자가 별도 저장소로 원하는 코드를 관리할 수 있다. 스타터는 공개 방송의 완료 전사를 로컬 Markdown에 저장하는 작은 예제이며, 자신의 워크플로로 변경할 수 있다.

별도로 받은 모듈 ZIP은 모듈 폴더에 직접 압축을 푼다. `services/personalizations/<id>/personalization.json` 경로를 확인하면 된다. 사전 빌드된 모듈은 설치 완료로 표시되며, 소스 모듈은 manifest의 설치 스크립트를 사용할 수 있다.

## 모듈 manifest

각 디렉터리에 `personalization.json`을 둔다. 최소 예시는 다음과 같다.

```json
{
  "version": 1,
  "apiVersion": 1,
  "id": "my-personalization",
  "displayName": "나만의 전사 노트",
  "description": "전사 결과를 로컬 노트로 저장합니다.",
  "entrypoint": { "type": "node", "path": "index.cjs" },
  "arguments": [],
  "permissions": ["transcripts.public.read"],
  "stateDirectory": ".state",
  "requiredFiles": ["client.cjs"],
  "guide": "README.md"
}
```

- `id`는 하위 디렉터리명과 일치하는 소문자 영숫자·하이픈 1~64자다. 이미 등록된 모듈의 식별자와 중복되지 않도록 한다.
- `entrypoint.type`은 `node` 또는 `executable`이다. Node는 앱의 Node 런타임으로 스크립트를 실행한다. 실행 파일 형식은 명시적 상대 경로를 사용한다.
- `arguments`는 문자열 목록이다. `requiredFiles`에 필요한 파일 경로를 기록한다. 실행 파일과 필수 파일은 모듈 디렉터리 내부에 둔다.
- `stateDirectory`는 기본값은 모듈 내부의 `.state`다. 기존 상태를 재사용하는 경우 앱 설치 루트 안의 상대 경로도 지정할 수 있다. 선택적으로 그 아래 `configurationFile`을 지정할 수 있다.
- 빌드가 필요한 Windows 모듈은 `installSteps`에 `[{"label":"빌드","script":"build.ps1"}]`처럼 모듈 내 설치 스크립트를 선언한다. 준비된 스크립트 모듈을 복사하면 별도 빌드가 필요 없다.
- `guide`는 사용자가 UI에서 열 수 있는 모듈 내부 안내 문서다.
- `asrProfile`은 선택적인 Whisper 용어 프로필의 모듈 내부 상대 경로다. 설치·권한 승인·활성화 상태와 입력 조건을 만족하는 프로필만 적용된다.

모듈은 사용자의 명시적 활성화 뒤에만 시작한다. 기존 설치 위치인 `services/extensions/<id>`에서도 `personalization.json`을 발견한다. 격리 개발 실행에서는 저장된 개인화의 자동 시작을 중지하되 현재 세션에서 사용자가 직접 활성화한 개인화는 실행한다. 외부 발송을 포함하는 모듈은 선택적으로 `manualInIsolated: false`를 선언해 격리 모드의 수동 시작도 차단할 수 있다. 중지 시 접근 권한을 철회하고 관리 중인 프로세스에 종료를 요청한다. 모듈은 외부 프로그램이며 OS 사용자 권한으로 실행된다. 이 API의 권한 범위는 API를 통한 전사 데이터 제공 범위이며 OS 수준 샌드박스를 의미하지 않는다.

용어 프로필은 `{"version":1,"channel_ids":["등록할 채널 ID"],"terms":["전문 용어"],"include_configured_names":false}` 형태로 제공한다. `channel_ids`를 생략하면 공개 입력에 적용할 수 있으며, 개인 앱 입력에는 적용하지 않는다. `asr-quality.json`에서 용어 힌트가 명시적으로 활성화된 경우에만 사용한다. 분야별 용어, 분석용 문장 제외 및 업무 판정 규칙은 각 모듈에서 관리한다. 범용 엔진의 전사 본문은 인식한 문장을 보존하며, 개인화 모듈은 API에서 읽은 내용으로 별도의 분석 결과를 생성한다.

## 로컬 API v1

앱이 모듈을 실행할 때 환경 변수 `PERSONALIZATION_API_TOKEN`과 `PERSONALIZATION_ENDPOINT_FILE`을 전달한다. endpoint 파일에서 `runtime=rust`  및 `port`를 확인하고 `http://127.0.0.1:<port>/api/personalization/v1`에 요청한다. 엔진 재시작으로 포트가 바뀔 수 있어 재연결 시 파일을 다시 읽는다. 인증 헤더는 `Authorization: Bearer <token>`이다. 토큰은 앱에서 생성한 모듈 실행 권한이며 실제 AI API 키가 아니다.

| 메서드 및 경로 | 결과 | 권한 |
| --- | --- | --- |
| `/` 또는 기본 경로 | API 버전, 인스턴스 및 승인 권한 | 인증된 모듈 |
| `/runs?offset=0&limit=100` | 전사 실행 메타데이터 | 공개 또는 개인 전사 읽기 |
| `/runs/{id}` | 개별 실행 메타데이터 | 해당 입력 읽기 |
| `/runs/{id}/transcript?offset=0&limit=20000` | 시간 표시 전사 본문 | 해당 입력 읽기 |
| `GET /automatic-runs` | 자동 전사 방송과 실행 ID, 채널 ID 연결 | 공개 전사 읽기 |
| `GET /runs/{id}/audio-clips` | 아직 보존 중인 원음의 ID, 구간, 만료 시간, SHA-256 | 해당 입력 읽기 및 원음 읽기 |
| `GET /runs/{id}/audio-clips/{clip_id}` | WAV 바이트 | 해당 입력 읽기 및 원음 읽기 |
| `POST /runs/{id}/audio-reviews` | 원음 재전사 요청 또는 이용 불가 상태 | 해당 입력 읽기 및 원음 재전사 요청 |
| `GET /runs/{id}/audio-reviews/{request_id}` | 자신의 재전사 결과 또는 대기 상태 | 해당 입력 읽기 및 원음 재전사 요청 |
| `/runs/{id}/public-chat?offset=0&limit=100` | 명시적으로 공개된 가져온 채팅 | 개인 전사 및 공개 채팅 읽기 |
| `/files?offset=0&limit=100` | API 적용 후 성공적으로 저장된 파일 전사 목록 | 파일 전사 읽기 |
| `/files/{id}/transcript` | 저장된 전사 내용 | 파일 전사 읽기 |
| `/events` | SSE 초기 실행 목록 및 실행 변경 메타데이터 | 공개 또는 개인 전사 읽기 |

지원되는 권한 문자열은 `transcripts.public.read`, `transcripts.private.read`, `transcripts.files.read`, `chat.public.read`, `audio.retained.read`, `audio.review.request`이다. 개인 앱·회의와 파일 전사는 해당 읽기 권한을 선언하고 사용자가 승인해야 한다. 공개 채팅은 개인 전사와 공개 채팅 양쪽 권한이 필요하며, 기존 공개 채팅 가져오기 규칙에 따르는 데이터만 반환한다.

목록 응답에는 `items,total,offset,next_offset`이 포함되며, 최대 500건씩 조회한다. 전사 응답에는 `id,revision,format,text,total_chars,offset,next_offset`이 포함된다. 라이브 전사 페이지는 동일한 시점의 실행 메타데이터 `run`도 포함한다. `offset`과 `limit`는 유니코드 문자 수 기준이며 한 요청의 최대 본문은 100,000자다. 다음 페이지를 읽을 때 첫 페이지의 `revision`을 쿼리에 포함한다. 원문이 수정되었다면 HTTP 409가 반환되므로 처음부터 다시 읽는다.

파일 전사는 새 파일 출력의 경로와 해시를 내부 목록에 기록하며 원문을 복제하지 않는다. JSON 또는 TXT 결과가 있으면 전사 본문을 반환하고, 자막·TSV만 저장했다면 해당 형식으로 반환한다. 파일이 이동·변경되거나 최대 32MiB를 넘으면 읽기가 보류된다. 기존에 저장했던 파일은 필요한 경우 모듈에서 사용자가 직접 지정한 경로를 읽거나 다시 전사할 수 있다. API는 원본 파일 경로나 임의 파일 열기 기능을 제공하지 않는다.

SSE는 `snapshot` 및 `run` 이름의 이벤트를 제공한다. 초기 스냅샷에는 활성 실행과 최근 완료·중단 실행 최대 100건이 포함되며, 오래된 기록은 목록 API로 조회한다. 본문은 이벤트에 포함하지 않고 `/transcript`에서 읽는다. 끊겼을 때 endpoint 파일을 재확인하고 재연결한다. 파일 전사 완료는 파일 목록을 주기적으로 조회할 수 있다.

HTTP 401은 실행 토큰이 없거나 철회된 경우, 403은 요청 범위가 없는 경우, 404는 해당 권한 범위에서 항목이 없는 경우, 409는 전사가 변경되거나 저장 결과가 유효하지 않은 경우다. 이 API는 전사·원음 조회와 제한된 로컬 재전사 요청을 제공한다. 캡처 시작·중지, 환경 설정 수정, Discord 전송, 자격 증명 조회는 제공하지 않는다.

원음은 기존 ASR 품질 설정에서 보존이 활성화되고 만료 전인 경우에만 조회 가능하다. 재전사도 기존 품질 설정의 재확인 활성화가 필요하다. POST 요청 예시는 다음과 같다.

```json
{"request_id":"2b71a802e72e4453b3d252f2b46aa3c2","start":15.0,"end":21.0,"names":[],"deadline":1890000000.0}
```

`request_id`는 모듈이 생성한 32자리 16진수 값, `start/end`는 전사 기준 초 단위, `deadline`은 UNIX 시간(초)이다. 실제 호출 시 업무의 마감 시각을 넣는다. 요청은 최대 12초 구간, 힌트 최대 10개, 요청 후 최대 45초 기한 및 공통 재확인 대기열 한도를 따른다. 응답의 `task`가 null이면 요청할 수 없다. 결과는 `GET /runs/{id}/audio-reviews/{request_id}`의 `result`에서 조회하며 재전사 결과는 해당 모듈의 요청에만 제공된다. 원음의 실제 파일 경로는 반환하지 않는다.

## 실행과 상태

모듈의 현재 디렉터리는 자신의 소스 디렉터리다. 생성 결과, 커서, 중복 방지 키는 `PERSONALIZATION_STATE_DIR`에 저장한다. `PERSONALIZATION_STOP_FILE`을 확인하고 존재하면 새로운 작업을 멈추고 종료한다. 인증 만료 시 API 요청과 외부 작업을 중지한다.

개인화 모듈 자체가 외부 AI나 Discord를 사용하는 경우 사용자가 해당 공급자와 전송 목적지를 선택한다. 해당 키는 자신의 모듈 설정에서 로컬로 보관하고 로그나 일반 전사 데이터에 섞지 않는다. 앱은 다른 모듈의 자격 증명이나 앱 캡처 관리 토큰을 전달하지 않는다.

## 검증

워크트리의 합성 공개 방송과 개인 앱 전사를 대상으로 실제 로컬 API를 실행했다. 스타터 모듈을 활성화해 공개 방송 읽기와 로컬 Markdown 생성, 개인 앱 전사 접근 거절, 전사 revision 페이지, SSE 초기 스냅샷, 비활성화 후 토큰 철회를 확인했다. 파일 전사 인덱스와 원본 경로 비노출은 Rust 단위 테스트에서 확인했다.
