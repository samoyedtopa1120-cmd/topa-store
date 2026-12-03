#!/bin/bash
# 手動同步買動漫：拉最新程式 → 爬買動漫 → 產生網站資料 → 測試 → 有變動就推送到 GitHub。
#   npm run sync              有異常變動時會停下來問你
#   npm run sync -- --yes     異常也直接推送（確認過內容後再用）
#
# 買動漫只開放台灣一般網路連線（GitHub、Google 的機器都會被擋），所以要在自己的電腦上執行。
# 只會 commit 商品資料與圖片（docs/data、docs/assets/myacg、docs/assets/opt），不會動到你其他還沒 commit 的修改。
set -euo pipefail
cd "$(dirname "$0")/.."

GIT=(git -c credential.helper= -c 'credential.helper=!gh auth git-credential')
step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
YES=0; [ "${1:-}" = "--yes" ] && YES=1

step "取得 GitHub 上的最新版本"
"${GIT[@]}" pull -q --rebase --autostash origin main

step "爬買動漫（約 3 分鐘，請求間隔 5 秒）"
set +e
node tools/crawl-myacg.mjs
code=$?
set -e
if [ "$code" -ne 0 ] && [ "$code" -ne 2 ]; then
  echo "爬蟲失敗（結束碼 $code），網站沒有更新。請確認網路，或稍後再試。"
  exit "$code"
fi
[ "$code" -eq 2 ] && echo "注意：有部分商品抓取失敗，這些商品沿用上次的資料。"

step "壓縮圖片"
node tools/optimize-images.mjs

step "產生網站資料"
node tools/build-site.mjs

step "測試"
if npm test --silent > /dev/null 2>&1; then echo "測試通過"; else echo "測試失敗，網站沒有更新："; npm test; exit 1; fi

step "檢查變動"
set +e
node tools/check-changes.mjs
check=$?
set -e
if [ "$check" -eq 3 ] && [ "$YES" -ne 1 ]; then
  if [ -t 0 ]; then
    printf '\n上面有需要確認的變動，仍要推送到網站嗎？(y/N) '
    read -r ans
  else
    ans=n
  fi
  case "$ans" in
    y|Y|yes) ;;
    *)
      echo "已取消，網站沒有更新。確認沒問題後可以執行：npm run sync -- --yes"
      echo "（想丟掉這次爬到的資料：git checkout -- docs/data docs/assets/opt）"
      exit 3 ;;
  esac
elif [ "$check" -ne 0 ] && [ "$check" -ne 3 ]; then
  echo "檢查程式失敗（結束碼 $check），網站沒有更新。"
  exit "$check"
fi

step "推送到 GitHub"
git add docs/data docs/assets/myacg docs/assets/opt
if git diff --cached --quiet -- docs/data docs/assets/myacg docs/assets/opt; then
  echo "買動漫沒有變動，不需要推送。"
  exit 0
fi
git diff --cached --stat -- docs/data docs/assets/myacg docs/assets/opt | tail -1
git -c user.name="samoyedtopa1120-cmd" -c user.email="293879392+samoyedtopa1120-cmd@users.noreply.github.com" \
  commit -q -m "同步買動漫商品 $(date '+%Y-%m-%d %H:%M')" -- docs/data docs/assets/myacg docs/assets/opt
"${GIT[@]}" push -q origin HEAD:main
echo "已推送：$(git log -1 --format='%h %s')，約 1 分鐘後網站更新。"
