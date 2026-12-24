# SOROK

**Local-first transcription workspace for Windows**

오디오·비디오 파일, YouTube 공개 방송과 Windows 앱 오디오를 수집해 로컬에서 전사합니다. 전사 설정과 작업 대기열, 실시간 세션과 결과 활용을 하나의 데스크톱 제품으로 구성했습니다.

[설치 안내](docs/CORE_INSTALL.md) · [개인화 API](docs/PERSONALIZATION.md) · [코어 배포 범위](docs/DISTRIBUTION.md)

![SOROK 파일 전사 화면의 프리셋, 모델, 출력 포맷, 파일 대기열과 결과 미리보기](docs/images/file-workspace.png)

*공개 렌더러에서 합성 파일 2건으로 작업 대기열과 TXT·SRT 결과 미리보기를 재현한 화면입니다. 파일, 결과 텍스트, 엔진·장치 상태는 UI 검수용 합성 데이터입니다.*

## 제품 설계와 구현

- **작업 흐름** — 파일 일괄 전사와 실시간 전사의 입력 조건을 구분하고 작업 대기열·예약·세션 상태를 전달합니다.
- **로컬 실행 구조** — Electron·React UI와 Rust 전사 엔진, WASAPI 앱 오디오 캡처를 연결했습니다.
- **개인화 경계** — 명시적인 권한 승인을 거친 사용자 모듈을 통해 전사 결과를 각자의 워크플로에 활용할 수 있게 구성했습니다.

![SOROK 채널 자동 전사 화면. 합성 채널 등록과 방송 예정 및 전사 중 상태](docs/images/channel-automation.png)

*채널 자동 전사 UI 검수 — 합성 채널과 방송 fixture를 사용한 화면입니다. 실제 방송 전사 결과나 자격 증명은 포함하지 않습니다.*

## 주요 기능

- 파일 및 폴더 일괄 전사, 큐·취소·진행률, TXT/SRT/VTT/JSON/TSV 저장
- YouTube 공개 방송 및 영상 전사, 시작 시각 예약, 중단 복구
- Windows 앱별 오디오 캡처와 선택한 창의 영상 녹화
- Cohere Nano ONNX CUDA 및 네이티브 Whisper 추론
- 공개 채팅 가져오기 및 시간 보정
- 명시적인 권한 승인을 사용하는 로컬 개인화 API와 사용자 제작 모듈

## 설치

Windows x64에서 Node.js 22.12+, Rust 도구체인, Visual Studio C++ 빌드 도구 및 FFmpeg를 준비합니다. CUDA에는 호환 NVIDIA 드라이버가 필요합니다.

```powershell
.\run_electron.bat -Install
```

초기 설치는 네이티브 라이브러리와 모델을 다운로드하고 빌드합니다. 이후 `run_electron.bat`를 실행합니다.

[설치 안내](docs/CORE_INSTALL.md) · [개인화 API](docs/PERSONALIZATION.md) · [배포 방식](docs/DISTRIBUTION.md)

## 저장소 구조

| 디렉터리 | 역할 |
| --- | --- |
| `desktop/` | Electron / React 사용자 인터페이스 |
| `services/native-engine/` | Rust 전사 엔진, 저장 및 HTTP API |
| `services/native-capture/` | Windows 앱별 WASAPI 오디오 캡처 |
| `services/native-youtube/` | YouTube 메타데이터 및 스트림 수집 |
| `services/native-common/` | 공통 네이티브 자료형과 도우미 |
| `services/personalizations/` | 사용자 별도 모듈 연결 영역 |
| `services/websub-ingress/` | 선택형 콜백 전용 HTTPS 수신 구성 |
| `services/transcript-mcp/` | 선택형 전사 조회 MCP |

기본 설치와 패키지는 개인화 모듈, 사용자 데이터 및 자격 증명을 포함하지 않습니다. 이전 배치 도구의 설치 파일은 [이전 버전 릴리스](https://github.com/johneybi/whisper-batch-tool/releases)에서 확인할 수 있습니다.

## 검증과 현재 배포

보안·IPC 테스트 149개, UI 테스트 30개와 데스크톱 렌더러 빌드, 격리 UI 스모크가 통과했습니다. [Core 일반화 PR #12](https://github.com/johneybi/whisper-batch-tool/pull/12) 및 [데스크톱 CI](https://github.com/johneybi/whisper-batch-tool/actions/workflows/desktop-ci.yml)에서 검증 범위를 확인할 수 있습니다.

Windows 소스 기반 설치와 모듈별 별도 배포를 지원합니다. Electron 설치 프로그램 구축과 외부 실방송 조건별 추가 검증은 후속 작업입니다.
