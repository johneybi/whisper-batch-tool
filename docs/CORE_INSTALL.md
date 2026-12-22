# Windows 기본 제품 설치

이 패키지는 범용 파일·실시간 전사, 녹화, 저장, 예약, 복구와 개인화 API를 설치하는 Windows 소스 배포본입니다. 개인화 모듈은 사용자가 선택해 별도로 추가합니다.

## 설치

Windows x64에서 Node.js 22.12 이상과 npm, FFmpeg, Rust 도구체인, Visual Studio C++ 빌드 도구를 준비합니다. CUDA 추론은 호환 NVIDIA 드라이버가 필요합니다. 첫 설치는 네이티브 라이브러리와 모델을 내려받으므로 인터넷 연결이 필요합니다.

압축을 푼 폴더에서 Developer PowerShell을 열고 실행합니다.

```powershell
.\run_electron.bat -Install
```

설치 후에는 `.\run_electron.bat`로 실행합니다. `.\run_electron.bat -Check`는 엔진 실행 파일과 데스크톱 의존성의 설치 상태를 확인합니다.

## 개인화 모듈 추가

앱의 **설정 → 개인화 기능 → 모듈 폴더 열기**에서 원하는 모듈의 폴더를 추가합니다. 모듈은 자신의 `personalization.json`과 실행 파일 또는 시작 스크립트를 포함합니다. 설정 화면에서 해당 모듈의 권한을 검토하고 활성화합니다.

[개인화 API 개발 가이드](docs/PERSONALIZATION.md)와 [스타터 예제](docs/personalization-starter/)에서 자체 모듈을 만드는 방법을 확인할 수 있습니다.
