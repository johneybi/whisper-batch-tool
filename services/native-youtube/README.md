# Rust YouTube 입력

`youtube-source.exe`는 메타데이터 확인과 실제 재생 URL 해석을 제공하는 Rust 실행 파일이다. `innertube-rs`의 MIT 라이선스 코드 및 QuickJS를 사용하며 일반 영상과 공개 라이브에 대한 앱의 필요한 경로를 구현한다.

```powershell
.\services\native-youtube\build.ps1
.\services\native-engine\runtime\youtube-source.exe probe 'https://www.youtube.com/watch?v=jNQXAC9IVRw'
```

`resolve` 명령은 FFmpeg 입력용 HTTPS 미디어 URL과 형식(`file`, `hls`, `dash`)을 JSON으로 반환한다. URL에는 일시 재생 권한 정보가 포함될 수 있다. Rust 전사 서버가 내부적으로 호출하며 예약 확인은 `probe`를 호출한다. 라이브 시작점 요청은 HLS DVR의 최초 가용 세그먼트에서 시작한다. DVR가 제공하는 과거 구간은 방송마다 다르고 DASH에서 시작점 재생이 불가능한 경우 명시적인 오류를 반환한다.

외부 비공개 콘텐츠, 로그인 요구, DRM, YouTube 서버의 추출 계약 변경 등에는 오류를 표시한다. 공개 VOD와 HLS 라이브에서 2초 PCM 수집을 검증했다.

빌드에는 Rust와 C 컴파일러가 필요하다. 워크트리 GNU 환경은 `.native-build/llvm-mingw-*-ucrt-x86_64`에 설치된 LLVM-MinGW를 사용한다. 다른 Windows 개발 환경은 Visual Studio C++ 도구체인과 Rust MSVC를 사용할 수 있다. QuickJS는 빌드 결과에 포함된다.
