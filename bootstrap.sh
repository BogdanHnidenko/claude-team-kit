#!/usr/bin/env bash
# Установка Claude Team Kit з git або з архіву однією командою.
#   curl -fsSL https://raw.githubusercontent.com/<власник>/<репо>/main/bootstrap.sh | bash -s -- --repo https://github.com/<власник>/<репо>.git
#   bash bootstrap.sh --repo <git-url> [--ref main] [--link]     (також працює з клону)
#   bash bootstrap.sh --zip ~/Downloads/claude-team-kit.zip
# Набір кладеться в ~/.team-kit/src (змінити: TEAM_KIT_HOME), далі виконується install.sh.
set -euo pipefail
REPO="${TEAM_KIT_REPO:-}"; REF=""; ZIP=""; INSTALL_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) shift; REPO="${1:-}" ;;
    --ref)  shift; REF="${1:-}" ;;
    --zip)  shift; ZIP="${1:-}" ;;
    --link|--no-adapt) INSTALL_ARGS+=("$1") ;;
    --hosts) INSTALL_ARGS+=("$1" "${2:-auto}"); shift ;;
  esac
  shift
done
SRC="${TEAM_KIT_HOME:-$HOME/.team-kit}/src"
HERE=""; [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ] && HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -n "$ZIP" ]; then
  command -v unzip >/dev/null || { echo "✖ потрібен unzip"; exit 1; }
  [ -f "$ZIP" ] || { echo "✖ немає файлу $ZIP"; exit 1; }
  TMP="$(mktemp -d)"; unzip -q -o "$ZIP" -d "$TMP"
  TOP="$TMP"; [ ! -f "$TMP/install.sh" ] && TOP="$(dirname "$(find "$TMP" -maxdepth 2 -name install.sh | head -1)")"
  [ -f "$TOP/install.sh" ] || { echo "✖ в архіві немає install.sh"; exit 1; }
  rm -rf "$SRC"; mkdir -p "$(dirname "$SRC")"; cp -R "$TOP" "$SRC"; rm -rf "$TMP"
elif [ -n "$REPO" ]; then
  command -v git >/dev/null || { echo "✖ потрібен git"; exit 1; }
  if [ -d "$SRC/.git" ]; then git -C "$SRC" fetch --depth 1 origin ${REF:+"$REF"} && git -C "$SRC" reset --hard FETCH_HEAD
  else rm -rf "$SRC"; mkdir -p "$(dirname "$SRC")"; git clone --depth 1 ${REF:+--branch "$REF"} "$REPO" "$SRC"; fi
elif [ -n "$HERE" ] && [ -f "$HERE/install.sh" ]; then
  SRC="$HERE"
else
  echo "✖ вкажи --repo <git-url> або --zip <файл>"; exit 1
fi
echo "Набір: $SRC"
bash "$SRC/install.sh" ${INSTALL_ARGS[@]+"${INSTALL_ARGS[@]}"}
