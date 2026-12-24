# Contributing

새 변경은 기존 기본 브랜치를 기준으로 작업 브랜치에서 개발하고 관련 테스트와 문서를 함께 검토합니다. 커밋에는 Conventional Commit 형식을 사용합니다.

Windows 개발 환경에서는 Rust 엔진별 테스트와 다음 데스크톱 검사를 실행합니다.

```powershell
npm --prefix desktop ci
npm --prefix desktop run test:security
npm --prefix desktop run test:ui
npm --prefix desktop run build
cargo test --manifest-path services/native-capture/Cargo.toml --locked
```

Rust 전사 엔진의 SQLite 라이브러리와 Windows 네이티브 준비는 [엔진 안내](services/native-engine/README.md)를 따릅니다. 개인화 모듈, 운영 자료, 모델 캐시, 자격 증명은 사용자 로컬 영역에서 관리합니다. 기본 제품 배포는 [배포 가이드](docs/DISTRIBUTION.md)의 코어 패키지 경계를 따릅니다.
