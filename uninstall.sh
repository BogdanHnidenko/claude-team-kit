#!/usr/bin/env bash
# Видаляє Claude Team Kit із ~/.claude (і команди-скіли для Gemini/Codex). Файли проєктів (.pipeline/, специфікації) не чіпає.
#   bash uninstall.sh            видалити
#   bash uninstall.sh --dry-run  лише показати, що буде видалено
set -euo pipefail
KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${CLAUDE_HOME:-$HOME/.claude}"
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1

rm_() { # rm_ <шлях>: видаляє або лише показує
  [ -e "$1" ] || [ -L "$1" ] || return 0
  if [ "$DRY" = "1" ]; then echo "  буде видалено: $1"; else rm -rf "$1"; echo "  видалено: $1"; fi
}

# агенти й команди: усе, що є в наборі, плюс імена зі старих версій
for f in "$KIT"/agents/*.md;   do rm_ "$DEST/agents/$(basename "$f")"; done
for f in "$KIT"/commands/*.md; do rm_ "$DEST/commands/$(basename "$f")"; done
for old in agents/team-qa-ext.md commands/qa-provider.md commands/audit.md team-kit-profiles.sh; do rm_ "$DEST/$old"; done
# скіли набору (лише ті, що позначені як наші)
for d in "$KIT"/skills/*/; do [ -d "$d" ] && rm_ "$DEST/skills/$(basename "$d")"; done

if [ "$DRY" = "1" ]; then
  echo "  буде прибрано: хук і блок правил у $DEST/settings.json та $DEST/CLAUDE.md, команди-скіли Gemini/Codex, $DEST/pipeline"
  echo "(dry-run: нічого не змінено)"; exit 0
fi

if [ -f "$DEST/pipeline/pipeline.mjs" ]; then
  node "$DEST/pipeline/pipeline.mjs" uninstall-hook "$DEST/settings.json" || true
  node "$DEST/pipeline/pipeline.mjs" uninstall-memory "$DEST/CLAUDE.md" || true
  node "$DEST/pipeline/pipeline.mjs" adapt --host gemini,codex --remove || true
fi
rm -rf "$DEST/pipeline" "$DEST/.team-kit.json"
echo "✔ Claude Team Kit removed from $DEST"
echo "  Лишились (твої дані): .pipeline/ і workspace.json у проєктах, копії *.bak.*, ~/.claude/providers.env (якщо був: видали й відклич ключ)."
