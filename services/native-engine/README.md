# Rust 전사 엔진 (Windows x64)

Electron 데스크톱은 파일 전사와 라이브 수집에 `transcription-engine.exe`를 사용한다. 엔진은 SQLite에 실행 상태와 복구 체크포인트를 저장하고 기존 HTTP/SSE 및 JSON-line IPC 계약을 제공한다.

## 설치와 실행

Node.js 22.12 이상, npm, FFmpeg, Windows용 Rust 도구체인 및 NVIDIA CUDA 호환 드라이버를 준비한다. SQLite import library 생성에는 워크트리 GNU 도구체인 또는 Visual Studio Developer PowerShell이 필요하다.

저장소 루트에서 실행한다.

```powershell
.\services\native-engine\prepare-runtime.ps1
.\services\native-capture\build.ps1
.\services\native-youtube\build.ps1
.\services\native-engine\build.ps1
npm.cmd --prefix desktop ci
npm.cmd --prefix desktop run build
.\services\native-capture\run-worktree.ps1
```

이미 준비된 워크트리는 마지막 명령으로 실행할 수 있다. 이 실행기는 독립 사용자 프로필, 로컬 임시 포트 및 워크트리 데이터 경로를 사용한다. 일반 실행의 환경 점검은 `run_electron.bat -Check`이며, `run_electron.bat -Install`로 초기 빌드와 npm 설치를 진행할 수도 있다.

## 엔진과 저장

- Cohere Nano는 `ort`로 CUDA ONNX encoder/decoder를 실행한다. VAD, PCM 전처리, 토큰 생성 및 decoder cache를 Rust에서 처리하며, 라이브 엔진에서 모델 세션을 재사용한다.
- Whisper는 네이티브 whisper.cpp 실행 파일과 GGML 모델을 사용한다. 파일 전사의 모델·언어·CPU/CUDA 선택, 진행률, 취소 및 TXT/SRT/VTT/JSON/TSV 출력을 지원한다. 라이브 Whisper는 청크별로 모델을 로드한다.
- Windows 앱 입력에는 프로세스별 WASAPI 캡처를 사용한다. YouTube는 Rust 추출기가 제공하는 HLS·DASH·미디어 URL을 FFmpeg로 읽는다. 예약 방송 확인도 같은 실행 파일을 사용한다. 공개 채팅 가져오기와 창 영상 녹화는 [앱 캡처 안내](../native-capture/README.md)를 참고한다.
- 실행 DB 및 모델 경로는 `services/live-engine/data/`에 둔다. 네이티브 DLL과 외부 실행 파일은 `services/native-engine/runtime/`에 설치한다.
- 원본 전사는 인식된 모든 문장을 보존한다. 분야별 어휘는 승인된 개인화 프로필에서 공급되며, 분석용 문장 제외와 업무 판정은 개인화 모듈 안에서 수행한다.

## 의존성 및 검증 범위

파일·라이브 전사, 예약 및 YouTube 수집은 Python 설치 또는 가상 환경 없이 실행된다. Rust YouTube 추출기는 MIT 라이선스 `innertube-rs`와 내장 QuickJS를 사용한다. 업무별 기능은 [개인화 모듈](../../docs/PERSONALIZATION.md)로 별도 연결한다. 기본 엔진 빌드와 소스 배포에는 개인화 실행 파일이나 업무별 모델이 포함되지 않는다. 격리 개발 실행기는 모듈 자동 실행을 끈다. 개발 저장소의 기존 Python 소스는 이전 운영 호환 및 기능 대조용으로 남겨 두었다.

이 워크트리에서 CUDA Nano 한국어 전사, Whisper 파일 출력 5종, Windows 앱 오디오·영상 녹화, 공개 채팅 필터, SQLite 체크포인트, 공개 YouTube 일반 영상의 짧은 오디오 수집을 확인했다. 실제 Zoom 회의와 WebSub 외부 콜백은 미검증이다.
