# 독립 주 사용 실행

이미 Rust 엔진과 모델을 준비하고 `npm run build`를 실행했다면, 저장소 루트의 `run_primary_worktree.bat`로 독립 사용자 프로필과 데이터 경로를 사용하는 주 사용 앱을 열 수 있습니다.

```powershell
.\run_primary_worktree.bat -Check
```

워크트리 내부 `.native-build/desktop-profile/Whisper Studio`에 프로필을 저장하고 `services/live-engine/data`에 녹화, 전사, DB 및 모델을 저장합니다. 앱이 전용 로컬 포트를 선택합니다. 기존 운영 데이터를 이동할 때는 활성 프로세스를 먼저 정상 종료한 후 파일·DB 경로 및 자격 증명의 호환성을 확인하십시오.
