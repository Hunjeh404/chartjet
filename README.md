# cHartJet (차트젯)

차트 작도 앱. `public/index.html` 한 파일이 앱 전체이고, `main`에 푸시하면 Firebase Hosting(chartjet)으로 배포됩니다.

- 로그인: studio 앱과 같은 Supabase 프로젝트의 구글 로그인
- 사용 권한: Supabase 표 `chartjet_allowed`에 있는 이메일만 사용 가능 (추가는 이 표에 소문자 이메일 한 줄)
- 저장: 관심종목·작도·설정은 계정별로 Supabase 표 `chartjet_state`에 저장 (본인 행만 읽고 쓰기)
- 시세: 코인은 바이낸스·업비트에서 직접, 주식·CME는 Supabase 함수 `chartjet-quotes`가 받아 전달 (지연 시세)
- 글꼴: Pretendard (SIL OFL 1.1), 쓰는 글자만 추려서 HTML에 포함
