#!/usr/bin/env node
// CLI Claude Team Kit: install | uninstall | status | lint | register | mcp
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintKit } from '../mcp/lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEST = process.env.CLAUDE_HOME ?? path.join(os.homedir(), '.claude');
const [cmd = 'help', ...rest] = process.argv.slice(2);
const has = (f) => rest.includes(f);
const val = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const which = (b) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [b], { encoding: 'utf8' }).status === 0;
/** Запуск npx/кеш/node_modules: посилання на такий каталог зламаються, тож лише копіювання. */
const inCache = /[\\/](_npx|node_modules)[\\/]/.test(ROOT);

const HELP = `Claude Team Kit
  team-kit install [--host auto|claude,gemini,codex] [--link] [--no-adapt]   встановити/оновити агентів і команди
  team-kit uninstall [--dry-run]                                              видалити з цього середовища
  team-kit update                                                             git pull + повторна установка
  team-kit status                                                             що встановлено
  team-kit lint                                                               перевірити файли агентів, команд і скілів
  team-kit register [--source <шлях|github:власник/репо>] [--hosts claude,codex]   підключити MCP-сервер до Claude і Codex
  team-kit mcp [--auto-install]                                               запустити MCP-сервер (stdio)`;

/** Запускає bash-скрипт набору. */
function sh(script, args, quiet) {
  const r = spawnSync('bash', [path.join(ROOT, script), ...args], { stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8', env: { ...process.env, TEAM_KIT_QUIET: quiet ? '1' : '' } });
  if (quiet) { process.stdout.write(`${r.stdout ?? ''}${r.stderr ?? ''}`); }
  return r.status ?? 1;
}

if (cmd === 'install') {
  const args = [];
  if (has('--link') && !inCache) args.push('--link');
  if (has('--link') && inCache) console.error('--link ігнорую: пакет запущено з кешу npx, посилання зламалися б. Роблю копію.');
  if (has('--no-adapt')) args.push('--no-adapt');
  const host = val('--host');
  if (host && host !== 'auto') args.push('--hosts', host);
  process.exit(sh('install.sh', args, has('--quiet')));
} else if (cmd === 'update') {
  // оновлення з git: підтягуємо зміни й ставимо заново
  if (!fs.existsSync(path.join(ROOT, '.git'))) { console.error('Це не git-клон. Розпакуй новий архів поверх і виконай: team-kit install'); process.exit(1); }
  const g = spawnSync('git', ['-C', ROOT, 'pull', '--ff-only'], { stdio: 'inherit' });
  if (g.status !== 0) process.exit(g.status ?? 1);
  process.exit(sh('install.sh', [], false));
} else if (cmd === 'uninstall') {
  process.exit(sh('uninstall.sh', has('--dry-run') ? ['--dry-run'] : [], false));
} else if (cmd === 'status') {
  const st = (() => { try { return JSON.parse(fs.readFileSync(path.join(DEST, '.team-kit.json'), 'utf8')); } catch { return null; } })();
  console.log(JSON.stringify({ dest: DEST, installed: Boolean(st), ...st, clis: { claude: which('claude'), codex: which('codex'), agy: which('agy') } }, null, 2));
} else if (cmd === 'lint') {
  const r = lintKit(ROOT);
  console.log(`агентів: ${r.agents}, команд: ${r.commands}, скілів: ${r.skills}`);
  r.warnings.forEach((w) => console.log(`⚠ ${w}`));
  r.errors.forEach((e) => console.log(`✖ ${e}`));
  console.log(r.errors.length ? `Помилок: ${r.errors.length}` : '✔ Файли набору в порядку');
  process.exit(r.errors.length ? 1 : 0);
} else if (cmd === 'register') {
  const source = val('--source') ?? (inCache ? null : ROOT);
  if (!source) { console.error('Вкажи --source github:власник/репо (з кешу npx шлях невідомий)'); process.exit(1); }
  const local = fs.existsSync(source);
  const server = local ? ['node', path.join(path.resolve(source), 'bin', 'team-kit.mjs'), 'mcp', '--auto-install'] : ['npx', '-y', source, 'mcp', '--auto-install'];
  const hosts = (val('--hosts') ?? 'claude,codex').split(',');
  for (const h of hosts) {
    const bin = h === 'claude' ? 'claude' : h === 'codex' ? 'codex' : null;
    if (!bin) continue;
    const line = h === 'claude' ? ['mcp', 'add', '--scope', 'user', 'team-kit', '--', ...server] : ['mcp', 'add', 'team-kit', '--', ...server];
    if (!which(bin)) { console.log(`• ${bin} не знайдено в PATH. Вручну: ${bin} ${line.join(' ')}`); continue; }
    spawnSync(bin, ['mcp', 'remove', 'team-kit', ...(h === 'claude' ? ['--scope', 'user'] : [])], { stdio: 'ignore' });
    const r = spawnSync(bin, line, { stdio: 'inherit' });
    console.log(r.status === 0 ? `✔ ${bin}: MCP-сервер team-kit підключено` : `✖ ${bin}: не вдалося. Вручну: ${bin} ${line.join(' ')}`);
  }
} else if (cmd === 'mcp') {
  const { serve } = await import('../mcp/server.mjs');
  serve({ auto: has('--auto-install') });
} else {
  console.log(HELP);
}
