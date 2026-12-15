# wcl-collector-runner

Warcraft Logs v2 API로 직업·전문화별 쐐기(M+)와 레이드 상위 로그를 모으는 수집기의 실행용 저장소예요.
이 저장소에는 코드만 있고, 수집한 데이터는 비공개 저장소 `twodc/wcl-collector` 에 쌓여요.
공개 저장소라 GitHub Actions 시간이 무제한이어서 매시간 돌아요.

## 설정 (저장소 주인만)
1. GitHub > Settings > Developer settings > Personal access tokens > Fine-grained tokens 에서 토큰을 만들어요.
   - Resource owner: 데이터 저장소 주인
   - Repository access: Only select repositories → `wcl-collector` 하나만
   - Permissions > Repository permissions > Contents: Read and write (Metadata: Read-only는 자동)
2. 이 저장소 Settings > Secrets and variables > Actions 에 시크릿 세 개를 넣어요.
   - `WCL_CLIENT_ID`, `WCL_CLIENT_SECRET`: Warcraft Logs API 클라이언트
   - `DATA_REPO_TOKEN`: 위에서 만든 토큰
3. Actions 탭 > collect > Run workflow 로 한 번 돌려요.

## 보안
- 예약 실행과 수동 실행만 있어요. pull request로는 돌지 않고, 복사해 간 저장소에서는 `github.repository` 조건 때문에 돌지 않아요.
- 실행 기록에는 몇 개를 받았는지 같은 숫자만 찍혀요. 키와 토큰은 GitHub가 자동으로 가려요.

## 설정 값과 파일 형식
데이터 저장소의 `config.json` 과 README를 보세요. 수집 순서는 모든 보스·던전·전문화의 1위부터, 그다음 2위 순서로 고르게 섞여 있어요.
