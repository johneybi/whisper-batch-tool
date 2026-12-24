# 배포

기본 Windows 소스 패키지는 명시적인 코어 소스 목록으로 생성합니다.

```powershell
.\scripts\package-core-windows.ps1
```

`release/whisper-batch-tool-core-windows-source.zip`을 압축 해제하고 `run_electron.bat -Install`로 설치합니다. 기본 ZIP에는 사용자의 개인화 모듈, 운영 데이터, 모델 캐시, 비밀 값이 포함되지 않습니다. 개인화는 자체 ZIP을 사용하여 앱의 모듈 폴더에 추가합니다.

현재 Electron 단일 설치 프로그램은 개발 중입니다. 기존 릴리스 이력의 PyInstaller 배치 도구와 현재 Windows 소스 배포본의 구성을 구분합니다.
