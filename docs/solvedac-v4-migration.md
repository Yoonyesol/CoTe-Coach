# solved.ac API v3 → v4 마이그레이션 기록

작성일: 2026-12-04

## 1. 요약

- 증상: 배포 버전에서 solved.ac 연동(유저 티어 조회, 문제 추천)이 모두 실패함.
- 원인: solved.ac가 v3 API를 종료하고 v4를 정식 출시함 (2026-11-17, 비공식 문서 저장소 Issue #84). v4는 경로, 응답 구조, 인증 방식이 모두 달라짐.
- 해결: Edge Function 프록시에 앱 인증 헤더 추가, 엔드포인트 경로 변경, 프론트에서 v4 응답을 기존 형태로 변환.

## 2. 오류 발생 순서와 원인 분석

| 순서 | 증상 | 원인 | 조치 |
| --- | --- | --- | --- |
| 1 | 배포 버전 콘솔에 `410 GONE`, `solved.ac API v3 has been retired. Use /api/v4 instead.` | 프록시가 `https://solved.ac/api/v3`를 호출함 | 프록시 대상을 `/api/v4`로 변경 |
| 2 | 로컬(`localhost:5173`)에서 `403`, `Request failed with status code 403` | 로컬은 Vite 프록시로 solved.ac를 직접 호출하는데 Cloudflare 봇 챌린지(`Cf-Mitigated: challenge`)에 막힘 | 로컬도 Supabase 프록시를 쓰도록 통일 (아래 4.3) |
| 3 | 배포 후에도 프록시가 계속 `410` | Edge Function이 재배포되지 않아 v3 코드가 그대로 동작 | `supabase functions deploy`로 재배포 |
| 4 | 재배포 후 `401 MISSING_CLIENT_CREDENTIALS`, `x-client-id and x-client-secret headers are required.` | v4는 모든 요청에 앱 인증 헤더가 필요함 | solved.ac Backstage에서 앱 등록 후 시크릿 등록, 프록시에서 헤더 추가 |
| 5 | 인증 통과 후 `404 Not Found` | v4에서 엔드포인트 경로가 변경됨 (`/user/show`, `/search/problem` 없음) | 공식 OpenAPI 스펙으로 새 경로 확인 후 적용 |

핵심 구분: 직접 호출(로컬 PC, 브라우저)은 Cloudflare 챌린지로 403이 나지만, Supabase 서버에서 나간 요청은 챌린지 없이 solved.ac API 본체까지 도달함. 따라서 v4 호출은 Edge Function 프록시를 통해서만 해야 함.

## 3. v3 → v4 변경점

### 3.1 기본 정보

| 항목 | v3 | v4 |
| --- | --- | --- |
| 기본 URL | `https://solved.ac/api/v3` | `https://solved.ac/api/v4` |
| 인증 | 없음 | 모든 요청에 `x-client-id`, `x-client-secret` 헤더 필수 |
| 공식 문서 | 비공식 문서(solvedac.github.io/unofficial-documentation) | solved.ac Backstage (https://backstage.solved.ac/ko/developer/docs) |
| OpenAPI 스펙 | 비공식 문서 저장소 | `GET /api/v4/openapi` (앱 인증 필요) |

### 3.2 엔드포인트

| 용도 | v3 | v4 |
| --- | --- | --- |
| 유저 조회 | `GET /user/show?handle=` | `GET /users/{handle}` |
| 문제 검색 | `GET /search/problem?query=&page=` | `GET /problems?q=&page=` (페이지 크기 50 고정) |

### 3.3 응답 구조

유저 조회 (`/users/{handle}`): `handle`, `tier`, `rating`, `solvedCount` 필드는 동일하게 존재함. `rank`, `exp`는 응답에 없음.

문제 검색 (`/problems`):

| 기존 (v3) | v4 |
| --- | --- |
| `count` | `total` |
| `items` | `problems` |
| `titleKo` | `titles[]` 중 `language === 'ko'`의 `title` |
| `level` | `level` (동일) |
| `tags[].key`, `tags[].bojTagId`, `tags[].displayNames` | `tags[].key`, `tags[].id` (한글 표시명 없음) |

### 3.4 검색 쿼리 문법 (호환 확인 완료)

`q` 파라미터에서 기존 문법이 그대로 동작함. 프록시 경유로 직접 확인한 결과:

| 쿼리 | 결과 |
| --- | --- |
| `tier:6` | 200, total 991, level 6만 반환 |
| `tier:6..8` | 200, total 3275, level 6, 7, 8 반환 |
| `tier:s5` | 200, `tier:6`과 동일 (total 991) |
| `tier:6 -solved_by:핸들` | 200, 해당 유저가 푼 문제 제외 (total 969) |
| `tier:6 tag:dp` | 200, total 20 |

주의: 앱 미로그인(앱 전용 호출) 상태의 문제 검색은 쿼리 100자, 8개 항(term) 제한이 있음. 초과 시 `401 SIGN_IN_REQUIRED`가 반환됨. 현재 추천 엔진의 쿼리는 이 제한 안에 들어옴.

### 3.5 속도 제한

토큰 버킷 방식. 호출자 단위로 600 유닛, 초당 2 유닛 충전. 일반 요청은 1 유닛, 문제 검색은 3 유닛. 초과 시 `429`와 `Retry-After` 헤더가 반환됨.

## 4. 코드 변경 내역

### 4.1 `supabase/functions/solved-ac-proxy/index.ts`

- 대상 URL: `https://solved.ac/api/v3` → `https://solved.ac/api/v4`
- 환경변수 `SOLVEDAC_CLIENT_ID`, `SOLVEDAC_CLIENT_SECRET`을 읽어 `x-client-id`, `x-client-secret` 헤더로 전달함.
- 두 환경변수가 없으면 `500`과 함께 설정 누락 메시지를 반환함.

### 4.2 `src/api/solvedac.ts`

- 경로 변경: `/users/{handle}`, `/problems`
- v4 응답을 기존 타입(`SolvedAcUser`, `SolvedAcProblem`, `{ count, items }`)으로 변환하는 어댑터를 추가함. 이로써 호출부(`recommendationEngine`, `AccountSettingsModal`, `useSolvedAc`)는 수정하지 않음.
- 유저 응답의 `rank`, `exp`는 0으로 채움. 앱에서 사용하는 곳은 확인되지 않음.
- 문제 태그는 `{ key, bojTagId, displayNames: [] }`로 변환함. 추천 카드의 태그는 한글명이 없어 영문 키(`dp`, `math` 등)로 표시됨.

### 4.3 로컬과 배포 호출 경로 통일

- 기존: 배포는 Supabase 프록시, 로컬은 axios와 Vite 프록시 (`import.meta.env.PROD` 분기).
- 변경: 로컬과 배포 모두 Supabase 프록시를 사용함. axios 의존과 분기를 제거함.
- 이유: 로컬 직접 호출은 Cloudflare 챌린지에 막히고, Client Secret을 로컬 브라우저 번들에 넣을 수 없기 때문.

### 4.4 `vite.config.ts`

- 개발 서버 프록시 경로를 `/api/v3` → `/api/v4`로 변경함. 현재 `solvedac.ts`는 이 프록시를 사용하지 않으므로 없어도 무방함 (후속 정리 대상).

## 5. 배포 절차 (실행한 내용)

1. solved.ac Backstage(https://backstage.solved.ac/ko/developer/apps)에서 애플리케이션 등록, Client ID와 Secret 발급.
2. Supabase 시크릿 등록 (값은 저장소에 커밋하지 않음).
   ```powershell
   npx.cmd supabase secrets set SOLVEDAC_CLIENT_ID=값 SOLVEDAC_CLIENT_SECRET=값 --project-ref frxmwywhvpptexyckvqx
   ```
3. Edge Function 배포.
   ```powershell
   npx.cmd supabase functions deploy solved-ac-proxy --remote=frxmwywhvpptexyckvqx --use-api --yes
   ```
4. 프론트 빌드와 배포 (이 문서 작성 시점에는 미실시).

PowerShell 실행 정책 때문에 `npx`가 막히면 `npx.cmd`를 사용함. `frxmwywhvpptexyckvqx`는 Supabase 프로젝트 ID(project ref)이며 `VITE_SUPABASE_URL`의 앞부분과 같음.

## 6. 검증 결과

- 배포된 프록시로 유저 조회: `codingyun89` → tier 13, rating 1101, solvedCount 231 (정상).
- 배포된 프록시로 문제 검색: `tier:s5` 등 쿼리 5종 모두 200 (3.4 참고).
- `tsc -b` 타입체크 통과.
- 미검증: 화면에서의 실제 동작 (프론트 재배포 후 확인 필요).

## 7. 알려진 제약과 후속 과제

- 태그 한글명: `/tags` 엔드포인트로 한글명을 받아와 매핑하면 해결 가능함.
- 소유 인증: 현재는 핸들만 입력하면 연동되어 타인의 핸들도 연동할 수 있음. v4의 OAuth(PKCE) 로그인으로 본인 확인을 추가할 수 있음. 인가 URL은 `https://solved.ac/oauth/authorize`, 토큰 엔드포인트는 `https://solved.ac/api/v4/oauth/token`이며, 리디렉션 URI 등록이 필요함. 현재 기능(티어 조회, 문제 검색)은 `public` 접근이라 OAuth 없이 동작함.
- 시크릿 관리: Client Secret은 Edge Function 환경변수에만 보관하며 프론트(`VITE_` 변수)에는 두지 않음. 노출이 의심되면 Backstage에서 재발급 후 시크릿을 다시 등록함.
- 외부 서비스 의존: Cloudflare 정책이나 v4 사양이 바뀌면 다시 막힐 수 있으므로, 429, 401 응답을 모니터링하는 것이 좋음.
