# Wuthering Waves TCG — V4 Rebuild Guide

이 브랜치(`v4-rebuild`)에서는 구버전 SOP 및 보고서 양식 제약을 적용하지 않으며, 모듈형 엔진·수읽기 AI·전투 UI/UX·신규 확장팩(BP02 등) 플러그인 아키텍처를 자유롭게 설계·구현합니다.

- 본섭(`main`) 배포 전까지는 `v4-rebuild` 브랜치에서 작업합니다.
- `npm test`, `npm run build`, `npm run lint -- --quiet`로 동작과 타입 안정성을 검증합니다.
