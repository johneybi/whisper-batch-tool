# Windows 앱 오디오 캡처

Windows 10 빌드 20348 이상 및 Windows 11에서 선택한 앱의 프로세스와 하위 프로세스가 재생하는 오디오를 WASAPI process loopback으로 수집한다. 시스템 전체 루프백에는 연결하지 않는다. Rust에서 48 kHz 스테레오 PCM을 16 kHz 모노 PCM으로 변환하고, 완성된 WAV 청크를 Rust 전사 엔진에 전달한다. 중지 시 마지막 짧은 청크도 확정한다.

## 개발 워크트리에서 실행

PowerShell을 저장소 루트에서 실행한다. 아래 설치 스크립트는 처음 준비하는 워크트리에서만 실행하면 된다.

```powershell
.\services\native-engine\prepare-runtime.ps1
.\services\native-capture\build.ps1
.\services\native-youtube\build.ps1
.\services\native-engine\build.ps1
npm.cmd --prefix desktop ci
npm.cmd --prefix desktop run build
.\services\native-capture\run-worktree.ps1
```

일반적인 Rust 개발 환경에서는 `cargo build --release --locked --manifest-path services/native-capture/Cargo.toml`로도 빌드할 수 있다. 현재 워크트리의 `.native-build`에는 이 개발 작업에 사용한 GNU Rust 도구체인이 있다. 빌드 결과인 `services/native-capture/target/release/app-audio-capture.exe`를 라이브 엔진이 자동으로 찾는다. 별도 빌드 위치는 `WHISPER_APP_CAPTURE_BINARY` 환경 변수로 지정할 수 있다.

개발 실행 설정은 워크트리 내부의 독립 데스크톱 프로필과 빈 로컬 포트를 사용한다. 기존 일반 실행 시의 제품명, 프로필 및 저장 경로는 그대로 사용한다. 파일 및 라이브 엔진 설치와 모델 캐시는 이 워크트리 내부에 존재해야 한다.

Cohere Nano 설치 및 데스크톱 빌드 완료 후 `services/native-capture/run-worktree.ps1`을 실행하면 격리된 테스트 앱이 실시간 전사 화면에서 열린다. 상단의 개발 워크트리 표시로 일반 실행과 구별할 수 있다.

## 사용 방법

1. 실시간 전사 화면에서 **Windows 앱**을 고르고 목록을 갱신한다. Zoom 회의 창 등 실행 중인 앱 창을 선택한다.
2. 실시간 전사, 오디오 저장, 선택한 창 영상 녹화 중 필요한 기능을 선택한다. 창 영상 녹화를 선택하면 앱 오디오도 WAV로 보존하며 종료 시 MKV의 영상과 오디오 트랙을 합친다. 영상 녹화 중에는 대상 창을 열어 둔다.
3. 전사 엔진을 Whisper 또는 Cohere Nano ONNX CUDA로 선택한다. 모델 파일, 런타임이나 CUDA가 준비되지 않으면 이유가 표시된다. 워크트리에서 모델을 설치한 후 엔진을 다시 시작한다. YouTube 즉시 전사와 예약 전사에서도 선택할 수 있다. 기존 채널 자동 전사는 설정된 기본 엔진을 사용한다.
4. **앱 수집 시작** 후 작업을 열면 현재 전사문을 읽을 수 있다. **중지** 시 캡처를 종료하고 남은 청크를 전사한다. 작업 상세의 저장 폴더에서 결과를 열 수 있다.

앱별 작업의 결과는 기존 라이브 지식 디렉터리의 `local-app/<run-id>/` 하위에 저장된다. 선택한 기능에 따라 `transcript.txt`, `recording.wav`, `recording.mkv`, `recording.json`이 생긴다. 영상 결합이 실패하면 개별 영상과 오디오를 보존하고 상태를 표시한다. 전사 실패 시 이미 저장된 오디오와 남은 전사 청크를 보존한다. 앱이 종료되거나 PID가 바뀌면 캡처를 중단하며, 원래 창을 자동으로 다시 선택하는 대신 새 작업에서 입력을 선택한다.

앱별 입력은 방송 채널에 종속된 용어 프로필을 적용하지 않는다. 앱별 기록은 데스크톱 전용 API 권한으로 조회한다. 기존 채널 자동 전사, YouTube 복구와 외부 전사 조회 동작은 별도로 유지한다.

## Zoom 공개 채팅

작업 상세에서 Zoom이 저장한 텍스트 채팅 파일을 가져온다. `HH:MM:SS From 이름 to Everyone: 메시지` 형식의 공개 범위가 명시된 항목을 읽으며 연속 메시지는 들여쓰기 형식으로 인식한다. 상대방을 지정한 메시지 및 수신 범위가 명시되지 않은 항목을 제외한다. 채팅은 `public-chat.json`에 저장되고 녹화 경과 시간에 맞춰 전사문 사이에 표시된다.

녹화 시작 기준과 Zoom 채팅의 기준이 다를 경우 시간 보정값(초)을 입력한다. 예를 들어 녹화가 회의 시작 60초 후에 시작되면 `-60`을 입력한다. 동일한 시간·발신자·내용의 메시지는 중복 저장하지 않는다.

### 승인된 실시간 채팅 어댑터 연결

현재 구현은 공개 이벤트를 수신하는 로컬 엔드포인트까지 제공한다. Zoom SDK 또는 RTMS에 승인된 별도 연동 주체가 필요한 단계다. 데스크톱을 실행하기 전 `WHISPER_LOCAL_CHAT_TOKEN`에 32자 이상의 별도 토큰을 설정하면 진행 중인 앱 작업의 공개 메시지를 다음 API로 제공할 수 있다. 작업 ID는 저장 폴더 이름이다. 이 자격 증명은 전사문 조회 권한을 제공하지 않는다.

```http
POST /api/runs/<run-id>/chat/events
Authorization: Bearer <configured-token>
Content-Type: application/json

{"scope":"everyone","time_seconds":12.5,"sender":"participant","text":"public message"}
```

시간은 캡처 시작부터의 경과 초이며 `scope`는 실제 회의에서 전체 참가자에게 공개된 것으로 확인된 경우에만 `everyone`으로 전달한다. 데스크톱의 작업 화면을 열어 두면 새 공개 메시지가 순차적으로 도착한다.

## 현재 구현 범위

- 창이 있는 Windows 앱 및 그 하위 프로세스의 재생 오디오를 캡처한다. 사용자 자신의 마이크는 입력 대상 앱이 실제로 재생하는 경우에만 포함된다.
- 선택한 창 영상은 FFmpeg gdigrab을 통해 저장한다. 최소화, 보호 콘텐츠, 장시간 녹화 및 실제 Zoom 환경의 영상 동작은 추가 확인이 필요하다. 영상 트랙과 오디오 트랙은 캡처 시작 시각 차이로 동기화하며 프레임 단위 정밀 동기화는 별도 검증 대상이다.
- Rust의 Cohere Nano ONNX CUDA 세션과 whisper.cpp 네이티브 런타임을 사용한다. 동시 입력은 추론을 직렬화하며 Nano 모델은 라이브 세션에서 재사용한다. [Rust 엔진 안내](../native-engine/README.md)
- 모델과 CUDA 사전 점검은 초기 설치 및 런타임 상태를 확인한다. 실제 GPU 그래프 로드는 최초 전사에서 검증된다.
