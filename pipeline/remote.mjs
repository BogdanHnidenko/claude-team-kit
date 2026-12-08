#!/usr/bin/env node
// `pl remote`: сесія Claude Code, якою можна керувати з телефона (Remote Control).
// Пуші на телефон дає сам Claude: у Claude Code `/config` → «Push when actions required».
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Маркер workspace набору — так само, як у pipeline.mjs. */
const MANIFEST_REL = path.join('.pipeline', 'workspace.json');

/** Читає JSON-файл; якщо його немає або він зіпсований — повертає fallback. */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** Шукає корінь team-workspace вгору від теки start (там, де лежить .pipeline/workspace.json). */
function findRoot(start) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, MANIFEST_REL))) return d;
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}

/** Остання незавершена задача workspace (для назви сесії) або null. */
function openTask(root) {
  /** Усі задачі з .pipeline/tasks.json. */
  const tasks = readJson(path.join(root, '.pipeline', 'tasks.json'), { tasks: [] }).tasks ?? [];
  return [...tasks]
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .find((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED') ?? null;
}

/** Значення прапорця --x з масиву аргументів. */
function valueOf(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Масив аргументів без прапорця та його значення. */
function stripFlag(args, flag) {
  const i = args.indexOf(flag);
  return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
}

/** Запуск `claude remote-control` з назвою «проєкт · задача»; на macOS не дає Mac заснути, поки сесія працює. */
function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    return console.log('pl remote [--name N] [--allow-sleep] [прапорці claude remote-control, напр. --permission-mode acceptEdits]');
  }
  /** Корінь team-workspace або null (тоді назва — тека). */
  const root = findRoot(process.cwd());
  /** Незавершена задача для назви сесії. */
  const task = root ? openTask(root) : null;
  /** Назва сесії в застосунку Claude. */
  const name = valueOf(args, '--name') ?? `${path.basename(root ?? process.cwd())}${task ? ` · ${task.id}` : ''}`;
  /** Чи дозволено Mac засинати (за замовчуванням ні). */
  const allowSleep = args.includes('--allow-sleep');
  /** Аргументи для claude: решту прапорців передаємо як є. */
  const rc = ['remote-control', '--name', name, ...stripFlag(args, '--name').filter((a) => a !== '--allow-sleep')];
  /** caffeinate -i: без сну від бездіяльності; -s: і з закритою кришкою, коли підключено живлення. */
  const caff = process.platform === 'darwin' && !allowSleep && spawnSync('which', ['caffeinate']).status === 0;
  const [cmd, argv] = caff ? ['caffeinate', ['-is', 'claude', ...rc]] : ['claude', rc];
  console.log(`▶ ${cmd} ${argv.join(' ')}`);
  console.log(`Телефон: застосунок Claude → Code → сесія «${name}» (або QR: пробіл у терміналі).`);
  console.log('Пуші: у Claude Code `/config` → «Push when actions required» (дозволи й питання агентів).');
  if (caff) console.log('Mac не засинатиме, поки сесія працює (Ctrl+C — зупинити). Без цього: --allow-sleep');
  const r = spawnSync(cmd, argv, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

main(process.argv.slice(2));
