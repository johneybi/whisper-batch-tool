# SOROK

영상·음성 파일 여러 개를 원하는 로컬 모델(Whisper, Cohere Nano ONNX CUDA 등)로 한 번에 전사하고, 유튜브 라이브나 Windows 앱 소리도 실시간으로 받아적는 데스크톱 앱입니다. 전사한 내용은 자막·텍스트로 저장하는 데서 끝나지 않고, MCP 서버나 개인화 모듈을 통해 AI와 내 워크플로로 바로 넘길 수 있습니다.

Electron·React UI 아래에 Rust 전사 엔진, Windows WASAPI 앱 오디오 캡처, 유튜브 라이브 수집기를 묶어 외부 서버 없이 내 PC에서 끝까지 처리합니다. 기본 앱은 수집·전사·저장까지만 맡고, 요약·노트 정리 같은 후속 작업은 권한 승인을 거친 MCP와 사용자 개인화 모듈로 분리했습니다.

[설치 안내](docs/CORE_INSTALL.md) · [실시간 전사 MCP](services/transcript-mcp/README.md) · [개인화 모듈 가이드](docs/PERSONALIZATION.md) · [배포 방식](docs/DISTRIBUTION.md)

![SOROK 파일 일괄 전사 화면](docs/images/file-workspace.png)

## 전체 흐름과 구조

```text
영상·음성 파일 / 유튜브 라이브 / Windows 앱 오디오
  → 로컬 전사 (Rust 엔진 · Whisper / Cohere Nano CUDA)
  → 텍스트·자막 저장 (TXT · SRT · VTT · JSON · TSV)
  → AI 연동 (transcript-mcp) · 사용자 개인화 모듈
```

파일 일괄 전사와 실시간 방송·앱 오디오 전사를 한 앱 안에서 다루되, 작업 대기열·예약·중단 복구 흐름을 각각 분리해 관리합니다. 전사 엔진, WASAPI 오디오 캡처, 유튜브 수집기는 독립된 Rust 크레이트로 나눠 Electron UI와 로컬 API로 연결했습니다.

## 어떤 작업에 쓰나요?

### 여러 영상·음성 파일을 원하는 모델로 일괄 전사
회의 녹음, 강의 영상, 음성 메모를 파일이나 폴더째로 넣으면 대기열에 쌓아 차례대로 전사합니다. 작업 성격에 맞춰 프리셋(빠른 전사·균형·정확도 우선·영어 번역)과 로컬 모델(Whisper, Cohere Nano ONNX CUDA)을 골라 쓸 수 있고, 결과는 TXT·SRT·VTT·JSON·TSV로 저장합니다.

### 라이브 방송과 Windows 앱 오디오 실시간 전사
유튜브 라이브나 일반 영상 URL을 넣으면 실시간으로 받아적고, 방송 시작 시각 예약이나 중간에 끊겼을 때 복구도 지원합니다. 공개 채팅을 함께 가져와 전사 시간 축에 맞춰 볼 수도 있고, 채널을 등록해 두면 새 방송을 감지해 자동으로 전사를 시작합니다.

브라우저나 화상회의 앱처럼 Windows에서 재생되는 특정 앱의 오디오만 WASAPI로 따로 잡아 전사하고, 필요하면 선택한 창 화면도 함께 녹화할 수 있습니다.

![SOROK 채널 자동 전사 화면](docs/images/channel-automation.png)

## 전사 결과를 AI와 내 워크플로로 연결하기

### 실시간 전사 MCP (`services/transcript-mcp/`)
라이브 전사문을 웹 ChatGPT·Gemini 커넥터에서 바로 읽을 수 있는 독립 MCP 서버를 제공합니다. 매번 전체 전사문을 다시 불러오지 않고 `next_cursor`와 `transcript.updated` 이벤트로 새로 쌓인 구간만 이어서 분석할 수 있습니다.

외부 커넥터에는 방송 목록과 전사 본문 조회만 열어 두고, 로컬 파일 경로·관리 토큰·API 키·전사 시작/중지 API는 노출하지 않습니다. 자세한 연결 방법은 [실시간 전사 MCP 가이드](services/transcript-mcp/README.md)에 정리되어 있습니다.

### 권한 승인 기반 개인화 모듈 (`services/personalizations/`)
전사 결과를 로컬 Markdown 노트로 정리하거나 각자 원하는 후처리를 붙이고 싶을 때, 코어 앱을 수정하지 않고 별도 모듈로 확장할 수 있습니다. 각 모듈은 `personalization.json`에 필요한 최소 권한(예: `transcripts.public.read`)을 선언하고, 사용자가 앱 설정에서 권한을 확인해 직접 활성화해야만 실행됩니다.

스타터 예제와 함께 [개인화 모듈 개발 가이드](docs/PERSONALIZATION.md)를 제공하므로, Codex나 Claude 같은 코딩 에이전트로 본인 워크플로에 맞는 모듈을 바로 만들어 붙일 수 있습니다.

## 설치 및 실행

Windows x64 환경에서 Node.js 22.12+, Rust 도구체인, Visual Studio C++ 빌드 도구, FFmpeg가 필요합니다. CUDA 추론을 쓰려면 호환 NVIDIA 드라이버를 준비합니다.

```powershell
.\run_electron.bat -Install
```

처음 실행할 때 네이티브 라이브러리와 모델을 내려받아 빌드합니다. 설치가 끝나면 아래 명령으로 앱을 엽니다.

```powershell
.\run_electron.bat
```

설치 상태 확인은 `.\run_electron.bat -Check`로 할 수 있습니다. 자세한 절차는 [설치 안내](docs/CORE_INSTALL.md)를 참고해 주세요.

## 저장소 구성

| 경로 | 역할 |
| --- | --- |
| [`desktop/`](desktop/) | Electron · React 데스크톱 UI |
| [`services/native-engine/`](services/native-engine/) | Rust 전사 엔진, 저장소 및 로컬 HTTP API |
| [`services/native-capture/`](services/native-capture/) | Windows 앱별 WASAPI 오디오 캡처 |
| [`services/native-youtube/`](services/native-youtube/) | 유튜브 메타데이터 및 스트림 수집 |
| [`services/transcript-mcp/`](services/transcript-mcp/) | ChatGPT·Gemini 커넥터용 실시간 전사 MCP 서버 |
| [`services/personalizations/`](services/personalizations/) | 사용자 개인화 모듈 연결 영역 |
| [`services/websub-ingress/`](services/websub-ingress/) | 선택형 WebSub 콜백 수신 구성 |

## 테스트

Electron 보안·IPC, UI, Rust 엔진·캡처·유튜브 모듈 테스트는 [Core desktop CI](.github/workflows/desktop-ci.yml)에서 자동으로 실행합니다.

```powershell
npm --prefix desktop run test:security
npm --prefix desktop run test:ui
npm --prefix desktop run build
cargo test --locked --manifest-path services/native-engine/Cargo.toml
cargo test --locked --manifest-path services/native-capture/Cargo.toml
cargo test --locked --manifest-path services/native-youtube/Cargo.toml
```

## 참고

- 저장소 이름(`whisper-batch-tool`)은 초기 Python 배치 도구 시절 이름 그대로입니다. 예전 버전 설치 파일은 [Releases](https://github.com/johneybi/whisper-batch-tool/releases)에 남아 있습니다.
- 위 스크린샷에 들어간 파일, 채널, 전사문은 예시 데이터입니다.
- 현재는 Windows 소스 기반 설치를 지원하며, 단일 Electron 설치 프로그램은 개발 중입니다.

## 라이선스

이 프로젝트는 [GNU AGPL-3.0](LICENSE) 라이선스를 따릅니다. 포함된 Pretendard 폰트([OFL-1.1](desktop/public/Pretendard-LICENSE))와 설치 시 별도로 준비하는 FFmpeg·추론 모델은 각자의 라이선스를 따릅니다.
