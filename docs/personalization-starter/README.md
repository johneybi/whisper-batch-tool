# 나만의 전사 노트 스타터

이 폴더를 `services/personalizations/my-personalization`에 복사하면 설정의 개인화 기능 목록에서 발견된다. 활성화하면 완료된 공개 방송 전사문을 해당 모듈의 `.state/notes/`에 로컬 Markdown 노트로 저장한다. 외부 AI나 전송은 사용하지 않는다.

새 기능을 구현할 때 manifest의 이름과 요청 권한을 조정하고 `index.cjs`의 전사 후처리를 변경한다. `client.cjs`는 인증, 페이지 읽기와 수정된 전사 재시도를 처리한다. 앱 설정의 개인화 기능 개발 가이드 또는 저장소의 `docs/PERSONALIZATION.md`를 참고한다.
