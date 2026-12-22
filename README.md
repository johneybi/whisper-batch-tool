# 로컬 전사 데스크톱

이 저장소는 오디오·비디오 파일과 실시간 입력을 수집하고 로컬에서 전사하는 Windows 데스크톱 제품으로 발전했습니다. 기존 저장소 식별자는 유지합니다.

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

[설치 안내](docs/CORE_INSTALL.md) · [개인화 API](docs/PERSONALIZATION.md) · [배포 방식](docs/DISTRIBUTION.md) · [주 사용 워크트리](docs/PRIMARY_WORKTREE.md)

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

기본 설치와 패키지는 개인화 모듈, 사용자 데이터 및 자격 증명을 포함하지 않습니다. 이전 배치 도구는 저장소 이력에서 확인할 수 있습니다.

## 현재 배포

Windows 소스 기반 설치와 모듈별 별도 배포를 지원합니다. Electron 설치 프로그램 구축과 외부 실방송 조건별 추가 검증은 후속 작업입니다.
