// MCP-сервер Claude Team Kit (stdio, без залежностей).
// Дає будь-якому клієнтові (Claude Code, Codex, Gemini…): інструменти встановлення й роботи з рушієм pipeline,
// ролі агентів як ресурси, команди набору як MCP-промпти (у Claude Code це /mcp__team-kit__feature тощо).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from './lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEST = process.env.CLAUDE_HOME ?? path.join(os.homedir(), '.claude');
const STAMP = path.join(DEST, '.team-kit.json');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const CLI = path.join(ROOT, 'bin', 'team-kit.mjs');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const names = (d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const err = (...a) => process.stderr.write(`[team-kit] ${a.join(' ')}\n`);

/** Запускає CLI набору й повертає { code, out }. Вивід збираємо, щоб не псувати протокол у stdout. */
function runCli(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 300000, ...opts });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** Стан установки: версія, режим, які хости знайдено. */
function status() {
  const st = readJson(STAMP);
  return {
    kitVersion: VERSION, installed: Boolean(st), installedVersion: st?.version ?? null, mode: st?.mode ?? null, dest: DEST,
    upToDate: st?.version === VERSION, pipelineEngine: fs.existsSync(path.join(DEST, 'pipeline', 'pipeline.mjs')),
    agentsInstalled: fs.existsSync(path.join(DEST, 'agents')) ? names2(path.join(DEST, 'agents')) : [],
  };
}
const names2 = (d) => fs.readdirSync(d).filter((f) => /^team-.*\.md$/.test(f));

/** Шлях рушія: встановлений або той, що лежить у пакеті (працює навіть без установки). */
const engine = () => (fs.existsSync(path.join(DEST, 'pipeline', 'pipeline.mjs')) ? path.join(DEST, 'pipeline', 'pipeline.mjs') : path.join(ROOT, 'pipeline', 'pipeline.mjs'));

const TOOLS = [
  { name: 'team_kit_status', description: 'Показує, чи встановлено Claude Team Kit у цьому середовищі, яка версія й які агенти.', inputSchema: { type: 'object', properties: {} } },
  { name: 'team_kit_install', description: 'Встановлює (або оновлює) агентів, команди, скіли й рушій pipeline у це середовище: ~/.claude, а для Codex і Gemini ще й ~/.agents/skills та ~/.gemini/…. Безпечно запускати повторно. Після першої установки перезапусти сесію, щоб клієнт підхопив агентів.', inputSchema: { type: 'object', properties: { hosts: { type: 'string', description: 'auto (за замовчуванням) або список claude,gemini,codex' }, link: { type: 'boolean', description: 'символічні посилання замість копій (лише для локального клону)' } } } },
  { name: 'team_kit_uninstall', description: 'Видаляє агентів, команди, скіли й рушій набору з цього середовища. Файли проєктів (.pipeline/, специфікації) не чіпає.', inputSchema: { type: 'object', properties: { dryRun: { type: 'boolean', description: 'лише показати, що буде видалено' } } } },
  { name: 'team_kit_pipeline', description: 'Запускає рушій pipeline (той самий, що `node ~/.claude/pipeline/pipeline.mjs <args>`) у папці проєкту: who, status, mark, stamp, run, pretest, verify, commit тощо. Працює й без установки.', inputSchema: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' }, description: 'аргументи рушія, напр. ["status"] або ["who"]' }, cwd: { type: 'string', description: 'абсолютний шлях до кореня проєкту' } }, required: ['args', 'cwd'] } },
  { name: 'team_kit_agent', description: 'Повертає інструкції ролі агента (team-backend, team-frontend, team-mobile, team-designer, team-reviewer, team-qa, team-qa-mobile, team-scout). Для середовищ без підтримки субагентів: виконай роль за цим текстом.', inputSchema: { type: 'object', properties: { name: { type: 'string', enum: names('agents') } }, required: ['name'] } },
];

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });

/** Виклик інструмента. */
function callTool(name, a = {}) {
  if (name === 'team_kit_status') return text(JSON.stringify(status(), null, 2));
  if (name === 'team_kit_install') {
    const r = runCli(['install', '--quiet', ...(a.hosts ? ['--host', String(a.hosts)] : []), ...(a.link ? ['--link'] : [])]);
    return text(`${r.out}\n\nПерезапусти сесію (Claude Code / Codex), щоб підхопити агентів і команди.`, r.code !== 0);
  }
  if (name === 'team_kit_uninstall') { const r = runCli(['uninstall', ...(a.dryRun ? ['--dry-run'] : [])]); return text(r.out, r.code !== 0); }
  if (name === 'team_kit_pipeline') {
    if (!Array.isArray(a.args) || !a.args.every((x) => typeof x === 'string')) return text('args має бути масивом рядків', true);
    if (!a.cwd || !fs.existsSync(a.cwd)) return text(`cwd не існує: ${a.cwd}`, true);
    const r = spawnSync(process.execPath, [engine(), ...a.args], { cwd: a.cwd, encoding: 'utf8', maxBuffer: 1 << 26, timeout: 3600000, env: process.env });
    return text(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim() + `\n[exit ${r.status}]`, (r.status ?? 1) !== 0 && (r.status ?? 1) !== 10);
  }
  if (name === 'team_kit_agent') {
    if (!names('agents').includes(a.name)) return text(`Невідомий агент: ${a.name}`, true);
    return text(read(`agents/${a.name}.md`));
  }
  return text(`Невідомий інструмент: ${name}`, true);
}

/** Команди набору як MCP-промпти. */
const promptList = () => names('commands').map((n) => {
  const fm = parseFrontmatter(read(`commands/${n}.md`));
  return { name: n, description: fm?.meta.description ?? n, arguments: [{ name: 'arguments', description: fm?.meta['argument-hint'] ?? 'необов\'язкові аргументи', required: false }] };
});
function getPrompt(name, args = {}) {
  if (!names('commands').includes(name)) throw Object.assign(new Error(`Невідомий промпт: ${name}`), { code: -32602 });
  const fm = parseFrontmatter(read(`commands/${name}.md`));
  const body = fm.body.replaceAll('$ARGUMENTS', args.arguments ?? '');
  return { description: fm.meta.description, messages: [{ role: 'user', content: { type: 'text', text: body } }] };
}

/** Ресурси: ролі агентів і документи рушія. */
const RES = () => [
  ...names('agents').map((n) => ({ uri: `teamkit://agents/${n}`, name: n, description: 'Інструкції ролі агента', mimeType: 'text/markdown' })),
  ...['PIPELINE', 'QA_PLAYBOOK', 'DESIGN_PLAYBOOK', 'CONVENTIONS'].map((n) => ({ uri: `teamkit://pipeline/${n}`, name: `${n}.md`, description: 'Правила команди', mimeType: 'text/markdown' })),
];
function readResource(uri) {
  const m = uri.match(/^teamkit:\/\/(agents|pipeline)\/([\w-]+)$/);
  if (!m) throw Object.assign(new Error(`Невідомий ресурс: ${uri}`), { code: -32602 });
  const rel = m[1] === 'agents' ? `agents/${m[2]}.md` : `pipeline/${m[2]}.md`;
  if (!fs.existsSync(path.join(ROOT, rel))) throw Object.assign(new Error(`Немає ресурсу: ${uri}`), { code: -32602 });
  return { contents: [{ uri, mimeType: 'text/markdown', text: read(rel) }] };
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** Обробляє один запит JSON-RPC. */
function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize': return reply({ protocolVersion: SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED[0], capabilities: { tools: {}, prompts: {}, resources: {} }, serverInfo: { name: 'team-kit', version: VERSION }, instructions: 'Claude Team Kit: команда агентів (PM, розробники, претестер, тестувальник). Виклич team_kit_status; якщо не встановлено, виклич team_kit_install, потім перезапусти сесію. Далі працюй командами /feature, /fix, /pretest, /resume.' });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': return reply(callTool(params?.name, params?.arguments));
      case 'prompts/list': return reply({ prompts: promptList() });
      case 'prompts/get': return reply(getPrompt(params?.name, params?.arguments));
      case 'resources/list': return reply({ resources: RES() });
      case 'resources/read': return reply(readResource(params?.uri));
      default: if (id !== undefined) return fail(-32601, `Метод не підтримується: ${method}`);
    }
  } catch (e) { fail(e.code ?? -32603, e.message); }
}

/** Автоустановка при старті: лише якщо ще не встановлено або встановлено старішу копію (режим copy). Локальні link-установки не чіпаємо. */
function autoInstall() {
  const st = readJson(STAMP);
  const legacyLink = !st && fs.existsSync(path.join(DEST, 'pipeline')) && fs.lstatSync(path.join(DEST, 'pipeline')).isSymbolicLink();
  if (legacyLink || st?.mode === 'link') return err('знайдено локальну link-установку: автоустановку пропущено');
  if (st?.version === VERSION) return err(`вже встановлено v${VERSION}`);
  const r = runCli(['install', '--quiet']);
  err(r.code === 0 ? `встановлено v${VERSION} у ${DEST}; перезапусти сесію, щоб підхопити агентів` : `помилка установки: ${r.out.slice(-300)}`);
}

/** Точка входу: читає запити рядок за рядком зі stdin. */
export function serve({ auto = false } = {}) {
  if (auto) { try { autoInstall(); } catch (e) { err('автоустановка не вдалась:', e.message); } }
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      handle(msg);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
