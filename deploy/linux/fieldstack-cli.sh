#!/bin/sh
# fieldstack — 관리 명령 (install.sh가 /usr/local/bin/fieldstack 으로 설치)
#
# 서비스와 같은 사용자(fieldstack)·같은 설정(/etc/fieldstack/fieldstack.env)으로 실행해서
# 같은 데이터 폴더에 씁니다. 예:
#   sudo systemctl stop fieldstack
#   sudo fieldstack migrate-data --dry-run --from /home/me/fieldstack
#   sudo fieldstack migrate-data --from /home/me/fieldstack
#   sudo systemctl start fieldstack
set -eu

if [ "$(id -u)" != 0 ]; then
  echo "sudo로 실행하세요: sudo fieldstack $*" >&2
  exit 1
fi

set -a
. /etc/fieldstack/fieldstack.env
set +a

# 서비스(UMask=0027)와 같은 권한으로 파일을 만듦
umask 027
cd /opt/fieldstack/current
exec runuser -u fieldstack -- @NODE@ dist/cli/fieldstack.js "$@"
