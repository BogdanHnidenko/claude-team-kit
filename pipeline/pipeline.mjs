#!/usr/bin/env node
// Claude Team Kit — deterministic helper for the multi-agent pipeline.
// Zero dependencies, Node >= 18. Run `node pipeline.mjs help`.
//
// Everything that must be exact (branches, diffs, gates, commits, rollback,
// deploy, loop limits) lives here. Agents only decide; this script executes.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReport, finalizeReport, journalPlatforms, playwrightFound, BUDGET_MIN, validatePlan, readPlan } from './eyes.mjs';

const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PL = 'node ~/.claude/pipeline/pipeline.mjs';
const MANIFEST_REL = path.join('.pipeline', 'workspace.json');
const SERVICE_TYPES = ['frontend', 'mobile', 'backend', 'worker', 'infra', 'library', 'other'];
const STATUSES = ['IN_PROGRESS', 'BLOCKED', 'DONE', 'FAILED'];
const VALUE_FLAGS = new Set(['task', 'type', 'file', 'platform', 'service', 'only', 'flows', 'tags', 'reason', 'by', 'kind', 'provider', 'depth', 'note', 'widths', 'out', 'target', 'timeout', 'to', 'subject', 'name', 'scheme', 'height', 'wait', 'host', 'prompt', 'prompt-file', 'max', 'model']);
const PIPELINE_EXCLUDE = ':(exclude,glob).pipeline/**';

// Files the blind auditor never sees: intent (specs, agent configs, pipeline
// artifacts) and token noise (lockfiles, build output, snapshots, maps).
const AUDIT_EXCLUDES = [
  '.pipeline/**', '.claude/**', 'CLAUDE.md', '**/CLAUDE.md', 'docs/**',
  '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lockb',
  '**/dist/**', '**/build/**', '**/.next/**', '**/.nuxt/**', '**/coverage/**',
  '**/*.min.js', '**/*.snap', '**/*.map',
];

// Read-only / low-risk subcommands that can run without a permission prompt.
// start, commit, rollback and deploy change state, so the user approves them.
const SAFE_ALLOW = ['duo', 'model', 'resume-info', 'eyes', 'mail', 'compare', 'design-shot', 'rules', 'detect', 'current', 'stamp', 'coverage', 'playbook', 'conventions', 'services', 'owner', 'status', 'diff', 'verify', 'comments', 'sim', 'screen', 'mark', 'template', 'doctor', 'who', 'run-wait']
  .map((c) => `Bash(${PL} ${c}:*)`);

// ---------------------------------------------------------------- utils
const log = (...a) => console.log(...a);
function die(msg, code = 1) { console.error(`✖ ${msg}`); process.exit(code); }
const posix = (p) => p.split(path.sep).join('/');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();
const label = (r) => r.rel || '(workspace)';
const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const cleanPath = (p) => posix(p).replace(/^\.\//, '').replace(/\/+$/, '');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    die(`${file}: ${e.message}`);
  }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
function run(cmd, args, cwd, opts = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, input: opts.input });
  if (r.error) die(`${cmd}: ${r.error.message}`);
  if (r.status !== 0 && !opts.allowFail) die(`${cmd} ${args.join(' ')} failed in ${cwd}\n${(r.stderr || r.stdout || '').trim()}`);
  return r;
}
const git = (cwd, args, opts) => run('git', args, cwd, opts);
const gitOut = (cwd, args, opts) => git(cwd, args, opts).stdout.trim();

function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m') { flags.m = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) flags[k] = v;
      else if (VALUE_FLAGS.has(k) && argv[i + 1] !== undefined) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}
function table(head, rows) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (r) => r.map((c, i) => String(c ?? '').padEnd(w[i])).join('  ').trimEnd();
  log(line(head)); log(w.map((n) => '-'.repeat(n)).join('  ')); rows.forEach((r) => log(line(r)));
}

// ------------------------------------------------------------ workspace
function findRoot(start) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, MANIFEST_REL))) return d;
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}
function validate(ws, root) {
  const e = [];
  if (!Array.isArray(ws.services) || !ws.services.length) return ['"services" must be a non-empty array'];
  const names = new Set();
  for (const s of ws.services) {
    if (!s.name || !/^[a-z0-9][a-z0-9_-]*$/i.test(s.name)) e.push(`service name "${s.name}" must be a simple slug`);
    if (names.has(s.name)) e.push(`duplicate service name "${s.name}"`);
    names.add(s.name);
    if (!SERVICE_TYPES.includes(s.type)) e.push(`service "${s.name}": type must be one of ${SERVICE_TYPES.join(', ')}`);
    if (!s.path) e.push(`service "${s.name}": "path" is required`);
    else if (!fs.existsSync(path.resolve(root, s.path))) e.push(`service "${s.name}": path "${s.path}" does not exist`);
    if (s.type === 'mobile') {
      const m = s.mobile;
      if (!m || !Array.isArray(m.platforms) || !m.platforms.length) e.push(`mobile service "${s.name}": "mobile.platforms" must list ios and/or android`);
      else for (const pf of m.platforms) {
        if (!['ios', 'android'].includes(pf)) e.push(`mobile service "${s.name}": unknown platform "${pf}"`);
        if (!m.appId?.[pf]) e.push(`mobile service "${s.name}": "mobile.appId.${pf}" is required`);
        if (!m.build?.[pf]) e.push(`mobile service "${s.name}": "mobile.build.${pf}" is required`);
        if (!m.device?.[pf]) e.push(`mobile service "${s.name}": "mobile.device.${pf}" (simulator / AVD name) is required`);
      }
    }
  }
  for (const s of ws.services) {
    for (const d of s.dependsOn ?? []) if (!names.has(d)) e.push(`service "${s.name}": dependsOn "${d}" is not a known service`);
  }
  for (const [env, cfg] of Object.entries(ws.deploy?.environments ?? {})) {
    if (!Array.isArray(cfg.steps) || !cfg.steps.length) e.push(`deploy.environments.${env}.steps must be a non-empty array`);
  }
  return e;
}
function loadWorkspace(cwd = process.cwd()) {
  const root = findRoot(cwd);
  if (!root) die(`No ${posix(MANIFEST_REL)} here or in parent folders. Run /pipeline-init-web or /pipeline-init-mobile in the workspace root first.`);
  const ws = readJson(path.join(root, MANIFEST_REL));
  const errors = validate(ws, root);
  if (errors.length) die(`workspace.json is invalid:\n  - ${errors.join('\n  - ')}`);
  return { root, ws };
}
// All services a service needs at runtime (transitively, via dependsOn).
function dependencyClosure(ws, names) {
  const out = new Set(); const stack = [...names];
  while (stack.length) { const n = stack.pop(); for (const d of ws.services.find((s) => s.name === n)?.dependsOn ?? []) if (!out.has(d)) { out.add(d); stack.push(d); } }
  return [...out];
}
const usedBy = (ws, name) => ws.services.filter((s) => (s.dependsOn ?? []).includes(name)).map((s) => s.name);
function getService(ws, name) {
  return ws.services.find((s) => s.name === name)
    ?? die(`Unknown service "${name}". Known: ${ws.services.map((s) => s.name).join(', ')}`);
}

// ---------------------------------------------------------------- repos
function repoInfo(root, absPath) {
  const r = git(absPath, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (r.status !== 0) return null;
  const top = fs.realpathSync(r.stdout.trim());
  const rel = posix(path.relative(fs.realpathSync(root), top));
  return { root: top, rel, key: rel === '' ? 'workspace' : rel.replace(/\//g, '__') };
}
function groupRepos(root, ws, serviceNames) {
  const map = new Map();
  const add = (info, svc) => {
    if (!map.has(info.root)) map.set(info.root, { ...info, services: [] });
    if (svc) map.get(info.root).services.push(svc);
  };
  for (const name of serviceNames) {
    const s = getService(ws, name);
    const info = repoInfo(root, path.resolve(root, s.path));
    if (!info) die(`Service "${name}" (${s.path}) is not in a git repository. Run "git init" there and make a first commit.`);
    if (info.rel.startsWith('..')) die(`Service "${name}" belongs to a git repo above the workspace (${info.root}). Put .pipeline/workspace.json at that repo's root.`);
    add(info, name);
  }
  const w = repoInfo(root, root); // specs, contracts, e2e live in the workspace repo (if it is one)
  if (w && !w.rel.startsWith('..')) add(w);
  // A repo must never see files of another repo nested inside it.
  const all = allRepoRoots(root, ws);
  for (const r of map.values()) {
    r.nested = all.filter((o) => o !== r.root && o.startsWith(r.root + path.sep)).map((o) => posix(path.relative(r.root, o)));
  }
  return [...map.values()];
}
function allRepoRoots(root, ws) {
  const set = new Set();
  for (const s of ws.services) {
    const abs = path.resolve(root, s.path);
    const info = fs.existsSync(abs) ? repoInfo(root, abs) : null;
    if (info) set.add(info.root);
  }
  return [...set];
}
// Paths registered as git submodules of a repo (from .gitmodules).
function submodulePaths(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.gitmodules'))) return [];
  const r = git(repoRoot, ['config', '-f', '.gitmodules', '--get-regexp', String.raw`^submodule\..*\.path$`], { allowFail: true });
  return r.status === 0 ? r.stdout.trim().split('\n').filter(Boolean).map((l) => cleanPath(l.split(/\s+/).slice(1).join(' '))) : [];
}
// Pathspec for "this repo, minus .pipeline and minus nested repos".
// Nested repos already in .gitignore need no exclude (git refuses pathspecs naming ignored paths).
function scope(r, extra = []) {
  if (!r._nestedSpecs) {
    r._nestedSpecs = (r.nested ?? [])
      .filter((n) => git(r.root, ['check-ignore', '-q', '--no-index', n], { allowFail: true }).status !== 0)
      .map((n) => `:(exclude)${n}`);
  }
  return ['.', PIPELINE_EXCLUDE, ...r._nestedSpecs, ...extra];
}
function auditSpecs(ws) {
  const extra = [...(ws.audit?.exclude ?? [])];
  if (ws.e2e?.path) extra.push(`${cleanPath(ws.e2e.path)}/**`);
  if (ws.e2eMobile?.path) extra.push(`${cleanPath(ws.e2eMobile.path)}/**`);
  return [...AUDIT_EXCLUDES, ...extra].map((p) => `:(exclude,glob)${p}`);
}
// Make untracked files visible to `git diff` without really staging them.
function withIntentToAdd(repo, specs, fn) {
  const untracked = git(repo.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope(repo, specs)])
    .stdout.split('\0').filter(Boolean);
  for (const c of chunks(untracked, 200)) git(repo.root, ['add', '--intent-to-add', '--', ...c]);
  try { return fn(); }
  finally { for (const c of chunks(untracked, 200)) git(repo.root, ['reset', '-q', '--', ...c], { allowFail: true }); }
}
function repoDiff(repo, specs, { names = false } = {}) {
  const prefix = repo.rel ? `${repo.rel}/` : '';
  return withIntentToAdd(repo, specs, () => {
    const patch = git(repo.root, ['diff', repo.base, '--unified=8', '--no-color', '--no-ext-diff',
      `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`, '--', ...scope(repo, specs)]).stdout;
    const files = names
      ? git(repo.root, ['diff', repo.base, '--name-only', '--', ...scope(repo, specs)]).stdout.split('\n').filter(Boolean).map((f) => prefix + f)
      : [];
    return { patch, files };
  });
}
const fingerprint = (st, specs) => sha(st.repos.map((r) => `${r.key}\n${repoDiff(r, specs).patch}`).join('\n\0\n'));

// ---------------------------------------------------------------- state
const taskDir = (root, id) => path.join(root, '.pipeline', id);
const statePath = (root, id) => path.join(taskDir(root, id), 'state.json');
const tasksPath = (root) => path.join(root, '.pipeline', 'tasks.json');
function loadState(root, id) {
  if (!fs.existsSync(statePath(root, id))) die(`Task "${id}" is not started. Run: ${PL} start ${id} <services>`);
  return readJson(statePath(root, id));
}
const saveState = (root, st) => writeJson(statePath(root, st.id), { ...st, repos: st.repos.map(({ _nestedSpecs, ...r }) => r) });
function updateTask(root, id, patch) {
  const db = readJson(tasksPath(root), { tasks: [] });
  let t = db.tasks.find((x) => x.id === id);
  if (!t) { t = { id, stage: 0, status: 'IN_PROGRESS', loops: {}, note: null }; db.tasks.push(t); }
  Object.assign(t, patch, { updatedAt: now() });
  writeJson(tasksPath(root), db);
  return t;
}
function verdictOf(root, id, file) {
  const p = path.join(taskDir(root, id), file);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')).verdict ?? '?'; } catch { return 'INVALID'; }
}

/** Режим гілок: 'current' (типово) — комітимо в поточну гілку; 'feature' — окрема гілка feat/<id>. */
function branchMode(ws) { return ws.pipeline?.branchMode === 'feature' ? 'feature' : 'current'; }

// ------------------------------------------------------------- commands
function cmdStart({ pos, flags }) {
  const [id, svcArg] = pos;
  if (!id || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || id === 'adhoc') die('Usage: start <task-id in kebab-case> <service,service|all> [--no-qa] [--allow-dirty]');
  if (!svcArg) die('List affected services, e.g. "users,web" or "all"');
  const { root, ws } = loadWorkspace();
  if (fs.existsSync(statePath(root, id))) die(`Task "${id}" already exists. Use /resume ${id} or choose another id.`);
  const services = svcArg === 'all' ? ws.services.map((s) => s.name) : [...new Set(svcArg.split(',').map((s) => s.trim()).filter(Boolean))];
  services.forEach((n) => getService(ws, n));
  const repos = groupRepos(root, ws, services);
  const own = branchMode(ws) === 'feature'; // 'feature': окрема гілка feat/<id>; типово 'current': працюємо в поточній гілці кожного репозиторію
  const branch = `${ws.pipeline?.branchPrefix ?? 'feat/'}${id}`;

  for (const r of repos) { // check everything before touching anything
    if (git(r.root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true }).status !== 0) die(`${label(r)}: no commits yet — make an initial commit first.`);
    const dirty = gitOut(r.root, ['status', '--porcelain', '--', ...scope(r)]);
    if (dirty && !flags['allow-dirty']) die(`${label(r)} has uncommitted changes:\n${dirty}\nCommit or stash them first (or pass --allow-dirty).`);
    if (own && git(r.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { allowFail: true }).status === 0) die(`${label(r)}: branch ${branch} already exists.`);
    if (!own && gitOut(r.root, ['rev-parse', '--abbrev-ref', 'HEAD']) === 'HEAD') die(`${label(r)}: detached HEAD — switch to a branch first (git switch <branch>); the work is committed to the current branch.`);
  }
  for (const r of repos) {
    r.base = gitOut(r.root, ['rev-parse', 'HEAD']);
    r.fromBranch = gitOut(r.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (own) { r.branch = branch; git(r.root, ['checkout', '-q', '-b', branch]); }
    else r.branch = r.fromBranch; // без нової гілки: працюємо там, де користувач зараз
  }
  const qa = flags['no-qa'] ? [] : qaTargets(ws, services);
  saveState(root, { id, services, repos, qa, createdAt: now() });
  updateTask(root, id, { services, branch: own ? branch : [...new Set(repos.map((r) => r.branch))].join(', '), stage: 1, status: 'IN_PROGRESS', loops: {}, note: null });
  log(own ? `✔ Task ${id} started on new branch ${branch}` : `✔ Task ${id} started — working in the current branch (no new branch created)`);
  for (const r of repos) log(`  ${label(r).padEnd(28)} branch ${r.branch}  base ${r.base.slice(0, 8)}  services: ${r.services.join(', ') || '— (specs/contracts/e2e)'}`);
  if (!own) for (const r of repos) if (/^(main|master|production|prod|release)$/.test(r.branch)) log(`⚠ ${label(r)} is on "${r.branch}" — the commit will go straight there. Switch branch first if that is not what you want.`);
  log(`  QA: ${qa.length ? qa.map((q) => (q === 'web' ? 'web → team-qa' : 'mobile → team-qa-mobile')).join(', ') : 'skipped (--no-qa)'}`);
}
// Which QA agents a task needs: web for web frontends, mobile for apps;
// backend-only tasks are tested through whatever e2e kind the workspace has.
function qaTargets(ws, services) {
  const types = services.map((n) => getService(ws, n).type);
  const t = new Set();
  if (types.includes('frontend')) t.add('web');
  if (types.includes('mobile')) t.add('mobile');
  if (!t.size) {
    if (ws.e2e?.path) t.add('web');
    else if (ws.e2eMobile?.path) t.add('mobile');
  }
  return [...t];
}
const QA_FILES = { web: 'qa.json', mobile: 'qa-mobile.json' };

function cmdDiff({ pos }) {
  const id = pos[0] ?? die('Usage: diff <task-id|adhoc>');
  const { root, ws } = loadWorkspace();
  let st;
  if (id === 'adhoc') { // audit current uncommitted work against HEAD, no branches
    const repos = groupRepos(root, ws, ws.services.map((s) => s.name));
    for (const r of repos) r.base = 'HEAD';
    st = { id, services: ws.services.map((s) => s.name), repos, adhoc: true, createdAt: now() };
  } else st = loadState(root, id);

  const specs = auditSpecs(ws);
  const parts = st.repos.map((r) => ({ r, ...repoDiff(r, specs, { names: true }) }));
  const patch = parts.map((p) => p.patch).filter(Boolean).join('\n');
  const files = parts.flatMap((p) => p.files);
  const dir = taskDir(root, id);
  fs.mkdirSync(dir, { recursive: true });
  // попередній звіт претестера лишається поруч (review.prev.json), щоб наступний раунд бачив, що вже було знайдено
  const oldReview = reviewFile(dir);
  if (oldReview) { fs.copyFileSync(path.join(dir, oldReview), path.join(dir, 'review.prev.json')); fs.rmSync(path.join(dir, oldReview)); }
  fs.writeFileSync(path.join(dir, 'diff.patch'), patch ? patch + '\n' : '');
  fs.writeFileSync(path.join(dir, 'changed_files.txt'), files.length ? files.join('\n') + '\n' : '');
  st.auditHash = sha(parts.map((p) => `${p.r.key}\n${p.patch}`).join('\n\0\n'));
  st.diffAt = now();
  saveState(root, st);

  const lines = patch ? patch.split('\n').length : 0;
  log(`✔ diff: .pipeline/${id}/diff.patch (${lines} lines, ${files.length} files, ${st.repos.length} repo(s))`);
  log(`  files: .pipeline/${id}/changed_files.txt`);
  if (!files.length) log('  (no changes)');
  const max = ws.audit?.maxDiffLines ?? 3000;
  if (lines > max) log(`⚠ diff is larger than ${max} lines — consider splitting the task; audit quality drops on huge diffs.`);
}

function cmdVerify({ pos, flags }) {
  const id = pos[0] ?? die('Usage: verify <task-id> [service,service]');
  const { root, ws } = loadWorkspace();
  const st = loadState(root, id);
  const names = pos[1] ? pos[1].split(',') : st.services;
  const only = typeof flags.only === 'string' ? flags.only.split(',').map((x) => x.trim()) : null;
  const steps = (ws.pipeline?.verifySteps ?? ['lint', 'typecheck', 'test', 'build']).filter((x) => !only || only.includes(x));
  const timeout = (ws.pipeline?.stepTimeoutSec ?? 900) * 1000;
  const logFile = path.join(taskDir(root, id), 'verify.log');
  const results = [];
  let failed = null;

  if (commentsEnforced(ws) && (!only || only.includes('comments'))) { // project convention: every function/variable has a comment in the chosen language
    process.stdout.write(`▶ comments (${commentLanguage(ws).name}) … `);
    const v = checkComments(root, ws, st, names);
    if (v.length) {
      log(`FAIL (${v.length})`);
      const owners = [...new Set(v.map((x) => `${x.agent}${x.service ? `:${x.service}` : ''}`))];
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, `# comments check: ${v.length} violation(s)\n${formatViolations(v)}\n`);
      log(formatViolations(v.slice(0, 25)));
      failed = { service: owners.join(', '), owners, path: null, step: 'comments', command: `${PL} comments ${id} <service>` };
      results.push({ service: '*', step: 'comments', status: 'failed', count: v.length });
    } else { log('ok'); results.push({ service: '*', step: 'comments', status: 'passed' }); }
  }

  outer: for (const name of failed ? [] : names) {
    const s = getService(ws, name);
    for (const step of steps) {
      const cmd = s.commands?.[step];
      if (!cmd) { results.push({ service: name, step, status: 'skipped' }); continue; }
      process.stdout.write(`▶ ${name} › ${step}: ${cmd} … `);
      const t0 = Date.now();
      const r = spawnSync(cmd, { cwd: path.resolve(root, s.path), shell: true, encoding: 'utf8', maxBuffer: 1 << 28, timeout,
        env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
      const ok = r.status === 0;
      log(ok ? `ok (${((Date.now() - t0) / 1000).toFixed(1)}s)` : r.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : `FAIL (exit ${r.status})`);
      results.push({ service: name, step, status: ok ? 'passed' : 'failed', ms: Date.now() - t0 });
      if (!ok) {
        const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim().split('\n').slice(-120);
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.writeFileSync(logFile, `# ${name} › ${step}: ${cmd}  (cwd: ${s.path})\n${out.join('\n')}\n`);
        failed = { service: name, path: s.path, step, command: cmd };
        log(out.slice(-25).join('\n'));
        break outer;
      }
    }
  }
  const ran = results.filter((r) => r.status !== 'skipped').length;
  const verdict = failed ? 'FAIL' : 'PASS';
  writeJson(path.join(taskDir(root, id), only || pos[1] ? 'verify-partial.json' : 'verify.json'), { // partial runs never count as the release gate
    partial: Boolean(only || pos[1]), only, services: names,
    task: id, verdict, failed, log: failed ? `.pipeline/${id}/verify.log` : null,
    warning: ran === 0 ? 'no verify commands configured for these services' : null,
    results, hash: failed ? null : fingerprint(st, [PIPELINE_EXCLUDE]), at: now(),
  });
  if (ran === 0) log('⚠ no lint/typecheck/test/build commands configured — nothing was really checked.');
  log(`${failed ? '✖' : '✔'} verify ${verdict}${failed ? ` — ${failed.service} › ${failed.step} (log: .pipeline/${id}/verify.log)` : ''}`);
  if (failed) process.exit(1);
}

// ---- рев'ю претестера: знахідки, раунди, компроміси (waive) ----
const SEVERITY_ALIAS = { critical: 'blocker', high: 'blocker', blocker: 'blocker', medium: 'major', major: 'major', low: 'minor', minor: 'minor', info: 'info' };

/** Файл звіту претестера: review.json (старі задачі — security.json). */
function reviewFile(dir) {
  for (const f of ['review.json', 'security.json']) if (fs.existsSync(path.join(dir, f))) return f;
  return null;
}

/** Номер поточного раунду рев'ю = кількість уже витрачених виправлень + 1. */
function reviewRound(root, id) {
  const t = readJson(tasksPath(root), { tasks: [] }).tasks.find((x) => x.id === id);
  return ((t?.loops?.review ?? t?.loops?.security ?? 0) + 1);
}

/**
 * Рахує «ефективний» вердикт рев'ю за знахідками (а не за словом агента):
 *  - blocker блокує завжди;
 *  - major блокує лише в перших раундах (pipeline.majorBlocksRounds, типово 2) — далі це технічний борг;
 *  - minor/info та pre_existing (код поза цим diff) не блокують ніколи;
 *  - знахідка з waiver (прийнятий компроміс) не блокує.
 */
function reviewState(root, ws, st, id) {
  const dir = taskDir(root, id);
  const file = reviewFile(dir);
  const out = { file, round: reviewRound(root, id), blocking: [], waived: [], debt: [], notes: [], problems: [] };
  if (!file) { out.problems.push('review.json is missing — run the reviewer'); return out; }
  const rep = readJson(path.join(dir, file), null);
  if (!rep || !Array.isArray(rep.findings)) { out.problems.push(`${file} is invalid (no "findings" array)`); return out; }
  const majorRounds = ws.pipeline?.majorBlocksRounds ?? 2;
  for (const f of rep.findings) {
    const sev = SEVERITY_ALIAS[String(f.severity).toLowerCase()] ?? 'minor';
    const item = { ...f, severity: sev };
    const w = st.waivers?.[f.id];
    if (f.pre_existing || sev === 'minor' || sev === 'info') { out.notes.push(item); continue; }
    if (w && w.sig === `${f.file}|${f.category}`) { out.waived.push({ ...item, waiver: w }); continue; }
    if (sev === 'major' && out.round > majorRounds) { out.debt.push(item); continue; }
    out.blocking.push(item);
  }
  return out;
}

function cmdReview({ pos }) {
  const id = pos[0] ?? die('Usage: review <task-id>');
  const { root, ws } = loadWorkspace();
  const st = loadState(root, id);
  const r = reviewState(root, ws, st, id);
  if (r.problems.length) die(r.problems.join('; '), 1);
  log(`review round ${r.round}: ${r.blocking.length ? 'BLOCK' : 'PASS'} — blocking ${r.blocking.length}, accepted compromises ${r.waived.length}, tech debt ${r.debt.length}, notes ${r.notes.length}`);
  for (const f of r.blocking) log(`  ✖ ${f.id} [${f.severity}] ${f.file ?? '?'}:${f.line ?? '?'} ${f.category ?? ''} — ${f.problem ?? f.impact ?? ''}`);
  for (const f of r.waived) log(`  ⚖ ${f.id} accepted by ${f.waiver.by}: ${f.waiver.reason}`);
  for (const f of r.debt) log(`  ⏳ ${f.id} [major → debt, round ${r.round}] ${f.file ?? '?'} — ${f.problem ?? ''}`);
  if (r.blocking.length) process.exit(1);
}

/** Прийняти компроміс по знахідці: ПМ — лише для major; для blocker потрібна згода користувача (--by user). */
function cmdWaive({ pos, flags }) {
  const [id, fid] = pos;
  if (!id || !fid) die('Usage: waive <task-id> <FINDING-ID> --reason "<why this is acceptable>" [--by pm|user]');
  const reason = typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason.trim() : die('--reason is required (what is accepted instead, and why)');
  const by = flags.by === 'user' ? 'user' : 'pm';
  const { root } = loadWorkspace();
  const st = loadState(root, id);
  const dir = taskDir(root, id);
  const rep = readJson(path.join(dir, reviewFile(dir) ?? 'review.json'), null) ?? die('No review report for this task');
  const f = rep.findings?.find((x) => x.id === fid) ?? die(`No finding "${fid}" in the review report`);
  const sev = SEVERITY_ALIAS[String(f.severity).toLowerCase()] ?? 'minor';
  if (sev === 'blocker' && by !== 'user') die(`${fid} is a blocker — only the user can accept it. Ask the user, then run again with --by user`, 2);
  st.waivers = { ...(st.waivers ?? {}), [fid]: { sig: `${f.file}|${f.category}`, reason, by, at: now() } };
  saveState(root, st);
  log(`✔ ${fid} accepted as a compromise by ${by}: ${reason}`);
}

function cmdCommit({ pos, flags }) {
  const id = pos[0] ?? die('Usage: commit <task-id> -m "<conventional commit message>"');
  const msg = typeof flags.m === 'string' ? flags.m.trim() : die('Commit message required: -m "feat(scope): summary"');
  if (!/^(feat|fix|refactor|perf|chore|docs|test|build|ci|style)(\([^)]+\))?!?: .+/.test(msg.split('\n')[0])) {
    die('Message must follow Conventional Commits, e.g. "feat(users): add password reset"');
  }
  const { root, ws } = loadWorkspace();
  const st = loadState(root, id);
  if (st.adhoc) die('adhoc audits cannot be committed');
  const dir = taskDir(root, id);

  const problems = [];
  const rv = reviewState(root, ws, st, id);
  if (rv.problems.length) problems.push(...rv.problems);
  else {
    if (rv.blocking.length) problems.push(`review has ${rv.blocking.length} open blocking finding(s): ${rv.blocking.map((f) => f.id).join(', ')} — fix them or accept a compromise (waive)`);
    if (!st.diffAt || fs.statSync(path.join(dir, rv.file)).mtimeMs < Date.parse(st.diffAt)) problems.push(`${rv.file} is older than the last diff — re-run the reviewer`);
  }
  if (st.design === 'yes') problems.push(`the task needs a designer and the design is not marked done: call team-designer, then ${PL} mark ${id} design=done`);
  const targets = Array.isArray(st.qa) ? st.qa : st.qa === 'skip' ? [] : ['web'];
  for (const t of targets) {
    const qa = readJson(path.join(dir, QA_FILES[t]), null);
    if (qa?.verdict !== 'PASS') problems.push(`${QA_FILES[t]} verdict is ${qa?.verdict ?? 'missing'} (need PASS)`);
    if (t === 'mobile') {
      const app = st.services.map((n) => getService(ws, n)).find((x) => x.type === 'mobile') ?? ws.services.find((x) => x.type === 'mobile');
      const seen = journalPlatforms(root, id);
      for (const p of app ? platformsFor(ws, app, st.depth ?? taskDepth(root, ws, id)) : []) if (!seen.has(p)) problems.push(`no simulator session for ${p} (required for this depth): ${PL} eyes start mobile --platform ${p}`);
    }
  }
  const ver = readJson(path.join(dir, 'verify.json'), null);
  if (ver?.verdict !== 'PASS') problems.push(`verify.json verdict is ${ver?.verdict ?? 'missing'} (need PASS)`);
  if (!problems.length) {
    if (fingerprint(st, auditSpecs(ws)) !== st.auditHash) problems.push('code changed after the security audit — run diff + audit again');
    const full = fingerprint(st, [PIPELINE_EXCLUDE]);
    if (full !== ver.hash) problems.push('code changed after verify — run verify again');
    for (const t of targets) {
      const kind = t === 'web' ? 'qa' : 'qa-mobile';
      const stamp = st.stamps?.[kind];
      if (!stamp) problems.push(`${kind} result is not stamped (QA agent must run: ${PL} stamp ${id} ${kind})`);
      else if (stamp.hash !== full) problems.push(`code changed after ${kind === 'qa' ? 'web' : 'mobile'} tests — re-run them (/test)`);
      else if (st.depth && stamp.depth && stamp.depth !== st.depth) problems.push(`QA depth changed to "${st.depth}" after ${kind} was tested at "${stamp.depth}" — test again at the new depth`);
    }
  }
  if (problems.length) die(`Commit refused:\n  - ${problems.join('\n  - ')}`, 2);

  for (const r of st.repos) {
    const cur = gitOut(r.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (cur !== r.branch) die(`${label(r)} is on "${cur}", expected "${r.branch}"`);
  }
  const forbidden = (f) => (/(^|\/)\.env(\.[^/]*)?$/.test(f) && !/\.env\.(example|sample|template)$/.test(f))
    || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(f) || /(^|\/)id_(rsa|ed25519|ecdsa)$/.test(f);
  const limit = (ws.pipeline?.maxFileSizeKb ?? 1024) * 1024;

  const staged = new Map();
  const bad = [];
  const unstageAll = () => { for (const r of st.repos) git(r.root, ['reset', '-q'], { allowFail: true }); };
  for (const r of st.repos) { // stage + check every repo before committing any
    const add = git(r.root, ['add', '-A', '--', ...scope(r)], { allowFail: true });
    if (add.status !== 0) { unstageAll(); die(`${label(r)}: git add failed\n${add.stderr.trim()}`); }
    const files = gitOut(r.root, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
    staged.set(r.root, files);
    for (const f of files) {
      const abs = path.join(r.root, f);
      if (forbidden(f) || (fs.existsSync(abs) && fs.statSync(abs).size > limit)) bad.push(`${label(r)}/${f}`);
    }
  }
  if (bad.length) {
    unstageAll();
    die(`Refusing to commit secrets or oversized files:\n  ${bad.join('\n  ')}\nAdd them to .gitignore or remove them, then re-run verify and commit.`, 2);
  }
  const commits = [];
  for (const r of st.repos) {
    let files = staged.get(r.root);
    // Parent repo with submodules: record the new commits of the sub-repos of this task.
    const bumped = submodulePaths(r.root).filter((p) => st.repos.some((o) => o !== r && o.root === path.join(r.root, p) && commits.some((c) => c.repo === label(o))));
    if (bumped.length) {
      git(r.root, ['add', '--', ...bumped]);
      files = gitOut(r.root, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
      log(`  ${label(r)}: updating submodule pointers → ${bumped.join(', ')}`);
    }
    if (!files.length) { log(`  ${label(r)}: nothing to commit`); continue; }
    const c = git(r.root, ['commit', '-q', '-F', '-'], { input: `${msg}\n\nTask: ${id}\n`, allowFail: true });
    if (c.status !== 0) {
      st.commits = commits; saveState(root, st);
      die(`${label(r)}: git commit failed (a git hook?)\n${(c.stderr || c.stdout).trim()}\nAlready committed: ${commits.map((x) => `${x.repo} ${x.sha.slice(0, 8)}`).join(', ') || 'none'}. Fix and re-run commit.`);
    }
    const hash = gitOut(r.root, ['rev-parse', 'HEAD']);
    commits.push({ repo: label(r), sha: hash, files: files.length });
    log(`✔ ${label(r)}: ${hash.slice(0, 8)} on ${r.branch} (${files.length} files)`);
  }
  st.commits = commits; st.committedAt = now(); saveState(root, st);
  updateTask(root, id, { stage: 5, status: 'DONE', note: `committed in ${commits.length} repo(s)` });
  log('Nothing was pushed. Review and push yourself, or run a deploy step.');
}

function cmdRollback({ pos }) {
  const id = pos[0] ?? die('Usage: rollback <task-id>');
  const { root } = loadWorkspace();
  const st = loadState(root, id);
  const tag = `team-kit-rollback-${id}-${Date.now()}`;
  for (const r of st.repos) {
    const dirty = gitOut(r.root, ['status', '--porcelain', '--', ...scope(r)]);
    if (dirty) git(r.root, ['stash', 'push', '--include-untracked', '-q', '-m', tag, '--', ...scope(r)]);
    const back = r.fromBranch && r.fromBranch !== 'HEAD' ? r.fromBranch : r.base;
    if (back && gitOut(r.root, ['rev-parse', '--abbrev-ref', 'HEAD']) !== back) git(r.root, ['checkout', '-q', back]);
    log(`↺ ${label(r)}: ${dirty ? `changes stashed as "${tag}"` : 'no uncommitted changes'}; on ${back}${back === r.branch ? '' : `; branch ${r.branch} kept`}`);
  }
  st.rolledBackAt = now(); st.stash = tag; saveState(root, st);
  updateTask(root, id, { status: 'FAILED', note: `rolled back (stash: ${tag})` });
  log(`Recover: ${st.repos[0]?.branch && st.repos[0].branch !== st.repos[0].fromBranch ? `git checkout ${st.repos[0].branch} && ` : ''}git stash list | grep ${id} && git stash pop <stash@{n}>`);
}

/** Розділи, які мусить мати документ дизайну, щоб розробник не вгадував (docs/design/<id>.md). */
const DESIGN_SECTIONS = [['Summary', /summary|огляд|ідея/i], ['Tokens', /tokens|токени/i], ['Screens', /screens|екрани/i], ['States', /states|стани/i], ['Visual acceptance', /visual acceptance|visual criteria|візуальн/i]];
/** Перевіряє документ дизайну: файл існує й має всі обовʼязкові розділи. Повертає список проблем. */
function designProblems(root, id) {
  const file = path.join(root, 'docs', 'design', `${id}.md`);
  if (!fs.existsSync(file)) return [`docs/design/${id}.md does not exist (the designer writes it)`];
  const heads = [...fs.readFileSync(file, 'utf8').matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1]);
  return DESIGN_SECTIONS.filter(([, re]) => !heads.some((h) => re.test(h))).map(([n]) => `docs/design/${id}.md has no "${n}" section`);
}
function cmdMark({ pos }) {
  const [id, ...kv] = pos;
  if (!id || !kv.length) die('Usage: mark <task-id> [stage=<n>] [status=IN_PROGRESS|BLOCKED|DONE|FAILED] [loop=<review|qa|verify>] [depth=smoke|deep|exhaustive] [design=yes|no|done] [complexity=S|M|L] [qa=none|auto] [note=<text>]');
  const { root, ws } = loadWorkspace();
  const db = readJson(tasksPath(root), { tasks: [] });
  const cur = db.tasks.find((t) => t.id === id) ?? die(`Unknown task "${id}"`);
  const patch = {};
  let loopName = null;
  for (const pair of kv) {
    const i = pair.indexOf('=');
    if (i < 1) die(`Bad argument "${pair}" (expected key=value)`);
    const k = pair.slice(0, i); const v = pair.slice(i + 1);
    if (k === 'stage') patch.stage = Number(v);
    else if (k === 'status') { if (!STATUSES.includes(v)) die(`status must be one of ${STATUSES.join(', ')}`); patch.status = v; }
    else if (k === 'note') patch.note = v;
    else if (k === 'loop') loopName = v;
    else if (k === 'depth') {
      if (!DEPTHS[v]) die(`depth must be one of ${Object.keys(DEPTHS).join(', ')}`);
      patch.depth = v;
      const st = loadState(root, id); st.depth = v; saveState(root, st);
    }
    else if (k === 'complexity') {
      const c = v.toUpperCase();
      if (!['S', 'M', 'L'].includes(c)) die('complexity must be S | M | L');
      patch.complexity = c;
      const st = loadState(root, id); st.complexity = c; saveState(root, st);
    }
    else if (k === 'design') {
      if (!['yes', 'no', 'done'].includes(v)) die('design must be yes | no | done');
      if (v === 'done') { const bad = designProblems(root, id); if (bad.length) die(`Design is not ready for the developers:\n  - ${bad.join('\n  - ')}`, 2); }
      const st = loadState(root, id); st.design = v; saveState(root, st);
      patch.design = v;
    }
    else if (k === 'qa') { // користувач вирішив: тестувальник для цієї задачі не потрібен (none) або знову потрібен (auto)
      if (!['none', 'auto'].includes(v)) die('qa must be none | auto');
      const st = loadState(root, id);
      st.qa = v === 'none' ? [] : qaTargets(ws, st.services);
      saveState(root, st);
      log(v === 'none' ? 'QA для цієї задачі вимкнено (воріт тестувальника не буде).' : `QA ввімкнено: ${st.qa.join(', ') || 'нічого не потрібно'}`);
    }
    else die(`Unknown key "${k}"`);
  }
  if (loopName) {
    const loops = { ...(cur.loops ?? {}) };
    loops[loopName] = (loops[loopName] ?? 0) + 1;
    patch.loops = loops;
    const max = ws.pipeline?.maxLoops ?? 3;
    if (loops[loopName] > max) {
      updateTask(root, id, { ...patch, status: 'BLOCKED', note: `loop limit reached: ${loopName}` });
      log(`LOOP_LIMIT ${loopName}: ${max} fix rounds already used. Stop fixing — run rollback and report to the user.`);
      process.exit(3);
    }
    log(`fix round ${loopName}: ${loops[loopName]}/${max}`);
  }
  const t = updateTask(root, id, patch);
  log(`✔ ${id}: stage ${t.stage} ${t.status}${t.depth ? `, QA depth ${t.depth}` : ''}${t.note ? ` — ${t.note}` : ''}`);
}

function cmdStatus() {
  const { root } = loadWorkspace();
  const db = readJson(tasksPath(root), { tasks: [] });
  if (!db.tasks.length) return log('No tasks yet.');
  log(`host: ${detectHost().host ?? 'unknown'}`);
  table(['task', 'cx', 'stage', 'status', 'services', 'loops', 'review', 'qa', 'verify', 'note'], db.tasks.map((t) => [
    t.id, t.complexity ?? '-', t.stage, t.status, (t.services ?? []).join(','),
    Object.entries(t.loops ?? {}).map(([k, v]) => `${k}:${v}`).join(' ') || '—',
    (verdictOf(root, t.id, 'review.json') ?? verdictOf(root, t.id, 'security.json') ?? '-'), verdictOf(root, t.id, 'qa.json') ?? '-', verdictOf(root, t.id, 'verify.json') ?? '-',
    t.note ?? '',
  ]));
}

// ------------------------------------------------- ШІ-хост: визначення, моделі за складністю
/** ШІ-середовища, у яких працює набір. Ролі й команди в усіх однакові, відрізняється лише спосіб виклику (PIPELINE.md → Host). */
const HOSTS = {
  claude: { label: 'Claude Code', bin: 'claude', env: ['CLAUDECODE', 'CLAUDE_CODE', 'CLAUDE_CODE_ENTRYPOINT'] },
  gemini: { label: 'Gemini (Antigravity agy)', bin: 'agy', env: ['GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_PROJECT_ID'] },
  codex: { label: 'Codex (ChatGPT)', bin: 'codex', env: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI'] },
};
/** Визначає ШІ, у якому виконується команда: --host, змінна TEAM_KIT_HOST, інакше ознаки в оточенні (їх виставляє сам CLI). */
function detectHost(flagHost) {
  const forced = String(flagHost ?? process.env.TEAM_KIT_HOST ?? '').toLowerCase();
  if (forced) {
    if (!HOSTS[forced]) die(`Невідомий хост "${forced}": ${Object.keys(HOSTS).join(' | ')}`);
    return { host: forced, via: flagHost ? '--host' : 'TEAM_KIT_HOST', all: [forced] };
  }
  const seen = Object.entries(HOSTS).filter(([, d]) => d.env.some((k) => process.env[k])).map(([h]) => h);
  return { host: seen[0] ?? null, via: seen[0] ? HOSTS[seen[0]].env.find((k) => process.env[k]) : null, all: seen };
}
/** Рівні моделей: fast — дешева й швидка, std — основна робоча, deep — найсильніша (для складного й критичного). */
const MODEL_MATRIX = {
  'team-scout': { S: 'fast', M: 'fast', L: 'fast' },
  'team-backend': { S: 'std', M: 'std', L: 'std' },
  'team-frontend': { S: 'std', M: 'std', L: 'std' },
  'team-mobile': { S: 'std', M: 'std', L: 'std' },
  'team-reviewer': { S: 'std', M: 'std', L: 'deep' },
  'team-designer': { S: 'std', M: 'deep', L: 'deep' },
  'team-qa': { S: 'std', M: 'std', L: 'std' },
  'team-qa-mobile': { S: 'std', M: 'std', L: 'std' },
};
/** Назви моделей за замовчуванням для кожного ШІ. null = не передавати --model (CLI візьме свою модель). Змінюється без правки коду: див. tierModel. */
const TIER_DEFAULTS = {
  claude: { fast: 'haiku', std: 'sonnet', deep: 'opus' },
  gemini: { fast: 'gemini-4-hydrogen-medium', std: 'gemini-4-hydrogen-high', deep: 'gemini-4-neon-high' },
  codex: { fast: null, std: null, deep: null },
};
/** Модель для рівня на хості: workspace.json → models.<хост>.<рівень>, потім ~/.claude/team-kit-models.json, потім значення за замовчуванням. */
function tierModel(host, tier, ws) {
  const user = readJson(path.join(os.homedir(), '.claude', 'team-kit-models.json'), {});
  const v = ws?.models?.[host]?.[tier] ?? user?.[host]?.[tier];
  return v !== undefined ? v : (TIER_DEFAULTS[host]?.[tier] ?? null);
}
/** Рівень моделі ролі для складності задачі (S/M/L); --core піднімає backend до deep. */
const tierOf = (agent, cx, core = false) => (agent === 'team-backend' && core ? 'deep' : (MODEL_MATRIX[agent] ?? die(`Unknown agent "${agent}". Known: ${Object.keys(MODEL_MATRIX).join(', ')}`))[cx]);

/** pl who [--host h]: у якому ШІ ми працюємо і як тут викликати ролі. */
function cmdWho({ flags }) {
  const d = detectHost(flags.host);
  if (!d.host) {
    log('HOST: unknown');
    log('Не вдалося визначити ШІ за змінними оточення. Ти знаєш, у якому ШІ працюєш (Claude / Gemini / Codex): передавай --host <назва> у `model` і `run` (або задай TEAM_KIT_HOST).');
    return;
  }
  log(`HOST: ${d.host} (${HOSTS[d.host].label}; ${d.via})`);
  if (d.all.length > 1) log(`⚠ знайдено ознаки кількох ШІ (${d.all.join(', ')}): якщо хост визначено хибно, задай TEAM_KIT_HOST або --host`);
  if (d.host === 'claude') log(`Ролі: сабагенти (Agent tool), параметр model із \`${PL} model <agent> <id>\`. Питання мені: AskUserQuestion.`);
  else log(`Ролі: \`${PL} run <agent> <id> --prompt "<той самий текст виклику>"\` (довгі: --bg, потім \`${PL} run-wait\`); модель підбирається сама. Питання мені: звичайним текстом із нумерованими варіантами, і чекай відповіді.`);
  log(`Моделі за складністю: ${PL} model all`);
}

/** pl model <agent> [<task-id>] [--core] [--host h] | pl model all [<task-id>]: яку модель брати ролі (на Claude це параметр model сабагента). */
function cmdModel({ pos, flags }) {
  const root = findRoot(process.cwd());
  const ws = root ? readJson(path.join(root, MANIFEST_REL), {}) : {};
  const host = detectHost(flags.host).host ?? 'claude';
  const wantAll = pos[0] === 'all' || flags.all;
  const agent = wantAll ? null : (pos[0] ?? die('Usage: model <agent> [<task-id>] [--core] [--host h]   |   model all [<task-id>]'));
  const id = (wantAll ? pos[1] : pos[1]) ?? (root ? currentTaskId(root) : null);
  const st = root && id && fs.existsSync(statePath(root, id)) ? readJson(statePath(root, id)) : null;
  const cx = st?.complexity ?? 'M';
  if (wantAll) {
    log(`host ${detectHost(flags.host).host ?? 'unknown (приймаю claude)'} · complexity ${cx}${st?.complexity ? '' : ' (not set, default M)'}`);
    return table(['agent', 'tier', 'model'], Object.keys(MODEL_MATRIX).map((a) => [a, tierOf(a, cx), tierModel(host, tierOf(a, cx), ws) ?? 'CLI default']));
  }
  log(tierModel(host, tierOf(agent, cx, Boolean(flags.core)), ws) ?? 'default'); // лише назва: ПМ підставляє її в параметр model
}

/** pl resume-info <id>: що лишилось недобитим після обриву (ліміт, зміна провайдера): етап, гілки, незакомічені правки, стан воріт. */
function cmdResumeInfo({ pos }) {
  const { root } = loadWorkspace();
  const id = pos[0] ?? currentTaskId(root) ?? die('Usage: resume-info <task-id>');
  const st = loadState(root, id);
  const t = (readJson(tasksPath(root), { tasks: [] }).tasks.find((x) => x.id === id)) ?? {};
  log(`task ${id}: stage ${t.stage ?? '?'}, ${t.status ?? '?'}, complexity ${st.complexity ?? 'not set'}, design ${st.design ?? 'not set'}, QA depth ${st.depth ?? 'not set'}`);
  log(`now running in: ${detectHost().host ?? 'unknown'} (задачу можна продовжити в будь-якому ШІ: /resume ${id}, стан лежить у .pipeline/${id}/)`);
  log(`gates: review ${verdictOf(root, id, 'review.json') ?? '-'} · qa ${verdictOf(root, id, 'qa.json') ?? verdictOf(root, id, 'qa-mobile.json') ?? '-'} · verify ${verdictOf(root, id, 'verify.json') ?? '-'}`);
  let dirty = false;
  for (const r of st.repos) {
    const cur = gitOut(r.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const files = git(r.root, ['status', '--short'], { allowFail: true }).stdout?.trim() ?? '';
    const stat = git(r.root, ['diff', '--stat', 'HEAD'], { allowFail: true }).stdout?.trim() ?? '';
    log(`\n${label(r)}: branch ${cur}${cur === r.branch ? '' : ` ✖ expected ${r.branch}`}`);
    if (files) { dirty = true; log(`  uncommitted changes:\n${files.split('\n').map((l) => `    ${l}`).join('\n')}`); if (stat) log(`  ${stat.split('\n').pop()}`); }
    else log('  clean (nothing uncommitted)');
  }
  const specFile = `docs/specs/${id}.md`;
  log(`\nspec: ${fs.existsSync(path.join(root, specFile)) ? specFile : 'MISSING'}${fs.existsSync(path.join(root, 'docs', 'design', `${id}.md`)) ? ` · design: docs/design/${id}.md` : ''}`);
  if (dirty && (t.stage ?? 0) <= 2) log('→ BUILD was interrupted: pass the listed files to the developer as context ("check the unfinished changes and finish them per the spec"); do not start from scratch and do not overwrite silently.');
  else if (dirty) log('→ code changed after earlier stages: re-run the stale gates (diff → review → QA → verify) before /commit.');
  else log('→ nothing uncommitted: continue from the first stage whose gate has not passed.');
}

// ------------------------------------------------------------ iPhone Duo (складаний iPhone)
/** Базові нативні пакети для Duo: хінж, безпечні зони, смуга статусу/панель, анімації панелі керування. */
const DUO_BASE = ['expo-hinge', 'react-native-safe-area-context', 'expo-status-bar', 'react-native-reanimated', 'react-native-worklets'];
/** Необовʼязкові пакети (за потреби задачі): точна геометрія згину/камери та двопанельні екрани SwiftUI. */
const DUO_OPTIONAL = ['react-native-reserved-regions', '@expo/ui'];
const DUO_SKILL = path.join(os.homedir(), '.claude', 'skills', 'iphone-duo', 'SKILL.md');
/** Чи ввімкнено режим Duo в маніфесті (workspace.json: targets.iphoneDuo). */
const duoOn = (ws) => ws?.targets?.iphoneDuo === true;
/** Мажорна версія з рядка semver на кшталт "~58.0.2" або "^58"; null, якщо не розпізнано. */
const majorOf = (v) => { const m = /(\d+)(?:\.\d+)*/.exec(String(v ?? '')); return m ? Number(m[1]) : null; };

/** Збирає стан готовності кожного мобільного сервісу: версія Expo SDK, наявні й відсутні пакети. */
function duoInspect(root, ws) {
  return ws.services.filter((s) => s.type === 'mobile').map((s) => {
    const dir = path.resolve(root, s.path);
    const pkg = readJson(path.join(dir, 'package.json'), null);
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
    const expo = deps.expo ? majorOf(deps.expo) : null;
    return {
      name: s.name, path: s.path, hasPackage: Boolean(pkg), expoSdk: expo, router: Boolean(deps['expo-router']),
      present: DUO_BASE.filter((d) => deps[d]), missing: DUO_BASE.filter((d) => !deps[d]),
      optionalPresent: DUO_OPTIONAL.filter((d) => deps[d]), optionalMissing: DUO_OPTIONAL.filter((d) => !deps[d]),
    };
  });
}
/** Версія Xcode (macOS) і наявність симулятора iPhone Duo; поза macOS повертає null-значення. */
function duoToolchain() {
  if (process.platform !== 'darwin') return { xcode: null, simulator: null };
  const v = run('xcodebuild', ['-version'], process.cwd(), { allowFail: true });
  const m = /Xcode\s+(\d+(?:\.\d+)*)/.exec(v.stdout ?? '');
  const sims = run('xcrun', ['simctl', 'list', 'devices', 'available'], process.cwd(), { allowFail: true });
  return { xcode: m ? m[1] : null, simulator: /iPhone Duo/i.test(sims.stdout ?? '') };
}
/** Xcode ≥ 27.1: порівняння версій «мажор.мінор». */
const xcodeOk = (v) => { if (!v) return false; const [a, b = 0] = v.split('.').map(Number); return a > 27 || (a === 27 && b >= 1); };

/** pl duo | pl duo on|off | pl duo setup [--service s] [--all] [--dry]: готовність до iPhone Duo, вмикання режиму й встановлення пакетів. */
function cmdDuo({ pos, flags }) {
  const { root, ws } = loadWorkspace();
  const sub = pos[0];
  const manifest = path.join(root, MANIFEST_REL);
  const setFlag = (on) => { const cur = readJson(manifest); cur.targets = { ...(cur.targets ?? {}), iphoneDuo: on }; writeJson(manifest, cur); };

  if (sub === 'on' || sub === 'off') { setFlag(sub === 'on'); return log(`✔ DUO: ${sub}${sub === 'on' ? `. Скіл для дизайнера й розробників: ${DUO_SKILL}` : ''}`); }

  const services = duoInspect(root, ws);
  if (sub === 'setup') {
    const list = flags.service ? services.filter((x) => x.name === flags.service) : services;
    if (!list.length) die('Немає мобільного сервісу для налаштування (додай --service <назва>)');
    for (const x of list) {
      if (!x.hasPackage) { log(`⚠ ${x.name}: немає package.json в ${x.path}, пропускаю`); continue; }
      if (x.expoSdk === null) { log(`⚠ ${x.name}: не Expo-проєкт (немає залежності expo). expo-hinge працює лише з Expo-модулями: спершу підключи expo (npx install-expo-modules), потім повтори. Пропускаю.`); continue; }
      if (x.expoSdk < 58) die(`${x.name}: Expo SDK ${x.expoSdk} < 58. iPhone Duo підтримує SDK 58 і Xcode 27.1. Оновлення SDK я автоматично не роблю: npx expo install expo@^58 --fix, потім повтори \`duo setup\`.`);
      const want = [...x.missing, ...(flags.all ? x.optionalMissing : [])];
      if (!want.length) { log(`✔ ${x.name}: усі пакети вже встановлені`); continue; }
      const cmd = ['expo', 'install', ...want];
      log(`${x.name}: npx ${cmd.join(' ')}   (у ${x.path})`);
      if (flags.dry) continue;
      const r = spawnSync('npx', cmd, { cwd: path.resolve(root, x.path), stdio: 'inherit', shell: process.platform === 'win32' });
      if (r.status !== 0) die(`${x.name}: встановлення завершилось з помилкою (код ${r.status}). Нічого не міняю далі.`, 2);
      log(`✔ ${x.name}: встановлено ${want.join(', ')}`);
    }
    if (!flags.dry) setFlag(true);
    return log(`${flags.dry ? '(сухий прогін) ' : ''}Це нативні модулі: потрібна НОВА нативна збірка (dev client / expo run:ios / EAS). Розробник її не запускає: запиши в NOTES «needs new native build», оркестратор скаже користувачу.`);
  }

  const tool = duoToolchain();
  const state = { duo: duoOn(ws), skill: fs.existsSync(DUO_SKILL), xcode: tool.xcode, xcodeOk: xcodeOk(tool.xcode), simulator: tool.simulator, services };
  if (flags.json) return log(JSON.stringify(state, null, 2));
  const looksReady = services.some((x) => x.present.includes('expo-hinge')) || (state.xcodeOk && state.simulator);
  log(state.duo ? 'DUO: on' : `DUO: off${looksReady ? '  (проєкт схожий на готовий до Duo: pl duo on)' : ''}`);
  if (!state.duo) return;
  log(state.skill ? `skill: ${DUO_SKILL}  ← прочитай його, якщо задача торкається мобільного UI` : '⚠ скіл не встановлено: запусти install.sh з кита (папка skills/iphone-duo)');
  log(`Xcode: ${tool.xcode ?? 'не знайдено (не macOS?)'}${tool.xcode ? (state.xcodeOk ? ' ✔ ≥ 27.1' : ' ✖ потрібен ≥ 27.1') : ''}  ·  симулятор iPhone Duo: ${tool.simulator === null ? '—' : tool.simulator ? 'є ✔' : 'немає ✖ (Xcode 27.1 → Device Hub)'}`);
  for (const x of services) {
    const sdk = x.expoSdk === null ? 'не Expo' : x.expoSdk >= 58 ? `Expo SDK ${x.expoSdk} ✔` : `Expo SDK ${x.expoSdk} ✖ (потрібен ≥ 58)`;
    log(`${x.name}: ${sdk}${x.router ? ' · expo-router ✔' : ' · expo-router немає (системна панель керування працює через Expo Router)'}`);
    log(x.missing.length ? `   NOT READY: не вистачає ${x.missing.join(', ')} → pl duo setup --service ${x.name}` : '   READY: базові пакети на місці');
    if (x.optionalMissing.length) log(`   за потреби: ${x.optionalMissing.join(', ')} (pl duo setup --all)`);
  }
}

function agentFor(type) {
  return { frontend: 'team-frontend', mobile: 'team-mobile', backend: 'team-backend', worker: 'team-backend', library: 'team-backend', infra: 'team-backend (infra)', other: 'orchestrator' }[type];
}
function cmdServices({ flags }) {
  const { root, ws } = loadWorkspace();
  let list = ws.services;
  if (flags.type) list = list.filter((s) => s.type === flags.type);
  if (flags.json) return log(JSON.stringify({ root: posix(root), contracts: ws.contracts ?? null, e2e: ws.e2e ?? null, e2eMobile: ws.e2eMobile ?? null, conventions: ws.conventions ?? null, services: list }, null, 2));
  log(`workspace: ${ws.name ?? path.basename(root)}  (${posix(root)})`);
  table(['service', 'type', 'path', 'uses', 'used by', 'agent'], list.map((s) => [s.name, s.type, s.path, (s.dependsOn ?? []).join(',') || '—', usedBy(ws, s.name).join(',') || '—', agentFor(s.type)]));
  if (ws.contracts?.path) log(`contracts: ${ws.contracts.path}${ws.contracts.codegen ? `  (codegen: ${ws.contracts.codegen})` : ''}`);
  if (ws.e2e?.path) log(`e2e web: ${ws.e2e.path}  (Playwright → team-qa)`);
  if (ws.e2eMobile?.path) log(`e2e mobile: ${ws.e2eMobile.path}  (Maestro on simulators → team-qa-mobile)`);
  if (commentsEnforced(ws)) log(`comments: ${commentLanguage(ws).name}, level "${ws.conventions.comments.level ?? 'all'}" — checked in verify`);
  const envs = Object.keys(ws.deploy?.environments ?? {});
  if (envs.length) log(`deploy: ${envs.map((e) => `${e}${ws.deploy.environments[e].requireApproval ? ' (approval)' : ''}`).join(', ')}`);
}

function ownerOf(ws, file) {
  const f = cleanPath(file);
  const under = (p) => p && (f === cleanPath(p) || f.startsWith(cleanPath(p) + '/'));
  if (ws.e2e?.path && under(ws.e2e.path)) return { agent: 'team-qa' };
  if (ws.e2eMobile?.path && under(ws.e2eMobile.path)) return { agent: 'team-qa-mobile' };
  if (ws.contracts?.path && under(ws.contracts.path)) return { agent: 'orchestrator', why: 'contracts' };
  let best = null;
  for (const s of ws.services) {
    const p = cleanPath(s.path);
    if ((p === '' || p === '.' || under(p)) && (!best || p.length > best.p.length)) best = { s, p };
  }
  const isInfra = /(^|\/)(Dockerfile[^/]*|\.dockerignore|(docker-)?compose[^/]*\.ya?ml)$/.test(f) || /^\.(github|gitlab)\//.test(f) || /^\.gitlab-ci/.test(f);
  if (isInfra) return { agent: 'team-backend', mode: 'infra', service: best?.s.name };
  if (!best) return { agent: 'orchestrator', why: 'outside any service' };
  const t = best.s.type;
  if (t === 'frontend') return { agent: 'team-frontend', service: best.s.name };
  if (t === 'mobile') return { agent: 'team-mobile', service: best.s.name };
  if (t === 'infra') return { agent: 'team-backend', mode: 'infra', service: best.s.name };
  if (t === 'other') return { agent: 'orchestrator', service: best.s.name };
  return { agent: 'team-backend', service: best.s.name };
}
function cmdOwner({ pos, flags }) {
  const { root, ws } = loadWorkspace();
  let files = pos;
  if (flags.file) files = fs.readFileSync(path.resolve(root, flags.file), 'utf8').split('\n').filter(Boolean);
  if (!files.length) die('Usage: owner <file...> | owner --file .pipeline/<id>/changed_files.txt');
  const groups = new Map();
  for (const f of files) {
    const o = ownerOf(ws, f);
    const key = `${o.agent}${o.mode ? ` mode=${o.mode}` : ''}${o.service ? ` service=${o.service}` : ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  if (flags.json) return log(JSON.stringify(Object.fromEntries(groups), null, 2));
  for (const [k, v] of groups) log(`${k}\n  ${v.join('\n  ')}`);
}

async function checkHealth(list, report) {
  for (const hc of list) {
    const c = typeof hc === 'string' ? { url: hc } : hc;
    const retries = c.retries ?? 10; const interval = (c.intervalSec ?? 6) * 1000;
    let ok = false; let last = '';
    for (let i = 1; i <= retries && !ok; i++) {
      try {
        const res = await fetch(c.url, { signal: AbortSignal.timeout((c.timeoutSec ?? 5) * 1000) });
        ok = c.expectStatus ? res.status === c.expectStatus : res.ok;
        last = `HTTP ${res.status}`;
      } catch (e) { last = e.cause?.code ?? e.name ?? String(e); }
      if (!ok && i < retries) await new Promise((r) => setTimeout(r, interval));
    }
    report.healthchecks.push({ url: c.url, status: ok ? 'passed' : 'failed', last });
    log(`${ok ? '✔' : '✖'} health ${c.url} → ${last}`);
    if (!ok) return false;
  }
  return true;
}
async function cmdDeploy({ pos, flags }) {
  const env = pos[0] ?? die('Usage: deploy <env> [--task <id>] [--approved]');
  const { root, ws } = loadWorkspace();
  const cfg = ws.deploy?.environments?.[env]
    ?? die(`No deploy.environments.${env} in workspace.json. Known: ${Object.keys(ws.deploy?.environments ?? {}).join(', ') || 'none'}`);
  if (cfg.requireApproval && !flags.approved) die(`Environment "${env}" requires explicit approval. Ask the user; only after a clear "yes" re-run with --approved.`, 4);
  const id = typeof flags.task === 'string' ? flags.task : null;
  if (id && !loadState(root, id).commits?.length) die(`Task ${id} has no commits yet — finish the pipeline (commit) before deploying.`, 2);

  const dir = id ? taskDir(root, id) : path.join(root, '.pipeline', '_deploys');
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, `deploy-${env}.log`);
  fs.writeFileSync(logFile, `# deploy ${env} ${now()}\n`);
  const report = { env, task: id, verdict: 'PASS', steps: [], healthchecks: [], rolledBack: false, at: now() };
  const runSteps = (steps, kind) => {
    for (const step of steps) {
      const name = step.name ?? step.run;
      log(`▶ [${kind}] ${name}`);
      const t0 = Date.now();
      const r = spawnSync(step.run, { cwd: path.resolve(root, step.cwd ?? '.'), shell: true, encoding: 'utf8', maxBuffer: 1 << 28,
        timeout: (step.timeoutSec ?? 1800) * 1000, env: { ...process.env, DEPLOY_ENV: env } });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      fs.appendFileSync(logFile, `\n### ${kind}: ${name}\n$ ${step.run}\n${out}`);
      const ok = r.status === 0;
      report.steps.push({ kind, name, status: ok ? 'passed' : 'failed', ms: Date.now() - t0 });
      if (!ok) { log(out.trim().split('\n').slice(-30).join('\n')); log(`✖ step failed: ${name}`); return false; }
    }
    return true;
  };
  let ok = runSteps(cfg.steps, 'deploy');
  if (ok) ok = await checkHealth(cfg.healthchecks ?? [], report);
  if (!ok) {
    report.verdict = 'FAIL';
    if (cfg.rollback?.length) { log('↺ running rollback steps'); report.rolledBack = runSteps(cfg.rollback, 'rollback'); }
  }
  report.log = posix(path.relative(root, logFile));
  writeJson(path.join(dir, `deploy-${env}.json`), report);
  if (id) updateTask(root, id, { stage: 6, status: ok ? 'DONE' : 'FAILED', note: `deploy ${env}: ${report.verdict}` });
  log(`${ok ? '✔' : '✖'} deploy ${env}: ${report.verdict}${report.rolledBack ? ' (rolled back)' : ''}`);
  if (!ok) process.exit(1);
}

// --------------------------------------------------- comment convention
const LANGUAGES = {
  uk: { name: 'Ukrainian', native: 'українська', re: /[А-Яа-яІіЇїЄєҐґ]/ },
  en: { name: 'English', native: 'English', re: /[A-Za-z]/ },
};
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|vue)$/;
const SKIP_FILE = /(\.d\.ts$|(^|\/)(generated|__generated__|vendor)\/|\.min\.js$|\.config\.(js|ts|mjs|cjs)$)/;
const TOOL_DIRECTIVE = /^\s*\/\/\s*(eslint|@ts-|prettier|istanbul|biome|#region|#endregion|tslint|c8|v8)/;
const KEYWORDS = 'if|for|while|switch|catch|return|function|else|do|try|new|await|throw|typeof|delete|void|yield|super|import|export';
const DECLARATIONS = [
  ['function', /^(export\s+)?(default\s+)?(async\s+)?function\b/],
  ['class', /^(export\s+)?(default\s+)?(abstract\s+)?class\s+[\w$]+/],
  ['variable', /^(export\s+)?(declare\s+)?(const|let|var)\s+[\w${[]/],
  ['method', new RegExp(String.raw`^(?!(${KEYWORDS})\b)((public|private|protected|static|readonly|async|override|get|set)\s+)*\*?[\w$]+\s*(<[^>]*>)?\s*\([^)]*\)\s*(:\s*[^={;]+)?\{\s*$`)],
];
const IS_FUNCTION_VALUE = /=\s*(async\s+)?(function\b|(\([^)]*\)|[\w$]+)\s*(:\s*[^=]+)?=>)/;

const commentsEnforced = (ws) => Boolean(ws.conventions?.comments) && ws.conventions.comments.enforce !== false;
const commentLanguage = (ws) => LANGUAGES[ws.conventions?.comments?.language ?? 'uk'] ?? LANGUAGES.uk;

// Line numbers (in the new file) of every added line, per file.
function addedLines(patch) {
  const files = new Map(); let cur = null; let ln = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ')) { cur = line.startsWith('+++ b/') ? line.slice(6) : null; if (cur) files.set(cur, new Set()); continue; }
    if (line.startsWith('diff --git')) { cur = null; continue; }
    if (line.startsWith('@@')) { ln = Number(/\+(\d+)/.exec(line)?.[1] ?? 0); continue; }
    if (!cur) continue;
    if (line.startsWith('+')) { files.get(cur).add(ln); ln++; }
    else if (line.startsWith(' ')) ln++;
  }
  return files;
}
// Text of the comment attached to line i (trailing // or the block right above), or null.
function attachedComment(lines, i) {
  const trailing = /\s\/\/\s?(.+)$/.exec(lines[i]);
  if (trailing && !TOOL_DIRECTIVE.test('//' + trailing[1])) return trailing[1];
  let j = i - 1;
  while (j >= 0) {
    const t = lines[j].trim();
    if (t === '' ) return null;
    if (t.startsWith('@')) { j--; continue; }                       // decorators
    if (TOOL_DIRECTIVE.test(t)) { j--; continue; }                  // eslint-disable-next-line etc.
    if (t.startsWith('//')) { const out = []; while (j >= 0 && lines[j].trim().startsWith('//')) { if (!TOOL_DIRECTIVE.test(lines[j])) out.unshift(lines[j].trim().slice(2)); j--; } return out.join(' ').trim() || null; }
    if (t.endsWith('*/')) { const out = []; while (j >= 0) { out.unshift(lines[j]); if (/\/\*/.test(lines[j])) break; j--; } return out.join(' ').replace(/\/\*\*?|\*\/|^\s*\*/gm, '').replace(/@\w+\s+[\w.$[\]]*/g, '').trim() || null; }
    return null;
  }
  return null;
}
function vueScriptRanges(lines) {
  const ranges = []; let start = -1;
  lines.forEach((l, i) => { if (/^\s*<script\b/.test(l)) start = i; else if (/^\s*<\/script>/.test(l) && start >= 0) { ranges.push([start, i]); start = -1; } });
  return ranges;
}
function checkComments(root, ws, st, serviceNames) {
  const lang = commentLanguage(ws);
  const level = ws.conventions?.comments?.level ?? 'all';
  const extra = (ws.conventions?.comments?.exclude ?? []).map((p) => `:(exclude,glob)${p}`);
  const specs = [...AUDIT_EXCLUDES.map((p) => `:(exclude,glob)${p}`), ...extra];
  const svcPaths = serviceNames ? serviceNames.map((n) => cleanPath(getService(ws, n).path)) : null;
  const violations = [];
  for (const r of st.repos) {
    const { patch } = repoDiff(r, specs);
    for (const [file, added] of addedLines(patch)) {
      if (!CODE_FILE.test(file) || SKIP_FILE.test(file) || !added.size) continue;
      const owner = ownerOf(ws, file);
      if (svcPaths && owner.service && !serviceNames.includes(owner.service) && owner.agent !== 'team-qa' && owner.agent !== 'team-qa-mobile') continue;
      violations.push(...commentViolationsInFile(root, ws, file, added));
    }
  }
  return violations;
}
/** Порушення правила коментарів в одному файлі; added — номери нових рядків (null = перевірити весь файл). */
function commentViolationsInFile(root, ws, file, added) {
  const lang = commentLanguage(ws);
  const level = ws.conventions?.comments?.level ?? 'all';
  const owner = ownerOf(ws, file);
  const abs = path.join(root, file);
  /** Знайдені порушення. */
  const violations = [];
  if (!fs.existsSync(abs)) return violations;
  const lines = fs.readFileSync(abs, 'utf8').split('\n');
  const vue = file.endsWith('.vue') ? vueScriptRanges(lines) : null;
  let depth = 0; // rough brace depth, used for level "functions"
  lines.forEach((raw, i) => {
    const t = raw.trim();
    const inScript = !vue || vue.some(([a, b]) => i > a && i < b);
    if (inScript && (added === null || added.has(i + 1))) {
      const kind = DECLARATIONS.find(([, re]) => re.test(t))?.[0];
      const relevant = kind && (level === 'all' || kind !== 'variable' || depth === 0 || IS_FUNCTION_VALUE.test(t));
      if (relevant) {
        const text = attachedComment(lines, i);
        if (!text) violations.push({ file, line: i + 1, kind, problem: 'missing comment', code: t.slice(0, 90), service: owner.service, agent: owner.agent });
        else if (!lang.re.test(text)) violations.push({ file, line: i + 1, kind, problem: `comment is not in ${lang.name}`, code: t.slice(0, 90), service: owner.service, agent: owner.agent });
      }
    }
    if (inScript) depth += (raw.match(/\{/g) ?? []).length - (raw.match(/\}/g) ?? []).length;
  });
  return violations;
}
function formatViolations(v) {
  return v.map((x) => `${x.file}:${x.line}  [${x.kind}] ${x.problem}  →  ${x.code}   (${x.agent}${x.service ? `:${x.service}` : ''})`).join('\n');
}
function cmdComments({ pos }) {
  const id = pos[0] ?? die('Usage: comments <task-id> [service,service]');
  const { root, ws } = loadWorkspace();
  if (!ws.conventions?.comments) return log('No conventions.comments in workspace.json — nothing to check.');
  const st = loadState(root, id);
  const v = checkComments(root, ws, st, pos[1] ? pos[1].split(',') : null);
  if (!v.length) return log(`✔ comments: every new function/variable has a ${commentLanguage(ws).name} comment`);
  log(formatViolations(v));
  log(`✖ ${v.length} violation(s). Add a ${commentLanguage(ws).name} comment above each line (JSDoc for functions).`);
  process.exit(1);
}
function cmdConventions() {
  const root = findRoot(process.cwd());
  const ws = root ? readJson(path.join(root, MANIFEST_REL)) : {};
  const lang = commentLanguage(ws);
  const c = ws.conventions?.comments;
  let text = fs.readFileSync(path.join(KIT_DIR, 'CONVENTIONS.md'), 'utf8');
  const reply = LANGUAGES[ws.conventions?.replyLanguage ?? 'uk'] ?? LANGUAGES.uk;
  text = text.replaceAll('{{LANGUAGE}}', `${lang.name} (${lang.native})`).replaceAll('{{LEVEL}}', c?.level ?? 'all').replaceAll('{{REPLY_LANGUAGE}}', `${reply.name} (${reply.native})`);
  if (!c) text += '\n> This workspace has no `conventions.comments` — the comment rules above are recommended, not enforced.\n';
  for (const rule of ws.conventions?.extra ?? []) text += `\n- ${rule}`;
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

// --------------------------------------------------------- mobile / sim
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const which = (bin) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' }).status === 0;
/** Шлях до CLI хоста: змінна TEAM_KIT_<HOST>_BIN → PATH → (codex) копія, вбудована в розширення VS Code/Cursor. Повертає null, якщо не знайдено. */
function hostBin(host) {
  const name = HOSTS[host].bin;
  const fromEnv = process.env[`TEAM_KIT_${host.toUpperCase()}_BIN`];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (which(name)) return name;
  if (host === 'codex') { // у панелі VS Code Codex ставиться разом із розширенням і не потрапляє в PATH
    const found = [];
    for (const ide of ['.vscode', '.vscode-insiders', '.cursor', '.windsurf']) {
      const ext = path.join(os.homedir(), ide, 'extensions');
      if (!fs.existsSync(ext)) continue;
      for (const d of fs.readdirSync(ext).filter((x) => x.startsWith('openai.chatgpt-'))) {
        const bin = path.join(ext, d, 'bin');
        if (!fs.existsSync(bin)) continue;
        for (const a of fs.readdirSync(bin)) {
          const f = path.join(bin, a, process.platform === 'win32' ? 'codex.exe' : 'codex');
          if (fs.existsSync(f)) found.push({ f, t: fs.statSync(f).mtimeMs });
        }
      }
    }
    found.sort((x, y) => y.t - x.t);
    if (found[0]) return found[0].f;
  }
  return null;
}
class SimError extends Error {}
const fail = (m) => { throw new SimError(m); };
function tool(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.error) fail(`${bin}: ${r.error.message}`);
  return r;
}
async function urlUp(url) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(2000) }); return r.status < 500; } catch { return false; }
}
const portOf = (url) => { try { const u = new URL(url); return Number(u.port || (u.protocol === 'https:' ? 443 : 80)); } catch { return null; } };

function iosDevice(name) {
  const r = tool('xcrun', ['simctl', 'list', 'devices', 'available', '-j']);
  if (r.status !== 0) fail(`xcrun simctl failed: ${r.stderr}`);
  const all = Object.values(JSON.parse(r.stdout).devices).flat();
  return all.find((d) => d.name === name || d.udid === name)
    ?? fail(`iOS simulator "${name}" not found. Available: ${[...new Set(all.map((d) => d.name))].join(', ')}`);
}
async function bootIos(name) {
  const dev = iosDevice(name);
  if (dev.state !== 'Booted') { log(`▶ booting iOS simulator "${dev.name}"`); tool('xcrun', ['simctl', 'boot', dev.udid]); }
  tool('xcrun', ['simctl', 'bootstatus', dev.udid, '-b']);
  if (process.platform === 'darwin') spawnSync('open', ['-a', 'Simulator'], { stdio: 'ignore' });
  return { id: dev.udid, name: dev.name };
}
async function bootAndroid(avd) {
  const online = () => tool('adb', ['devices']).stdout.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p[1] === 'device').map((p) => p[0]);
  let serial = online().find((s) => s.startsWith('emulator-'));
  if (!serial) {
    log(`▶ starting Android emulator "${avd}"`);
    const child = spawn('emulator', ['-avd', avd, '-no-snapshot-save', '-no-audio', '-no-boot-anim'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); child.unref();
    for (let i = 0; i < 90 && !serial; i++) { await sleep(2000); serial = online().find((s) => s.startsWith('emulator-')); }
    if (!serial) fail(`emulator "${avd}" did not appear in "adb devices" within 3 minutes`);
  }
  for (let i = 0; i < 90; i++) {
    if (tool('adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed']).stdout.trim() === '1') return { id: serial, name: avd };
    await sleep(2000);
  }
  fail('Android emulator did not finish booting');
}
function appInstalled(platform, device, appId) {
  return platform === 'ios'
    ? tool('xcrun', ['simctl', 'get_app_container', device.id, appId]).status === 0
    : tool('adb', ['-s', device.id, 'shell', 'pm', 'path', appId]).stdout.includes('package:');
}
async function startBackground(name, cmd, cwd, url, logDir, env, started) {
  if (url && await urlUp(url)) { log(`= ${name} already running (${url})`); return; }
  const out = fs.openSync(path.join(logDir, `${name}.log`), 'w');
  const child = spawn(cmd, { cwd, shell: true, detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...env } });
  child.on('error', () => {});
  started.push({ name, child });
  log(`▶ started ${name}${url ? ` → waiting for ${url}` : ''}`);
  if (!url) return;
  for (let i = 0; i < 90; i++) { if (await urlUp(url)) return; await sleep(2000); }
  fail(`${name} did not respond at ${url} within 3 minutes (log: .pipeline/…/${name}.log)`);
}
function stopAll(started) {
  for (const { child } of started.reverse()) { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } } }
}
// Hash of the files whose change requires a new native build of the app.
function buildFingerprint(root, st, svc) {
  const abs = fs.realpathSync(path.resolve(root, svc.path));
  const repo = st.repos.find((r) => abs === r.root || abs.startsWith(r.root + path.sep));
  if (!repo) return sha(`no-repo:${svc.name}:${Date.now()}`);
  const rel = posix(path.relative(repo.root, abs));
  const pre = rel ? `${rel}/` : '';
  const globs = (svc.mobile.rebuildOn ?? (svc.mobile.metro ? 'native' : 'any')) === 'native'
    ? ['package.json', 'app.json', 'app.config.*', 'eas.json', 'ios/**', 'android/**', 'plugins/**', '*.podspec']
    : ['**'];
  const specs = [...globs.map((g) => `:(glob)${pre}${g}`), ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/Pods/**', ':(exclude,glob)**/build/**'];
  const untracked = git(repo.root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...specs]).stdout.split('\0').filter(Boolean);
  for (const c of chunks(untracked, 200)) git(repo.root, ['add', '--intent-to-add', '--', ...c]);
  try { return sha(repo.base + git(repo.root, ['diff', repo.base, '--', ...specs]).stdout); }
  finally { for (const c of chunks(untracked, 200)) git(repo.root, ['reset', '-q', '--', ...c], { allowFail: true }); }
}
const unxml = (t) => String(t ?? '').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
function parseJunit(xml) {
  const cases = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attr = (k) => new RegExp(`${k}="([^"]*)"`).exec(m[1])?.[1];
    const body = m[3] ?? '';
    const failure = /<(failure|error)\b([^>]*)>?([\s\S]*?)(<\/\1>|$)/.exec(body);
    cases.push({ name: unxml(attr('name') ?? '?'), status: failure ? 'failed' : 'passed', ms: Math.round(Number(attr('time') ?? 0) * 1000),
      error: failure ? unxml(/message="([^"]*)"/.exec(failure[2])?.[1] ?? failure[3]).trim().slice(0, 300) : null });
  }
  return cases;
}
function listFiles(dir, re, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, re, out); else if (re.test(e.name)) out.push(p);
  }
  return out;
}
const LOG_ERROR = /(\bE\/|\berror\b|exception|fatal|unhandled|TypeError|ReferenceError|Invariant Violation|Possible Unhandled Promise)/i;

// name + tags of every Maestro flow file in a folder (one file = one case).
function flowMeta(dir) {
  return listFiles(dir, /\.ya?ml$/i).filter((f) => !f.includes(`${path.sep}_shared${path.sep}`)).map((f) => {
    const head = readText(f).split(/^---\s*$/m)[0];
    const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(head)?.[1] ?? path.basename(f).replace(/\.ya?ml$/i, '');
    const tagBlock = /tags:\s*\[([^\]]*)\]/.exec(head)?.[1] ?? [...head.matchAll(/^\s*-\s*([\w-]+)\s*$/gm)].map((m) => m[1]).join(',');
    return { file: f, name, base: path.basename(f).replace(/\.ya?ml$/i, ''), tags: tagBlock.split(',').map((t) => t.trim().replace(/['"]/g, '')).filter(Boolean) };
  });
}
// Which platforms a QA run must cover: exhaustive → all, otherwise the primary platform only (configurable).
function platformsFor(ws, svc, depth) {
  const all = svc.mobile.platforms;
  const explicit = ws.qa?.platformsByDepth?.[depth];
  if (Array.isArray(explicit) && explicit.length) return explicit.filter((p) => all.includes(p));
  if (depth === 'exhaustive') return all;
  const primary = svc.mobile.primaryPlatform ?? (process.platform === 'darwin' && all.includes('ios') ? 'ios' : all.includes('android') ? 'android' : all[0]);
  return [primary];
}
const fmtMs = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s` : `${Math.round(ms / 1000)}s`);
async function simPlatform({ root, ws, st, id, svc, platform, flags, started }) {
  const m = svc.mobile;
  const cwd = path.resolve(root, svc.path);
  const custom = typeof flags.flows === 'string' ? flags.flows : null; // exploration or regression run
  const prepare = Boolean(flags.prepare); // лише підготувати симулятор/застосунок для `pl eyes`, без прогону сценаріїв
  const tag = prepare ? `eyes-${platform}` : custom ? `sim-${platform}-custom` : `sim-${platform}`;
  const outDir = path.join(taskDir(root, id), tag);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const report = { task: id, service: svc.name, platform, verdict: 'FAIL', device: null, built: false, flows: [], logErrors: [], screenshots: [], timings: {}, at: now() };
  const write = () => { if (!prepare) writeJson(path.join(taskDir(root, id), `${tag}.json`), report); };
  const mainFile = path.join(taskDir(root, id), `sim-${platform}.json`);
  const previous = custom ? null : readJson(mainFile, null);
  let t0 = Date.now();
  const phase = (name) => { report.timings[name] = Date.now() - t0; t0 = Date.now(); };
  const appHash = fingerprint(st, auditSpecs(ws)); // app code only (tests/docs excluded)
  try {
    // 1. simulator
    const device = platform === 'ios' ? await bootIos(m.device.ios) : await bootAndroid(m.device.android);
    phase('boot');
    report.device = device.name;
    const env = { E2E: '1', E2E_PLATFORM: platform, DEVICE_ID: device.id, DEVICE_NAME: device.name };
    // 2. backends (+ metro) with dev.start/dev.url; on Android, map their ports into the emulator
    const needed = svc.dependsOn?.length ? new Set(dependencyClosure(ws, [svc.name])) : null; // only what the app talks to
    for (const s of ws.services.filter((x) => ['backend', 'worker'].includes(x.type) && x.dev?.start && (!needed || needed.has(x.name)))) {
      await startBackground(s.name, s.dev.start, path.resolve(root, s.path), s.dev.url, outDir, {}, started);
    }
    if (m.metro?.start) await startBackground(`${svc.name}-metro`, m.metro.start, cwd, m.metro.url, outDir, { ...env, CI: '1', EXPO_PUBLIC_E2E: '1', RN_E2E: '1' }, started);
    if (platform === 'android') {
      const ports = [...ws.services.map((s) => s.dev?.url), m.metro?.url].map((u) => u && portOf(u)).filter(Boolean);
      for (const p of new Set(ports)) tool('adb', ['-s', device.id, 'reverse', `tcp:${p}`, `tcp:${p}`]);
    }
    phase('backends');
    // 3. build + install only when native inputs (or, without metro, any app code) changed
    const cacheFile = path.join(root, '.pipeline', '_sim', `${svc.name}-${platform}.json`);
    const fp = buildFingerprint(root, st, svc);
    const cached = readJson(cacheFile, null);
    const needBuild = flags.rebuild || cached?.fingerprint !== fp || cached?.device !== device.id || !appInstalled(platform, device, m.appId[platform]);
    if (needBuild && !flags['skip-build']) {
      const cmd = m.build[platform].replaceAll('{device}', device.name).replaceAll('{deviceId}', device.id);
      log(`▶ building ${svc.name} for ${platform}: ${cmd}  (this can take several minutes)`);
      const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', maxBuffer: 1 << 28, timeout: (m.buildTimeoutSec ?? 2400) * 1000, env: { ...process.env, ...env, CI: '1' } });
      fs.writeFileSync(path.join(outDir, 'build.log'), `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
      if (r.status !== 0) fail(`build failed (exit ${r.status ?? 'timeout'}) — see .pipeline/${id}/sim-${platform}/build.log\n${`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-20).join('\n')}`);
      if (m.install?.[platform]) {
        const i = spawnSync(m.install[platform].replaceAll('{device}', device.name).replaceAll('{deviceId}', device.id), { cwd, shell: true, encoding: 'utf8', env: { ...process.env, ...env } });
        if (i.status !== 0) fail(`install failed: ${(i.stderr || i.stdout).trim().slice(-500)}`);
      }
      if (!appInstalled(platform, device, m.appId[platform])) fail(`app ${m.appId[platform]} is not installed on ${device.name} after the build — check mobile.build/mobile.install`);
      writeJson(cacheFile, { fingerprint: fp, device: device.id, at: now() });
      report.built = true;
    } else log(`= ${svc.name} ${platform} build is up to date — reusing installed app`);
    phase('build');
    // 4. app logs
    const logFile = path.join(outDir, 'device.log');
    const logOut = fs.openSync(logFile, 'w');
    if (platform === 'android') tool('adb', ['-s', device.id, 'logcat', '-c']);
    const logger = platform === 'ios'
      ? spawn('xcrun', ['simctl', 'spawn', device.id, 'log', 'stream', '--style', 'compact', '--level', 'debug', '--predicate', 'subsystem == "com.facebook.react.log" OR eventMessage CONTAINS "ReactNativeJS"'], { stdio: ['ignore', logOut, logOut], detached: true })
      : spawn('adb', ['-s', device.id, 'logcat', '-v', 'time', 'ReactNativeJS:V', 'ReactNative:W', 'AndroidRuntime:E', '*:S'], { stdio: ['ignore', logOut, logOut], detached: true });
    logger.on('error', () => {});
    started.push({ name: 'device-log', child: logger });
    if (prepare) { report.deviceId = device.id; return report; }
    // 5. maestro
    const flowsDir = custom ? path.resolve(root, custom) : path.join(root, cleanPath(ws.e2eMobile?.path ?? 'e2e-mobile'), id);
    if (!fs.existsSync(flowsDir)) fail(`no flows in ${posix(path.relative(root, flowsDir))}/ — write Maestro flows there first`);
    const meta = flowMeta(flowsDir);
    let targets = [flowsDir];
    let subset = false;
    if (typeof flags.tags === 'string') {
      const want = flags.tags.split(',').map((x) => x.trim());
      const picked = meta.filter((f) => f.tags.some((t) => want.includes(t)) || want.includes(f.base));
      if (!picked.length) fail(`no flows tagged ${flags.tags} in ${posix(path.relative(root, flowsDir))}/`);
      targets = picked.map((f) => f.file); subset = true;
    }
    if (flags['rerun-failed']) {
      const policy = ws.qa?.retest ?? 'failed+smoke';
      // failed last time + flows that became stale because the app code changed since they ran
      const failedNames = new Set((previous?.flows ?? []).filter((f) => f.status !== 'passed'
        || (f.appHash !== appHash && (policy === 'all' || (f.tags ?? []).includes('happy')))).map((f) => f.name));
      for (const f of meta) if (!(previous?.flows ?? []).some((r) => r.name === f.name || r.name === f.base)) failedNames.add(f.name); // never run yet
      const picked = meta.filter((f) => failedNames.has(f.name) || failedNames.has(f.base));
      if (!picked.length) { log(`= nothing failed in the last ${platform} run — nothing to re-run`); report.flows = previous?.flows ?? []; }
      targets = picked.map((f) => f.file); subset = true;
      if (!picked.length) targets = [];
    }
    const junit = path.join(outDir, 'report.xml');
    const args = ['--device', device.id, 'test', ...targets, '--format', 'junit', '--output', junit, '--test-output-dir', outDir,
      '-e', `APP_ID=${m.appId[platform]}`, '-e', `PLATFORM=${platform}`];
    log(`▶ maestro test ${subset ? `${targets.length} flow(s)` : `${posix(path.relative(root, flowsDir))}/`} on ${device.name}`);
    const t = targets.length ? spawnSync('maestro', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, timeout: (ws.e2eMobile?.timeoutSec ?? 1800) * 1000 }) : { status: 0, stdout: '', stderr: '' };
    if (t.error) fail(`maestro: ${t.error.message}`);
    fs.writeFileSync(path.join(outDir, 'maestro.log'), `${t.stdout ?? ''}\n${t.stderr ?? ''}`);
    await sleep(1500);
    try { process.kill(-logger.pid, 'SIGTERM'); } catch { /* gone */ }
    // 6. results
    const ran = fs.existsSync(junit) ? parseJunit(fs.readFileSync(junit, 'utf8')) : [];
    for (const f of ran) { const mm = meta.find((x) => x.name === f.name || x.base === f.name); f.tags = mm?.tags ?? []; f.file = mm ? posix(path.relative(root, mm.file)) : null; f.appHash = appHash; }
    phase('tests');
    // subset run: merge into the full report of this platform (latest result per flow wins)
    if (subset && previous?.flows?.length) {
      const byName = new Map(previous.flows.map((f) => [f.name, f]));
      for (const f of ran) byName.set(f.name, f);
      report.flows = [...byName.values()];
      report.merged = { reran: ran.map((f) => f.name), kept: previous.flows.length - ran.filter((f) => previous.flows.some((p) => p.name === f.name)).length };
    } else report.flows = ran.length ? ran : report.flows;
    // freshness: after an app change, every failed flow and every "happy" flow must have run on the current app code
    const policy = ws.qa?.retest ?? 'failed+smoke';
    report.stale = report.flows.filter((f) => f.appHash !== appHash && (policy === 'all' || (f.tags ?? []).includes('happy'))).map((f) => f.name);
    report.logErrors = fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => LOG_ERROR.test(l)).slice(0, 50);
    report.screenshots = listFiles(outDir, /\.png$/i).map((f) => posix(path.relative(root, f)));
    report.log = `.pipeline/${id}/${tag}/maestro.log`;
    report.deviceLog = `.pipeline/${id}/${tag}/device.log`;
    if (custom) report.flowsDir = posix(path.relative(root, flowsDir));
    // every flow file of the task must have a result (new files added after the last full run, deleted ones dropped)
    const names = new Set(meta.flatMap((f) => [f.name, f.base]));
    report.flows = report.flows.filter((f) => names.has(f.name));
    report.notRun = custom ? [] : meta.filter((f) => !report.flows.some((r) => r.name === f.name || r.name === f.base)).map((f) => f.base);
    const failedFlows = report.flows.filter((f) => f.status === 'failed');
    report.verdict = report.flows.length && !failedFlows.length && !report.stale.length && !report.notRun.length && (subset || t.status === 0) ? 'PASS' : 'FAIL';
    if (!report.flows.length) report.error = `maestro produced no results (exit ${t.status}): ${`${t.stdout}\n${t.stderr}`.trim().split('\n').slice(-10).join(' | ')}`;
  } catch (e) {
    if (!(e instanceof SimError)) throw e;
    report.error = e.message;
  }
  write();
  return report;
}
async function cmdScreen({ flags }) {
  const { root, ws } = loadWorkspace();
  const svc = (flags.service ? getService(ws, flags.service) : ws.services.find((s) => s.type === 'mobile')) ?? die('No mobile service in this workspace.');
  const platform = flags.platform ?? (process.platform === 'darwin' && svc.mobile.platforms.includes('ios') ? 'ios' : 'android');
  try {
    const device = platform === 'ios' ? await bootIos(svc.mobile.device.ios) : await bootAndroid(svc.mobile.device.android);
    const dir = path.join(root, '.pipeline', '_screen');
    fs.mkdirSync(dir, { recursive: true });
    const shot = path.join(dir, `${platform}-${Date.now()}.png`);
    const cap = platform === 'ios'
      ? tool('xcrun', ['simctl', 'io', device.id, 'screenshot', shot])
      : (() => { const r = spawnSync('adb', ['-s', device.id, 'exec-out', 'screencap', '-p'], { maxBuffer: 1 << 28 }); if (r.status === 0) fs.writeFileSync(shot, r.stdout); return r; })();
    const h = which('maestro') ? tool('maestro', ['--device', device.id, 'hierarchy'], { timeout: 60000 }) : null;
    const tree = h?.status === 0 ? h.stdout : '';
    // compact list of what a user can see/tap: text, testID (resource-id / identifier), accessibility label
    const items = [...tree.matchAll(/"(text|resource-id|identifier|accessibilityText|hintText)"\s*:\s*"([^"]{1,120})"/g)].map((m) => `${m[1]}: ${m[2]}`);
    fs.writeFileSync(path.join(dir, 'hierarchy.json'), tree);
    log(`device: ${device.name} (${platform})`);
    log(cap.status === 0 ? `screenshot: ${posix(path.relative(root, shot))}` : '⚠ screenshot failed');
    log(items.length ? `visible elements:\n  ${[...new Set(items)].slice(0, 80).join('\n  ')}` : '⚠ no UI tree (is maestro installed and the app open?)');
    log('full tree: .pipeline/_screen/hierarchy.json');
  } catch (e) { if (e instanceof SimError) die(e.message); throw e; }
}
async function cmdSim({ pos, flags }) {
  const id = pos[0] ?? die('Usage: sim <task-id> [--platform ios|android|all] [--tags AC-1,happy] [--rerun-failed] [--service name] [--rebuild] [--skip-build] [--flows dir]');
  const { root, ws } = loadWorkspace();
  const st = loadState(root, id);
  const mobiles = (flags.service ? [getService(ws, flags.service)] : st.services.map((n) => getService(ws, n)).filter((s) => s.type === 'mobile'));
  const svc = mobiles[0] ?? ws.services.find((s) => s.type === 'mobile') ?? die('No mobile service in this workspace.');
  const depth = taskDepth(root, ws, id);
  const wanted = flags.platform === 'all' ? svc.mobile.platforms : flags.platform ? [flags.platform] : platformsFor(ws, svc, depth);
  if (!flags.platform) log(`platforms for depth "${depth ?? '?'}": ${wanted.join(', ')}  (all: --platform all)`);
  const missing = (bins) => bins.filter((b) => !which(b));
  const results = [];
  for (const platform of wanted) {
    if (!svc.mobile.platforms.includes(platform)) die(`${svc.name} does not target ${platform}`);
    if (platform === 'ios' && process.platform !== 'darwin') { log('⚠ iOS simulators need macOS + Xcode — skipping ios'); continue; }
    const need = missing(['maestro', ...(platform === 'ios' ? ['xcrun'] : ['adb', 'emulator'])]);
    if (need.length) die(`Missing tools for ${platform}: ${need.join(', ')}. See README → "Mobile QA setup".`);
    const started = [];
    let r;
    try { r = await simPlatform({ root, ws, st, id, svc, platform, flags, started }); }
    finally { stopAll(started); }
    results.push(r);
    const failedFlows = r.flows.filter((f) => f.status === 'failed');
    log(`${r.verdict === 'PASS' ? '✔' : '✖'} ${platform} (${r.device ?? '?'}): ${r.flows.length - failedFlows.length}/${r.flows.length} flows passed${r.built ? ', app rebuilt' : ''}${r.merged ? ` (re-ran ${r.merged.reran.length}, kept ${r.merged.kept} earlier results)` : ''}`);
    log(`   time: ${Object.entries(r.timings ?? {}).map(([k, v]) => `${k} ${fmtMs(v)}`).join(' · ')}`);
    if (r.notRun?.length) log(`   ✖ not run yet: ${r.notRun.slice(0, 8).join(', ')}${r.notRun.length > 8 ? '…' : ''}  (--tags <AC-n> or a full run)`);
    if (r.stale?.length) log(`   ✖ app code changed since these flows ran — re-run them: ${r.stale.slice(0, 8).join(', ')}${r.stale.length > 8 ? '…' : ''}  (--rerun-failed)`);
    for (const f of failedFlows) log(`   ✖ ${f.name}: ${f.error}`);
    if (r.error) log(`   ✖ ${r.error}`);
    if (r.logErrors.length) log(`   ⚠ ${r.logErrors.length} error line(s) in device log — see ${r.deviceLog}`);
    log(`   report: .pipeline/${id}/${flags.flows ? `sim-${platform}-custom` : `sim-${platform}`}.json, screenshots: ${r.screenshots.length}${flags.flows ? '  (custom run — not a release gate)' : ''}`);
  }
  if (!results.length) die('No platform could be tested on this machine.');
  if (results.some((r) => r.verdict !== 'PASS')) process.exit(1);
}

// ------------------------------------------------------ detect (scanner)
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.output', 'Pods', 'ios', 'android', '.expo',
  'coverage', '.pipeline', '.claude', 'vendor', 'e2e', 'e2e-mobile', 'docs', 'contracts', '.turbo', '.cache', 'tmp', '.venv', 'venv', '__pycache__', 'target']);
const DEP = {
  mobile: ['react-native', 'expo'],
  frontend: ['vue', 'react-dom', 'svelte', '@sveltejs/kit', '@angular/core', 'next', 'nuxt', 'solid-js', 'astro', 'preact'],
  backend: ['express', 'fastify', '@nestjs/core', 'koa', 'hono', '@hapi/hapi', 'apollo-server', '@apollo/server', '@trpc/server', 'restify', 'elysia'],
  worker: ['bullmq', 'bull', 'amqplib', 'kafkajs', 'node-cron', 'agenda', 'bee-queue', '@aws-sdk/client-sqs'],
};
const OTHER_STACKS = [['go.mod', 'Go'], ['pyproject.toml', 'Python'], ['requirements.txt', 'Python'], ['pom.xml', 'Java (Maven)'], ['build.gradle', 'Java/Kotlin (Gradle)'], ['Cargo.toml', 'Rust'], ['composer.json', 'PHP'], ['Gemfile', 'Ruby']];
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const readPkg = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; } };
const PORT_IN_TEXT = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|10\.0\.2\.2|host\.docker\.internal):(\d{2,5})/g;

function packageManager(dir, root) {
  for (let d = dir; d.startsWith(root); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(d, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(d, 'bun.lockb')) || fs.existsSync(path.join(d, 'bun.lock'))) return 'bun';
    if (fs.existsSync(path.join(d, 'package-lock.json'))) return 'npm';
    if (d === root) break;
  }
  return 'npm';
}
function scanDirs(root, maxDepth = 3) {
  const out = [];
  const walk = (dir, depth) => {
    out.push(dir);
    if (depth >= maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  return out;
}
function guessPort(pkg, dir, kind, deps) {
  const scripts = Object.values(pkg?.scripts ?? {}).join(' ');
  const m = /(?:--port[= ]|-p\s+|PORT=)(\d{2,5})/.exec(scripts);
  if (m) return { port: Number(m[1]), sure: true };
  const env = readText(path.join(dir, '.env.example')) + readText(path.join(dir, '.env.sample'));
  const e = /^\s*PORT\s*=\s*(\d{2,5})/m.exec(env);
  if (e) return { port: Number(e[1]), sure: true };
  const vite = ['vite.config.ts', 'vite.config.js', 'vite.config.mjs'].map((f) => readText(path.join(dir, f))).join('');
  const v = /port\s*:\s*(\d{2,5})/.exec(vite);
  if (v) return { port: Number(v[1]), sure: true };
  const src = ['src/index.ts', 'src/main.ts', 'src/server.ts', 'src/app.ts', 'index.js', 'server.js', 'src/index.js', 'src/server.js'].map((f) => readText(path.join(dir, f))).join('\n');
  const l = /listen\(\s*(?:process\.env\.PORT\s*(?:\|\||\?\?)\s*)?(\d{2,5})/.exec(src);
  if (l) return { port: Number(l[1]), sure: true };
  if (kind === 'frontend') return { port: deps.next || deps.nuxt ? 3000 : deps['@angular/core'] ? 4200 : 5173, sure: false };
  if (kind === 'backend') return { port: 3000, sure: false };
  return { port: null, sure: false };
}
function hasHealthRoute(dir) {
  const files = listFiles(path.join(dir, 'src'), /\.(ts|js|mjs)$/).slice(0, 300);
  return files.some((f) => /['"`]\/(api\/)?health(z)?['"`]/.test(readText(f)));
}
function detectService(root, dir, notes) {
  const rel = cleanPath(posix(path.relative(root, dir))) || '.';
  const name = (rel === '.' ? path.basename(root) : path.basename(dir)).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const pkg = readPkg(dir);
  if (!pkg) {
    const other = OTHER_STACKS.find(([f]) => fs.existsSync(path.join(dir, f)));
    if (other) return { name, type: 'backend', path: rel, stack: other[1], commands: {}, _note: `${rel}: ${other[1]} project — fill "commands" (lint/test/build) by hand` };
    return null;
  }
  if (pkg.workspaces) return null; // monorepo root, its packages are scanned separately
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const has = (list) => list.filter((d) => deps[d]);
  const kind = has(DEP.mobile).length ? 'mobile' : has(DEP.frontend).length ? 'frontend' : has(DEP.backend).length ? 'backend'
    : has(DEP.worker).length ? 'worker' : (pkg.main || pkg.exports) && !pkg.scripts?.dev && !pkg.scripts?.start ? 'library' : null;
  if (!kind) return null;
  const pm = packageManager(dir, root);
  const runS = (s) => (pm === 'npm' ? `npm run ${s}` : `${pm} ${s}`);
  const sc = pkg.scripts ?? {};
  const commands = {};
  if (sc.lint) commands.lint = runS('lint');
  const tc = ['typecheck', 'type-check', 'tsc', 'check-types', 'types'].find((s) => sc[s]);
  if (tc) commands.typecheck = runS(tc);
  else if (fs.existsSync(path.join(dir, 'tsconfig.json'))) commands.typecheck = 'npx tsc --noEmit';
  if (sc.test && !/no test specified/.test(sc.test)) commands.test = pm === 'npm' ? 'npm test' : `${pm} test`;
  if (sc.build && kind !== 'mobile') commands.build = runS('build');
  const stackBits = [...has(DEP.mobile), ...has(DEP.frontend), ...has(DEP.backend), ...has(DEP.worker)];
  if (deps.typescript) stackBits.push('TypeScript');
  if (deps.pg || deps.postgres || deps['@prisma/client'] || deps.typeorm || deps.knex || deps['drizzle-orm']) stackBits.push('SQL DB');
  if (deps.mongoose || deps.mongodb) stackBits.push('MongoDB');
  const svc = { name, type: kind, path: rel, stack: stackBits.join(' + '), commands };
  const missing = ['lint', 'typecheck', 'test', ...(kind === 'mobile' ? [] : ['build'])].filter((k) => !commands[k]);
  if (missing.length) notes.push(`${name}: no ${missing.join('/')} script — fewer checks will run`);

  if (kind === 'frontend' || kind === 'backend') {
    const devScript = sc.dev ? 'dev' : sc.start ? 'start' : sc.serve ? 'serve' : null;
    const { port, sure } = guessPort(pkg, dir, kind, deps);
    if (devScript && port) {
      const health = kind === 'backend' && hasHealthRoute(dir);
      svc.dev = { start: runS(devScript), url: `http://localhost:${port}${kind === 'backend' ? (health ? '/health' : '/') : ''}` };
      if (!sure) notes.push(`${name}: port ${port} is a guess — check dev.url`);
      if (kind === 'backend' && !health) notes.push(`${name}: no /health route found — dev.url points to "/"; a /health endpoint makes tests and deploy checks reliable`);
    } else notes.push(`${name}: could not find how to start it locally (dev/start script + port) — fill "dev" by hand`);
  }
  if (kind === 'mobile') {
    const expo = Boolean(deps.expo);
    const appJson = (() => { try { return JSON.parse(readText(path.join(dir, 'app.json'))); } catch { return {}; } })();
    const cfg = appJson.expo ?? appJson;
    const gradle = readText(path.join(dir, 'android/app/build.gradle'));
    const pbx = listFiles(path.join(dir, 'ios'), /\.pbxproj$/).map(readText).join('');
    const appId = {
      ios: cfg?.ios?.bundleIdentifier ?? /PRODUCT_BUNDLE_IDENTIFIER = ([\w.-]+);/.exec(pbx)?.[1] ?? null,
      android: cfg?.android?.package ?? /applicationId\s+["']([\w.]+)["']/.exec(gradle)?.[1] ?? null,
    };
    const platforms = process.platform === 'darwin' ? ['ios', 'android'] : ['android'];
    const device = { ios: null, android: null };
    if (platforms.includes('ios') && which('xcrun')) {
      try {
        const all = Object.values(JSON.parse(spawnSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' }).stdout).devices).flat();
        device.ios = all.filter((d) => /^iPhone/.test(d.name)).map((d) => d.name).sort().pop() ?? null;
      } catch { /* no simulators */ }
    }
    if (which('emulator')) device.android = spawnSync('emulator', ['-list-avds'], { encoding: 'utf8' }).stdout?.split('\n').map((x) => x.trim()).filter(Boolean)[0] ?? null;
    const fast = !deps['expo-dev-client']; // a dev-client app opens its launcher instead of the bundle — use release builds there
    svc.mobile = fast
      ? {
        framework: expo ? 'expo' : 'bare', mode: 'fast', platforms, appId, device,
        build: expo
          ? { ios: 'npx expo run:ios --configuration Debug --no-bundler --device "{device}"', android: 'npx expo run:android --variant debug --no-bundler' }
          : { ios: 'npx react-native run-ios --mode Debug --simulator "{device}" --no-packager', android: 'npx react-native run-android --mode debug --no-packager' },
        metro: { start: expo ? 'npx expo start --port 8081' : 'npx react-native start --port 8081', url: 'http://localhost:8081/status' },
        rebuildOn: 'native',
      }
      : {
        framework: expo ? 'expo' : 'bare', mode: 'release', platforms, appId, device,
        build: expo
          ? { ios: 'npx expo run:ios --configuration Release --no-bundler --device "{device}"', android: 'npx expo run:android --variant release --no-bundler' }
          : { ios: 'npx react-native run-ios --mode Release --simulator "{device}" --no-packager', android: 'npx react-native run-android --mode release --no-packager' },
        rebuildOn: 'any',
      };
    if (fast) notes.push(`${name}: fast test mode — the app is built once (debug) and JS changes load from Metro without rebuilding; hide LogBox in tests: if (process.env.EXPO_PUBLIC_E2E === '1') LogBox.ignoreAllLogs()`);
    else notes.push(`${name}: expo-dev-client found — release builds are used for tests (every JS change = rebuild, slower)`);
    for (const pf of platforms) {
      if (!appId[pf]) notes.push(`${name}: ${pf} app id not found (${expo ? `app.json → expo.${pf === 'ios' ? 'ios.bundleIdentifier' : 'android.package'}` : 'native project'}) — fill mobile.appId.${pf}`);
      if (!device[pf]) notes.push(`${name}: no ${pf === 'ios' ? 'iOS simulator' : 'Android emulator (AVD)'} found — create one and fill mobile.device.${pf}`);
    }
    if (process.platform !== 'darwin') notes.push(`${name}: not macOS — iOS testing disabled (platforms: android)`);
  }
  return svc;
}
// Links: which service talks to which (by localhost ports in config, and by *_URL env names).
function detectLinks(root, services) {
  const byPort = new Map();
  for (const s of services) { const p = s.dev?.url && portOf(s.dev.url); if (p) byPort.set(p, s.name); }
  const CONFIG_FILES = ['.env.example', '.env.sample', '.env.template', '.env.development.example', 'app.json', 'eas.json', 'vite.config.ts', 'vite.config.js',
    'next.config.js', 'next.config.mjs', 'nuxt.config.ts', 'src/config.ts', 'src/config/index.ts', 'src/api/client.ts', 'src/lib/api.ts', 'src/constants.ts', 'config.ts', 'app.config.ts', 'app.config.js'];
  const links = [];
  for (const s of services) {
    const dir = path.resolve(root, s.path);
    const text = CONFIG_FILES.map((f) => readText(path.join(dir, f))).join('\n');
    const deps = new Set();
    for (const m of text.matchAll(PORT_IN_TEXT)) {
      const target = byPort.get(Number(m[1]));
      if (target && target !== s.name) { deps.add(target); links.push({ from: s.name, to: target, why: `uses localhost:${m[1]}` }); }
    }
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*?)_(?:SERVICE_)?(?:URL|HOST|API_URL|BASE_URL)\b/g)) {
      const key = m[1].toLowerCase().replace(/^(expo_public|vite|next_public|nuxt_public|react_app)_/, '').replace(/_/g, '-');
      const target = services.find((o) => o.name !== s.name && (o.name === key || o.name.endsWith(`-${key}`) || key.endsWith(o.name)));
      if (target && !deps.has(target.name)) { deps.add(target.name); links.push({ from: s.name, to: target.name, why: `env ${m[0]}` }); }
    }
    if (deps.size) s.dependsOn = [...deps];
  }
  // docker compose depends_on (service names that match ours)
  for (const f of listFiles(root, /^(docker-)?compose[^/]*\.ya?ml$/).filter((f) => !f.includes('node_modules')).slice(0, 5)) {
    const y = readText(f);
    for (const m of y.matchAll(/^ {2}([\w-]+):\s*\n((?: {4,}.*\n?)*)/gm)) {
      const from = services.find((s) => s.name === m[1]);
      const dep = /depends_on:\s*\n((?:\s+-\s*[\w-]+\s*\n?)+)/.exec(m[2]);
      if (!from || !dep) continue;
      for (const d of dep[1].matchAll(/-\s*([\w-]+)/g)) {
        const to = services.find((s) => s.name === d[1]);
        if (to && !(from.dependsOn ?? []).includes(to.name)) { (from.dependsOn ??= []).push(to.name); links.push({ from: from.name, to: to.name, why: `compose depends_on (${posix(path.relative(root, f))})` }); }
      }
    }
  }
  return links;
}
function cmdDetect({ flags }) {
  const root = findRoot(process.cwd()) ?? process.cwd();
  const notes = [];
  const existing = fs.existsSync(path.join(root, MANIFEST_REL)) ? readJson(path.join(root, MANIFEST_REL)) : null;
  const dirs = scanDirs(root);
  const services = [];
  const subRoots = [];
  for (const dir of dirs) {
    const s = detectService(root, dir, notes);
    if (s?._note) { notes.push(s._note); delete s._note; }
    if (!s) continue;
    if (dir === root && dirs.some((d) => d !== root && readPkg(d))) continue; // root package.json of a workspace with sub-projects
    if (subRoots.some((p) => dir.startsWith(p + path.sep) && services.find((x) => x.path === cleanPath(posix(path.relative(root, p))))?.type !== 'library')) continue;
    subRoots.push(dir);
    services.push(s);
  }
  // unique names
  const seen = new Map();
  for (const s of services) { const n = seen.get(s.name) ?? 0; seen.set(s.name, n + 1); if (n) s.name = `${s.name}-${n + 1}`; }
  // infra
  const infraDir = ['infra', 'deploy', 'deployment', 'k8s', 'helm', 'terraform', 'ops'].map((d) => path.join(root, d)).find((d) => fs.existsSync(d));
  if (infraDir) services.push({ name: 'infra', type: 'infra', path: cleanPath(posix(path.relative(root, infraDir))), stack: 'Docker / CI / IaC', commands: {} });
  const infraFiles = [...listFiles(root, /^(Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml)$/), ...listFiles(path.join(root, '.github', 'workflows'), /\.ya?ml$/)]
    .filter((f) => !f.includes('node_modules')).map((f) => posix(path.relative(root, f))).slice(0, 30);
  const links = detectLinks(root, services);
  // git layout
  const ws = { services };
  const rootRepo = repoInfo(root, root);
  const subs = rootRepo ? submodulePaths(rootRepo.root) : [];
  for (const s of services) {
    const info = repoInfo(root, path.resolve(root, s.path));
    s._repo = !info ? 'NOT A GIT REPO' : info.rel === '' ? '(workspace)' : subs.includes(info.rel) ? `${info.rel} (submodule)` : info.rel;
    if (!info) notes.push(`${s.name}: not in a git repository — run "git init" + first commit in ${s.path}`);
  }
  if (!rootRepo) notes.push('workspace root is not a git repo — "git init" here to version the manifest, specs, contracts and e2e');
  const kept = existing?.services?.filter((e) => !services.some((s) => s.path === cleanPath(e.path))) ?? [];
  const proposal = {
    name: existing?.name ?? path.basename(root),
    services: [...(existing?.services ?? []).map((e) => services.find((s) => s.path === cleanPath(e.path)) ? { ...services.find((s) => s.path === cleanPath(e.path)), ...e } : e),
      ...services.filter((s) => !existing?.services?.some((e) => cleanPath(e.path) === s.path))].map(({ _repo, ...s }) => s),
    conventions: existing?.conventions ?? { replyLanguage: 'uk', comments: { language: 'uk', level: 'all', enforce: true } },
    qa: existing?.qa ?? { defaultDepth: 'ask' },
    contracts: existing?.contracts ?? { path: 'contracts' },
    ...(services.some((s) => s.type === 'frontend') || existing?.e2e ? { e2e: existing?.e2e ?? { path: 'e2e', command: 'npx playwright test' } } : {}),
    ...(services.some((s) => s.type === 'mobile') || existing?.e2eMobile ? { e2eMobile: existing?.e2eMobile ?? { path: 'e2e-mobile', timeoutSec: 1800 } } : {}),
    ...(existing?.audit ? { audit: existing.audit } : {}),
    ...(existing?.pipeline ? { pipeline: existing.pipeline } : {}),
    ...(existing?.deploy ? { deploy: existing.deploy } : {}),
  };
  if (flags.json) return log(JSON.stringify({ root: posix(root), proposal, links, infraFiles, notes, keptFromExisting: kept.map((k) => k.name) }, null, 2));
  log(`Scanned ${posix(root)}\n`);
  table(['service', 'type', 'path', 'repo', 'stack', 'checks', 'dev url'], services.map((s) => [s.name, s.type, s.path, s._repo, s.stack, Object.keys(s.commands).join(',') || '—', s.dev?.url ?? (s.mobile ? 'simulator' : '—')]));
  if (links.length) { log('\nLinks:'); for (const l of links) log(`  ${l.from} → ${l.to}   (${l.why})`); } else log('\nLinks: none found (fill "dependsOn" by hand if clients call backends)');
  if (infraFiles.length) log(`\nInfra files: ${infraFiles.join(', ')}`);
  if (notes.length) log(`\nTo check:\n  - ${notes.join('\n  - ')}`);
  log(`\nFull proposal: ${PL} detect --json`);
}

// ------------------------------------------------- direct-control helpers
// The task the user most likely means: the latest one that is not finished.
function cmdCurrent({ flags }) {
  const { root } = loadWorkspace();
  const db = readJson(tasksPath(root), { tasks: [] });
  const sorted = [...db.tasks].filter((t) => fs.existsSync(statePath(root, t.id))).sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  const open = sorted.find((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED');
  const t = open ?? (flags.any ? sorted[0] : null);
  if (!t) { log('NONE'); process.exit(3); }
  if (flags.json) {
    const st = readJson(statePath(root, t.id));
    const ws = readJson(path.join(root, MANIFEST_REL));
    return log(JSON.stringify({ id: t.id, status: t.status, stage: t.stage, services: t.services ?? [], qa: st.qa ?? [], depth: taskDepth(root, ws, t.id), defaultDepth: ws.qa?.defaultDepth ?? 'ask' }));
  }
  log(t.id);
}
// Add services (and their repos) to a running task, e.g. when a fix turns out to belong to another project.
function cmdAdd({ pos, flags }) {
  const [id, svcArg] = pos;
  if (!id || !svcArg) die('Usage: add <task-id> <service,service> [--allow-dirty]');
  const { root, ws } = loadWorkspace();
  const st = loadState(root, id);
  const wanted = svcArg.split(',').map((s) => s.trim()).filter(Boolean).filter((n) => !st.services.includes(getService(ws, n).name));
  if (!wanted.length) return log(`= ${id} already includes ${svcArg}`);
  const groups = groupRepos(root, ws, wanted);
  const own = branchMode(ws) === 'feature';
  const branch = st.repos[0]?.branch ?? `${ws.pipeline?.branchPrefix ?? 'feat/'}${id}`;
  for (const g of groups) {
    const known = st.repos.find((r) => r.root === g.root);
    if (known) { known.services = [...new Set([...known.services, ...g.services])]; continue; }
    const dirty = gitOut(g.root, ['status', '--porcelain', '--', ...scope(g)]);
    if (dirty && !flags['allow-dirty']) die(`${label(g)} has uncommitted changes:\n${dirty}\nCommit or stash them first (or pass --allow-dirty).`);
    g.base = gitOut(g.root, ['rev-parse', 'HEAD']);
    g.fromBranch = gitOut(g.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (own) {
      g.branch = branch;
      const exists = git(g.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { allowFail: true }).status === 0;
      git(g.root, exists ? ['checkout', '-q', branch] : ['checkout', '-q', '-b', branch]);
    } else {
      if (g.fromBranch === 'HEAD') die(`${label(g)}: detached HEAD — switch to a branch first`);
      g.branch = g.fromBranch; // працюємо в поточній гілці цього репозиторію
    }
    // keep the workspace repo last: it records submodule pointers after the others commit
    const wsIdx = st.repos.findIndex((r) => r.rel === '');
    if (wsIdx >= 0) st.repos.splice(wsIdx, 0, g); else st.repos.push(g);
  }
  st.services = [...st.services, ...wanted];
  if (Array.isArray(st.qa) && st.qa.length) st.qa = [...new Set([...st.qa, ...qaTargets(ws, st.services)])];
  saveState(root, st);
  updateTask(root, id, { services: st.services });
  log(`✔ ${id}: added ${wanted.join(', ')} (${own ? `branch ${branch}` : 'current branches'})`);
  log(`  QA now: ${(st.qa ?? []).join(', ') || 'skipped'}`);
}
// QA agents call this after writing their report: ties the verdict to the exact code that was tested.
function cmdStamp({ pos }) {
  const [id, kind] = pos;
  const file = { qa: 'qa.json', 'qa-mobile': 'qa-mobile.json' }[kind] ?? die('Usage: stamp <task-id> <qa|qa-mobile>');
  const { root } = loadWorkspace();
  const st = loadState(root, id);
  const verdict = readJson(path.join(taskDir(root, id), file), null)?.verdict ?? die(`.pipeline/${id}/${file} not found — write the report first`);
  const { ws } = loadWorkspace();
  const cov = coverageReport(root, ws, id, kind === 'qa' ? 'web' : 'mobile');
  if (!cov.ok) die(`Test coverage is below the "${cov.depth ?? '?'}" depth — not stamped:\n  - ${cov.problems.join('\n  - ')}\nAdd the missing cases (see: ${PL} playbook), re-run them, then stamp again.`, 2);
  st.stamps = { ...(st.stamps ?? {}), [kind]: { verdict, hash: fingerprint(st, [PIPELINE_EXCLUDE]), at: now() } };
  saveState(root, st);
  st.stamps[kind].depth = cov.depth; st.stamps[kind].cases = cov.total;
  saveState(root, st);
  log(`✔ ${kind} ${verdict} stamped for the current code of ${id} (depth ${cov.depth}, ${cov.total} cases)`);
}

// ------------------------------------------------------ QA depth & coverage
// Глибина тестування (метод «очі»: тестувальник сам дивиться на живий застосунок, а не пише сотні скриптів).
// perAc — мінімум перевірок на кожен критерій; cats — обовʼязкові категорії; widths — скільки різних ширин екрана
// мають пройти автоматичну перевірку верстки (веб); ліміт часу береться з eyes.mjs (BUDGET_MIN: 8 / 20 / 45 хв).
const DEPTHS = {
  smoke: { label: 'поверхневе', perAc: 1, widths: 3, cats: ['happy'] },
  deep: { label: 'поглиблене', perAc: 2, widths: 7, cats: ['happy', 'negative', 'boundary', 'state'] },
  exhaustive: { label: 'дуже ретельне', perAc: 4, widths: 13, cats: ['happy', 'negative', 'boundary', 'state', 'navigation', 'interrupt', 'network', 'a11y', 'visual'] },
};
const CATEGORIES = new Set(['happy', 'negative', 'boundary', 'partial', 'data', 'navigation', 'gesture', 'interrupt', 'network', 'state', 'a11y', 'visual', 'responsive', 'regression']);
function taskDepth(root, ws, id) {
  const st = fs.existsSync(statePath(root, id)) ? readJson(statePath(root, id)) : {};
  return st.depth ?? (DEPTHS[ws.qa?.defaultDepth] ? ws.qa.defaultDepth : null);
}
// Acceptance criteria ids from the spec ("AC-1", "AC-2", …).
function specAcs(root, id) {
  const text = readText(path.join(root, 'docs', 'specs', `${id}.md`));
  const section = /##[^\n]*Acceptance criteria[^\n]*\n([\s\S]*?)(\n## |\s*$)/i.exec(text)?.[1] ?? text;
  return [...new Set([...section.matchAll(/\bAC-(\d+)\b/g)].map((m) => `AC-${m[1]}`))];
}
function layoutWidths(root, id) {
  const rows = readText(path.join(taskDir(root, id), 'layout.jsonl')).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return [...new Set(rows.map((r) => r.width))].filter(Boolean).sort((a, b) => a - b);
}
/** Ідентифікатори K-n зі розділу «Consistency» у ТЗ: що має збігатися між поверхнями (додаток ↔ лист ↔ PDF). */
function specConsistency(root, id) {
  const text = readText(path.join(root, 'docs', 'specs', `${id}.md`));
  const section = /##[^\n]*Consistency[^\n]*\n([\s\S]*?)(\n## |\s*$)/i.exec(text)?.[1] ?? '';
  return [...new Set([...section.matchAll(/\bK-(\d+)\b/g)].map((m) => `K-${m[1]}`))];
}
/** Чи достатньо перевірок для глибини: кожен критерій, категорії, ширини екрана, збіг між поверхнями. Докази беруться лише з журналу eyes. */
function coverageReport(root, ws, id, kind) {
  const depth = taskDepth(root, ws, id);
  if (!depth) return { ok: false, depth: null, problems: [`depth is not set — ask the user and run: ${PL} mark ${id} depth=smoke|deep|exhaustive`] };
  const rule = DEPTHS[depth];
  const acs = specAcs(root, id);
  const { problems: reportProblems, report } = validateReport(root, id, kind, CATEGORIES);
  const problems = [];
  if (!acs.length) problems.push(`no "AC-<n>" found in docs/specs/${id}.md (Acceptance criteria section)`);
  if (reportProblems.length) problems.push(...reportProblems.slice(0, 15));
  const checks = (report?.checks ?? []).filter((c) => c.result !== 'blocked');
  const na = report?.not_applicable ?? {};
  // План (ризики й вибірка з матриці): без нього тестувальник перевіряє все підряд. Мінімум перевірок залежить від ризику критерію.
  const planRaw = readPlan(root, id);
  const { problems: planProblems, plan } = validatePlan(planRaw, acs);
  if (planProblems.length) problems.push(...planProblems.slice(0, 8).map((x) => `plan: ${x}`), `plan: write .pipeline/${id}/eyes/plan.json and run: ${PL} eyes plan (see ${PL} playbook, section "Triage")`);
  const riskOf = new Map((plan?.risks ?? []).map((r) => [r.ac, r.risk]));
  const needFor = (ac) => { const r = riskOf.get(ac) ?? 'high'; return r === 'low' ? 1 : r === 'medium' ? Math.max(1, Math.ceil(rule.perAc / 2)) : rule.perAc; };
  const perAc = acs.map((ac) => ({ ac, n: checks.filter((c) => c.ac === ac).length, need: needFor(ac), risk: riskOf.get(ac) ?? null }));
  for (const { ac, n, need, risk } of perAc) if (n < need) problems.push(`${ac}: ${n} check(s), need at least ${need} for ${depth}${risk ? ` (risk ${risk})` : ''}`);
  // Матриця (мови × екрани тощо): по представнику від кожного класу еквівалентності; клас, де є падіння, розширюється.
  const classCount = new Map();
  const classFail = new Set();
  for (const c of checks) if (c.class) { classCount.set(c.class, (classCount.get(c.class) ?? 0) + 1); if (c.result === 'failed') classFail.add(c.class); }
  for (const d of plan?.matrix ?? []) {
    const keys = d.classes.map((c) => `${d.dimension}/${c.name}`);
    const covered = keys.filter((k) => classCount.has(k));
    if (depth === 'smoke' ? !covered.length : covered.length < keys.length) {
      const missing = keys.filter((k) => !classCount.has(k));
      problems.push(`matrix ${d.dimension}: no check tagged "class" for ${(depth === 'smoke' ? keys : missing).join(', ')} (one representative per class is enough)`);
    }
    for (const k of keys) if (classFail.has(k) && (classCount.get(k) ?? 0) < 2) problems.push(`matrix ${k}: a check failed, so expand the class — test at least one more member of it (a bug in one member usually hits the others)`);
  }
  const present = new Set(checks.map((c) => c.category));
  const required = [...rule.cats, ...(kind === 'mobile' && depth !== 'smoke' ? ['interrupt'] : [])];
  let widths = null;
  if (kind === 'web' && !(typeof na.responsive === 'string' && na.responsive.trim().length >= 10)) {
    widths = layoutWidths(root, id);
    if (widths.length < rule.widths) problems.push(`responsive: layout was checked at ${widths.length} width(s) (${widths.join(', ') || 'none'}), need at least ${rule.widths} for ${depth} — run: ${PL} eyes sweep <name> on each changed screen/state (or declare not_applicable.responsive with a real reason)`);
  }
  for (const cat of new Set(required)) {
    if (present.has(cat)) continue;
    if (typeof na[cat] === 'string' && na[cat].trim().length >= 10) continue;
    problems.push(`category "${cat}" not covered (or declare not_applicable.${cat} with a real reason in the report)`);
  }
  const ks = specConsistency(root, id);
  const done = new Map((report?.consistency ?? []).map((k) => [k.id, k]));
  for (const k of ks) {
    const r = done.get(k);
    if (!r) problems.push(`consistency ${k} (spec) has no entry in the report: compare the surfaces (${PL} compare …) and record it`);
    else if (r.result === 'blocked') problems.push(`consistency ${k} is blocked — it must be checked`);
  }
  return { ok: !problems.length, depth, label: rule.label, total: checks.length, perAc, categories: [...present], widths, consistency: ks, problems };
}
function cmdCoverage({ pos, flags }) {
  const [id, kindArg] = pos;
  if (!id) die('Usage: coverage <task-id> [mobile|web]');
  const { root, ws } = loadWorkspace();
  loadState(root, id);
  const kinds = kindArg ? [kindArg] : (readJson(statePath(root, id)).qa ?? []).map((q) => (q === 'web' ? 'web' : 'mobile'));
  let ok = true;
  for (const kind of kinds) {
    const r = coverageReport(root, ws, id, kind);
    if (flags.json) { log(JSON.stringify({ kind, ...r })); ok &&= r.ok; continue; }
    log(`${r.ok ? '✔' : '✖'} ${kind} coverage — depth: ${r.depth ?? '?'}${r.label ? ` (${r.label})` : ''}, cases: ${r.total ?? 0}`);
    for (const p of r.perAc ?? []) log(`   ${p.ac}: ${p.n}/${p.need}${p.risk ? ` (ризик ${p.risk})` : ""}`);
    if (r.categories?.length) log(`   categories: ${r.categories.join(', ')}`);
    if (r.widths) log(`   layout widths checked: ${r.widths.join(', ') || 'none'}`);
    for (const p of r.problems) log(`   ✖ ${p}`);
    ok &&= r.ok;
  }
  if (!ok) process.exit(1);
}

// ------------------------------------------------------------ guard hook
// `git` followed by any global options (-C dir, -c k=v, --no-pager…) before the subcommand.
const G = String.raw`\bgit(?:\s+(?:-C|-c)\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+`;
const gre = (rest) => new RegExp(G + rest);
const DENY = [
  [gre(String.raw`push\b`), 'git push is done by you or by a deploy step in workspace.json, never directly by an agent'],
  [gre(String.raw`reset\b[^|;&]*--hard\b`), 'use "pipeline.mjs rollback" (recoverable stash) instead of git reset --hard'],
  [gre(String.raw`clean\b[^|;&]*\s-[a-zA-Z]*[fdx]`), 'git clean deletes untracked work; use "pipeline.mjs rollback"'],
  [gre(String.raw`(checkout|restore)\s+(--\s+)?\.(\s|$)`), 'discarding all changes is not allowed; use "pipeline.mjs rollback"'],
  [gre(String.raw`(rebase|filter-branch|filter-repo)\b`), 'history rewriting is not allowed in the pipeline'],
  [gre(String.raw`branch\s+[^|;&]*-D\b`), 'deleting branches is not allowed'],
  [/\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(\/|~|\$HOME|\.{1,2}\/?|\*)(\s|$)/, 'recursive delete of root/home/project'],
  [/(^|[\s;|&(])(printenv|env)\s*($|[|;&])/, 'dumping environment variables can leak secrets'],
  [/(^|[\s;|&])(cat|less|more|head|tail|bat|nl|strings|xxd|base64|source|\.)\s[^|;&]*(^|[\s/'"])\.env(\.(?!example\b|sample\b|template\b)[\w.-]+)?(?=$|[\s'"|;&])/, 'reading .env files can leak secrets; use .env.example'],
  [/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z)?sh\b/, 'piping a remote script into a shell'],
  [/\bnpm\s+publish\b|\bdocker\s+push\b/, 'publishing is a deploy step — configure it in workspace.json "deploy"'],
];
const ASK = [
  [/pipeline\.mjs\s+deploy\b[^|;&]*--approved/, 'Deploy to an approval-only environment. Allow only if YOU asked for this deploy in this chat.'],
  [gre(String.raw`commit\b[^|;&]*--no-verify`), 'Commit that skips git hooks.'],
];
// Розробникам заборонено тестувати в браузері чи на симуляторі: це робота тестувальника.
const DEV_AGENTS = /^team-(backend|frontend|mobile)$/;
const DEV_DENY = [
  [/\bpipeline\.mjs\s+(sim|screen|eyes|run|run-wait|pretest|mail)\b/, 'developers do not run the simulator, the tester tools or other roles — the orchestrator does'],
  [/\bxcrun\s+simctl\b|\bmaestro\b|\badb\s|\bemulator\s+-|open\s+-a\s+Simulator/, 'developers do not start simulators/emulators — the tester does'],
  [/\b(expo\s+run:(ios|android)|react-native\s+run-(ios|android)|npx\s+(-y\s+)?playwright|playwright\s+(test|open|codegen|screenshot))/, 'developers do not run e2e/browser checks — the tester does'],
];
function cmdGuard() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  if (input.tool_name && input.tool_name !== 'Bash') process.exit(0);
  const cmd = String(input.tool_input?.command ?? '');
  if (!cmd || !findRoot(input.cwd || process.cwd())) process.exit(0); // active only inside a team workspace
  if (DEV_AGENTS.test(String(input.agent_type ?? ''))) for (const [re, why] of DEV_DENY) if (re.test(cmd)) { console.error(`BLOCKED by team-kit guard: ${why}`); process.exit(2); }
  for (const [re, why] of DENY) if (re.test(cmd)) { console.error(`BLOCKED by team-kit guard: ${why}`); process.exit(2); }
  for (const [re, why] of ASK) {
    if (re.test(cmd)) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: why } }));
      process.exit(0);
    }
  }
  process.exit(0);
}

// ------------------------------------- hooks: перевірки після правки (post-edit) і журнал витрат (usage)
/** Файли, які форматуємо prettier після правки. */
const FORMAT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|css|scss|json)$/;
/** Конфіги prettier: без жодного з них форматування не запускаємо, щоб не переписати стиль проєкту. */
const PRETTIER_CONFIGS = ['.prettierrc', '.prettierrc.json', '.prettierrc.json5', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.ts', '.prettierrc.yaml', '.prettierrc.yml', '.prettierrc.toml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs', 'prettier.config.ts'];
/** Конфіги eslint (flat і старі): без них eslint не запускаємо. */
const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml'];
/** Ролі-розробники: після їх запуску в Gemini/Codex проганяємо ті самі перевірки, що й hook post-edit у Claude. */
const DEV_ROLES = new Set(['team-backend', 'team-frontend', 'team-mobile']);
/** Скільки рядків проблем максимум повертаємо агенту за раз (решта — «ще N»), щоб не роздувати контекст. */
const POST_EDIT_MAX_LINES = 10;

/** Перетворює glob (**, *, ?) на RegExp для шляху відносно кореня workspace. */
function globToRegExp(glob) {
  /** Тіло регулярного виразу, яке збираємо посимвольно. */
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Чи підпадає файл під виключення аудиту (lock-файли, dist, docs…) або conventions.comments.exclude. */
function isExcludedFile(ws, rel) {
  return [...AUDIT_EXCLUDES, ...(ws.conventions?.comments?.exclude ?? [])].some((g) => globToRegExp(g).test(rel));
}

/** Шукає вгору від dir (не вище stop) теку з одним із файлів names або з ключем pkgKey у package.json. */
function findUp(dir, stop, names, pkgKey) {
  /** Поточна тека пошуку. */
  let d = dir;
  for (;;) {
    if (names.some((n) => fs.existsSync(path.join(d, n)))) return d;
    if (pkgKey && readJson(path.join(d, 'package.json'), {})?.[pkgKey]) return d;
    if (d === stop || path.dirname(d) === d) return null;
    d = path.dirname(d);
  }
}

/** Локальний бінарник node_modules/.bin/<name> вгору від dir до stop (глобальні не беремо: версія має бути проєктна). */
function localBin(dir, stop, name) {
  /** Поточна тека пошуку. */
  let d = dir;
  for (;;) {
    const bin = path.join(d, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
    if (fs.existsSync(bin)) return bin;
    if (d === stop || path.dirname(d) === d) return null;
    d = path.dirname(d);
  }
}

/** Номери доданих/змінених рядків файлу відносно HEAD; null = файл новий або не в git (перевіряємо весь). */
function addedLinesOfFile(abs) {
  const dir = path.dirname(abs);
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return null;
  /** Корінь git-репозиторію, якому належить файл. */
  const repo = top.stdout.trim();
  const relToRepo = posix(path.relative(repo, abs));
  if (spawnSync('git', ['-C', repo, 'ls-files', '--error-unmatch', relToRepo], { encoding: 'utf8' }).status !== 0) return null;
  const diff = spawnSync('git', ['-C', repo, 'diff', '-U0', '--no-color', 'HEAD', '--', relToRepo], { encoding: 'utf8', maxBuffer: 1 << 26 });
  return addedLines(diff.stdout ?? '').get(relToRepo) ?? new Set();
}

/** Усі перевірки одного файлу після правки: prettier --write, eslint --fix, коментарі. Повертає { problems, fixed }. */
function postEditChecks(root, ws, rel) {
  /** Що вмикати: workspace.json → pipeline.postEdit (false — усе вимкнено). */
  const cfg = ws.pipeline?.postEdit === false ? null : { format: true, lint: true, comments: true, ...(ws.pipeline?.postEdit ?? {}) };
  /** Знайдені проблеми (рядки для агента) і що виправлено автоматично. */
  const problems = []; const fixed = [];
  if (!cfg || isExcludedFile(ws, rel)) return { problems, fixed };
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return { problems, fixed };
  const svc = ws.services.find((s) => s.name === ownerOf(ws, rel).service);
  /** Тека сервісу: звідти запускаємо інструменти, вище неї (крім кореня) не шукаємо. */
  const svcDir = svc ? path.resolve(root, svc.path) : root;
  const dir = path.dirname(abs);
  if (cfg.format && FORMAT_FILE.test(rel) && findUp(dir, root, PRETTIER_CONFIGS, 'prettier')) {
    const bin = localBin(dir, root, 'prettier');
    if (bin) {
      const before = fs.readFileSync(abs, 'utf8');
      const r = spawnSync(bin, ['--write', '--log-level', 'warn', abs], { cwd: svcDir, encoding: 'utf8', timeout: 20000 });
      if (r.status === 0 && fs.readFileSync(abs, 'utf8') !== before) fixed.push('prettier');
      else if (r.status !== 0 && /SyntaxError|\[error\]/.test(`${r.stderr}`)) problems.push(`prettier: ${String(r.stderr).trim().split('\n').slice(0, 2).join(' ')}`);
    }
  }
  if (cfg.lint && CODE_FILE.test(rel) && findUp(dir, root, ESLINT_CONFIGS, 'eslintConfig')) {
    const bin = localBin(dir, root, 'eslint');
    if (bin) {
      /** eslint 9 знає --no-warn-ignored; eslint 8 на нього падає — тоді повторюємо без нього. */
      const lint = (extra) => spawnSync(bin, ['--fix', '--quiet', '--format', 'unix', ...extra, abs], { cwd: svcDir, encoding: 'utf8', timeout: 45000, maxBuffer: 1 << 24 });
      let r = lint(['--no-warn-ignored']);
      if (r.status === 2 && /no-warn-ignored/.test(`${r.stderr}${r.stdout}`)) r = lint([]);
      if (r.status === 1) problems.push(...String(r.stdout).split('\n').filter((l) => /:\d+:\d+:/.test(l)).map((l) => `eslint ${posix(l).replace(`${posix(root)}/`, '')}`));
    }
  }
  if (cfg.comments && commentsEnforced(ws) && CODE_FILE.test(rel) && !SKIP_FILE.test(rel)) {
    const added = addedLinesOfFile(abs);
    if (added === null || added.size) problems.push(...commentViolationsInFile(root, ws, rel, added).map((v) => `comments ${v.file}:${v.line} [${v.kind}] ${v.problem} → ${v.code}`));
  }
  return { problems, fixed };
}

/** Короткий текст проблем для агента: не більше POST_EDIT_MAX_LINES рядків. */
function problemsText(problems) {
  const head = problems.slice(0, POST_EDIT_MAX_LINES);
  return [...head, ...(problems.length > head.length ? [`… and ${problems.length - head.length} more (fix these first, they will show again)`] : [])].join('\n');
}

/** Hook PostToolUse (Edit|Write|MultiEdit): перевіряє щойно змінений файл і повертає агенту лише проблеми. */
function cmdPostEdit() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  const file = input.tool_input?.file_path;
  if (!file) process.exit(0);
  const abs = path.resolve(input.cwd || process.cwd(), file);
  const root = findRoot(path.dirname(abs));
  if (!root) process.exit(0); // лише всередині team-workspace
  const rel = cleanPath(path.relative(root, abs));
  const ws = readJson(path.join(root, MANIFEST_REL), null);
  if (!ws?.services) process.exit(0);
  /** Результат перевірок; будь-яка внутрішня помилка не повинна заважати агенту. */
  let res = { problems: [], fixed: [] };
  try { res = postEditChecks(root, ws, rel); } catch { process.exit(0); }
  if (!res.problems.length) process.exit(0);
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: `Post-edit checks for ${rel}${res.fixed.length ? ` (auto-fixed: ${res.fixed.join(', ')})` : ''} — fix now, before you report:\n${problemsText(res.problems)}`,
  }));
  process.exit(0);
}

/** Змінені й нові файли робочої копії в теці сервісу (для перевірок після ролі в Gemini/Codex). */
function changedFilesIn(root, svcPath) {
  const dir = path.resolve(root, svcPath);
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return [];
  const repo = top.stdout.trim();
  const st = spawnSync('git', ['-C', repo, 'status', '--porcelain', '-uall', '--', dir], { encoding: 'utf8', maxBuffer: 1 << 24 });
  return String(st.stdout).split('\n').filter((l) => l && !l.startsWith(' D') && !l.startsWith('D '))
    .map((l) => l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))
    .map((f) => cleanPath(path.relative(root, path.join(repo, f))))
    .filter((f) => !/(^|\/)node_modules\//.test(f));
}

/** pl check-files <file..> | --service <name>: ті самі перевірки, що й hook post-edit (для Gemini/Codex і вручну). Exit 1 — є проблеми. */
function cmdCheckFiles({ pos, flags }) {
  const { root, ws } = loadWorkspace();
  /** Файли для перевірки: передані явно або всі змінені в сервісі. */
  const files = flags.service ? changedFilesIn(root, getService(ws, flags.service).path) : pos.map((f) => cleanPath(path.relative(root, path.resolve(f))));
  if (!files.length) return log('✔ check-files: nothing changed');
  /** Усі проблеми з усіх файлів. */
  const all = [];
  for (const rel of files) all.push(...postEditChecks(root, ws, rel).problems);
  if (!all.length) return log(`✔ check-files: ${files.length} file(s) clean`);
  log(problemsText(all));
  process.exit(1);
}

/** Сумарні витрати з транскрипту JSONL: токени за унікальними відповідями моделі, виклики інструментів, проміжок часу. */
function transcriptUsage(file, skipSidechain) {
  /** Відповіді моделі за id (одне повідомлення може бути записане кількома рядками — беремо останній usage). */
  const msgs = new Map();
  /** Унікальні виклики інструментів. */
  const tools = new Set();
  /** Час першого й останнього запису (мс). */
  let first = null; let last = null;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (skipSidechain && e.isSidechain) continue;
    const ts = Date.parse(e.timestamp ?? '');
    if (!Number.isNaN(ts)) { first ??= ts; last = ts; }
    const m = e.message;
    if (e.type !== 'assistant' || !m) continue;
    if (m.usage) msgs.set(m.id ?? e.uuid, { usage: m.usage, model: m.model });
    for (const c of Array.isArray(m.content) ? m.content : []) if (c?.type === 'tool_use') tools.add(c.id ?? `${tools.size}`);
  }
  /** Підсумок по всіх відповідях. */
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: msgs.size, tools: tools.size, ms: first && last ? last - first : 0, model: null };
  /** Скільки відповідей дала кожна модель (у підсумок — найчастіша). */
  const models = {};
  for (const { usage: u, model } of msgs.values()) {
    sum.input += u.input_tokens ?? 0; sum.output += u.output_tokens ?? 0;
    sum.cacheRead += u.cache_read_input_tokens ?? 0; sum.cacheWrite += u.cache_creation_input_tokens ?? 0;
    if (model) models[model] = (models[model] ?? 0) + 1;
  }
  sum.model = Object.entries(models).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return sum;
}

/** Числові поля журналу витрат. */
const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'tools', 'ms'];

/** Задача, до якої записуємо витрати: відкрита, інакше остання змінена, інакше adhoc. */
function usageTaskId(root) {
  const tasks = readJson(tasksPath(root), { tasks: [] }).tasks ?? [];
  const sorted = [...tasks].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return (sorted.find((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED') ?? sorted[0])?.id ?? 'adhoc';
}

/** Додає рядок у .pipeline/<id>/events.jsonl. */
function appendUsageEvent(root, id, event) {
  const file = path.join(taskDir(root, id), 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ts: now(), task: id, ...event })}\n`);
}

/** Hook SubagentStop / Stop: дописує в журнал приріст витрат агента (або оркестратора) з останнього запису. */
function cmdUsageHook() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  try {
    const root = findRoot(input.cwd || process.cwd());
    if (!root) process.exit(0);
    const sub = input.hook_event_name === 'SubagentStop';
    /** Транскрипт: свій у субагента, головний — в оркестратора (без вкладених гілок). */
    const file = sub ? input.agent_transcript_path : input.transcript_path;
    if (!file) process.exit(0);
    const totals = transcriptUsage(file.replace(/^~(?=\/)/, os.homedir()), !sub);
    if (!totals) process.exit(0);
    /** Ключ лічильника: агент або сесія; зберігаємо останні підсумки, щоб писати лише приріст. */
    const key = sub ? `agent:${input.agent_id}` : `main:${input.session_id}`;
    const cursorFile = path.join(root, '.pipeline', '.usage-cursor.json');
    const cursor = readJson(cursorFile, {});
    const prev = cursor[key] ?? {};
    const delta = Object.fromEntries(USAGE_FIELDS.map((f) => [f, Math.max(0, (totals[f] ?? 0) - (prev[f] ?? 0))]));
    cursor[key] = { ...Object.fromEntries(USAGE_FIELDS.map((f) => [f, totals[f]])), at: now() };
    for (const [k, v] of Object.entries(cursor)) if (Date.now() - Date.parse(v.at ?? 0) > 14 * 864e5) delete cursor[k]; // старі ключі прибираємо
    writeJson(cursorFile, cursor);
    if (!delta.input && !delta.output && !delta.cacheRead && !delta.cacheWrite) process.exit(0);
    appendUsageEvent(root, usageTaskId(root), {
      agent: sub ? (input.agent_type || 'subagent') : 'orchestrator', host: 'claude', model: totals.model,
      ...delta, ms: sub ? delta.ms : undefined, // час оркестратора включає паузи людини — не рахуємо
    });
  } catch { /* журнал не критичний */ }
  process.exit(0);
}

/** Токени Codex з логу `codex exec` (рядок «tokens used …»), якщо він є; інакше null. */
function codexTokens(raw) {
  const m = /tokens used[:\s]*([\d,\s]+)/i.exec(String(raw ?? ''));
  return m ? Number(m[1].replace(/[,\s]/g, '')) || null : null;
}

/** Вага токенів для частки витрат: читання з кешу ~10× дешевше за звичайний вхід, запис у кеш ~1.25×. */
const usageWeight = (e) => (e.input ?? 0) + (e.cacheWrite ?? 0) * 1.25 + (e.cacheRead ?? 0) * 0.1 + (e.output ?? 0) * 5 + (e.totalTokens ?? 0);

/** Скорочує число: 1234567 → 1.2M. */
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));

/** pl stats [<id>|--all] [--json]: витрати по ролях із журналу events.jsonl. */
function cmdStats({ pos, flags }) {
  const { root } = loadWorkspace();
  /** Задачі, які показуємо. */
  const ids = flags.all ? fs.readdirSync(path.join(root, '.pipeline')).filter((d) => fs.existsSync(path.join(taskDir(root, d), 'events.jsonl'))) : [pos[0] ?? usageTaskId(root)];
  /** Усі події вибраних задач. */
  const events = ids.flatMap((id) => {
    const f = path.join(taskDir(root, id), 'events.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  });
  if (!events.length) return log(`No usage yet for ${ids.join(', ')} (the journal fills while agents work; Claude Code hooks: re-run install.sh).`);
  /** Підсумки по агентах (агент + хост). */
  const by = new Map();
  for (const e of events) {
    const k = `${e.agent}${e.host && e.host !== 'claude' ? ` (${e.host})` : ''}`;
    const a = by.get(k) ?? { agent: k, runs: 0, models: new Set(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, tools: 0, ms: 0, failed: 0 };
    a.runs++; if (e.model) a.models.add(String(e.model).replace(/^claude-/, ''));
    for (const f of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'tools', 'ms']) a[f] += e[f] ?? 0;
    if (e.ok === false) a.failed++;
    by.set(k, a);
  }
  const rows = [...by.values()].sort((a, b) => usageWeight(b) - usageWeight(a));
  const total = rows.reduce((s, a) => s + usageWeight(a), 0) || 1;
  if (flags.json) return log(JSON.stringify(rows.map((a) => ({ ...a, models: [...a.models], share: usageWeight(a) / total })), null, 2));
  log(`Task: ${ids.join(', ')}`);
  table(['agent', 'runs', 'model', 'tools', 'min', 'input', 'cache r', 'cache w', 'output', 'other', 'share'], rows.map((a) => [
    a.agent, `${a.runs}${a.failed ? ` (${a.failed} failed)` : ''}`, [...a.models].join(',') || '-', a.tools || '-', a.ms ? (a.ms / 60000).toFixed(1) : '-',
    short(a.input), short(a.cacheRead), short(a.cacheWrite), short(a.output), a.totalTokens ? short(a.totalTokens) : '-', `${Math.round((usageWeight(a) / total) * 100)}%`,
  ]));
  log('share = weighted tokens (cache read ×0.1, cache write ×1.25, output ×5; model price not included); "other" = Codex total tokens. Gemini runs are logged without tokens.');
}

// ------------------------------- hooks: межі запису, ліміт викликів, формат відповіді субагента
/** Інструменти, що пишуть файли: для них перевіряємо межі запису ролі. */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Ліміт викликів інструментів за один запуск ролі (перевизначається в workspace.json → pipeline.maxToolCalls.<роль>). */
const TOOL_CALL_LIMITS = { 'team-scout': 60, 'team-reviewer': 80, 'team-designer': 200, 'team-backend': 250, 'team-frontend': 250, 'team-mobile': 250, 'team-qa': 400, 'team-qa-mobile': 400 };
/** Формат фінальної відповіді ролей (з agents/*.md): чи потрібен рядок STATUS і скільки рядків максимум. */
const REPLY_RULES = {
  'team-backend': { status: true, max: 15 }, 'team-frontend': { status: true, max: 15 }, 'team-mobile': { status: true, max: 15 },
  'team-designer': { status: true, max: 12 }, 'team-qa': { status: true, max: 12 }, 'team-qa-mobile': { status: true, max: 12 },
  'team-reviewer': { status: false, max: 6 }, 'team-scout': { status: true, max: 5 },
};
/** Запас понад ліміт рядків, щоб не чіплятися до 16-го рядка замість 15. */
const REPLY_SLACK = 4;
/** Скільки разів розробник може запустити ту саму команду, не змінивши жодного файлу. */
const SAME_CMD_LIMIT = 2;

/** Чи може роль agent писати файл rel (шлях від кореня workspace). Повертає null — можна, або текст причини відмови. */
function writeScopeProblem(root, ws, agent, rel) {
  if (rel.startsWith('../') || path.isAbsolute(rel)) return null; // поза workspace (тимчасові файли) — не наша зона
  const under = (p) => p && (rel === cleanPath(p) || rel.startsWith(`${cleanPath(p)}/`));
  // службові файли пайплайна змінює лише рушій
  if (/^\.pipeline\/(workspace\.json|tasks\.json|[^/]+\/state\.json)$/.test(rel)) return `${rel} is managed by the pipeline engine — use ${PL} commands, never edit it`;
  if (rel.startsWith('.pipeline/')) return null; // звіти й робочі файли ролей
  if (agent === 'team-designer') return under('docs/design') ? null : 'the designer writes only docs/design/ and .pipeline/<id>/';
  if (agent === 'team-qa') return under(ws.e2e?.path) ? null : `the web tester writes only .pipeline/<id>/ and ${ws.e2e?.path ?? 'the e2e folder'}`;
  if (agent === 'team-qa-mobile') return under(ws.e2eMobile?.path) ? null : `the mobile tester writes only .pipeline/<id>/ and ${ws.e2eMobile?.path ?? 'the e2eMobile folder'}`;
  if (agent === 'team-scout' || agent === 'team-reviewer') return `${agent} is read-only: it writes only its report under .pipeline/<id>/`;
  if (!DEV_ROLES.has(agent)) return null;
  if (agent === 'team-backend' && under(ws.contracts?.path)) return null; // контракт свого сервісу, коли спека це вимагає
  const owner = ownerOf(ws, rel);
  if (owner.agent !== agent) return `${rel} belongs to ${owner.agent}${owner.service ? ` (service ${owner.service})` : ''}, not to you. Reply STATUS: BLOCKED and say what is needed there`;
  // якщо є відкрита задача — лише її сервіси
  const id = usageTaskId(root);
  const st = id !== 'adhoc' && fs.existsSync(statePath(root, id)) ? readJson(statePath(root, id), {}) : null;
  if (st?.services?.length && owner.service && !st.services.includes(owner.service)) return `service ${owner.service} is not part of task ${id} (${st.services.join(', ')}). Reply STATUS: BLOCKED; the orchestrator adds it with "${PL} add"`;
  return null;
}

/** Команди, які скаут може запускати в Bash (лише читання). */
const SCOUT_COMMANDS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'find', 'wc', 'sed', 'git', 'pwd', 'tree', 'file', 'stat', 'sort', 'uniq', 'cut', 'jq', 'diff', 'basename', 'dirname', 'realpath', 'echo', 'node']);
/** Підкоманди git, що нічого не змінюють. */
const SCOUT_GIT = new Set(['show', 'log', 'diff', 'blame', 'grep', 'ls-files', 'ls-tree', 'status', 'rev-parse', 'shortlog', 'describe', 'cat-file']);
/** Команди рушія, які скаут може викликати. */
const SCOUT_PL = /pipeline\.mjs\s+(services|conventions|current|status|owner|who|detect)\b/;

/** Чому команда скаута не є «лише читанням» (null — можна). */
function readOnlyProblem(cmd) {
  // безпечні перенаправлення прибираємо, решта перенаправлень — запис у файл
  const c = cmd.replace(/\d?>\s*\/dev\/null|2>&1/g, '');
  if (/`|\$\(/.test(c)) return 'no command substitution ($(...) or backticks)';
  if (/(^|[^<])>/.test(c) || /\btee\b/.test(c)) return 'no output redirection: you write only .pipeline/<id>/context.md with your Write tool';
  for (const seg of c.split(/\|\||&&|;|\||\n/).map((x) => x.trim()).filter(Boolean)) {
    const words = seg.replace(/^(\w+=\S*\s+)+/, '').split(/\s+/);
    const bin = path.basename(words[0] ?? '');
    if (!SCOUT_COMMANDS.has(bin)) return `"${bin}" is not a read-only command`;
    if (bin === 'git' && !SCOUT_GIT.has(words.find((w, i) => i > 0 && !w.startsWith('-')) ?? '')) return 'only read-only git: show, log, diff, blame, grep, ls-files, status';
    if (bin === 'sed' && (!words.includes('-n') || words.some((w) => /^-[a-zA-Z]*i/.test(w)))) return 'sed only as "sed -n" (reading), never -i';
    if (bin === 'find' && words.some((w) => /^-(delete|exec|execdir|ok|fprint)/.test(w))) return 'find without -delete / -exec';
    if (bin === 'node' && !SCOUT_PL.test(seg)) return 'node only for read-only pipeline commands (services, conventions, current, status, owner)';
  }
  return null;
}

/** Дії головної сесії, які означають «оркестратор сам досліджує код». */
function isOrchestratorDigging(tool, input, root) {
  if (tool === 'Grep' || tool === 'Glob') return true;
  if (tool === 'Read') {
    const rel = cleanPath(path.relative(root, path.resolve(input.cwd || root, String(input.tool_input?.file_path ?? ''))));
    return !/^(\.pipeline\/|docs\/)/.test(rel) && !/(^|\/)(CLAUDE|AGENTS)\.md$/.test(rel);
  }
  if (tool === 'Bash') {
    const cmd = String(input.tool_input?.command ?? '');
    return !/pipeline\.mjs/.test(cmd) && (/node_modules/.test(cmd) || /(^|[;&|]\s*)(cat|head|tail|sed|grep|rg|find)\b|\bgit\s+(show|log|diff|blame)\b/.test(cmd));
  }
  return false;
}

/** Лічильник досліджень оркестратора у відкритій задачі: нагадування кожні N читань, жорсткий ліміт — лише якщо заданий. */
function orchestratorWatch(input, root) {
  const ws = readJson(path.join(root, MANIFEST_REL), {});
  const tasks = readJson(tasksPath(root), { tasks: [] }).tasks ?? [];
  const open = tasks.filter((t) => t.status === 'IN_PROGRESS').sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0];
  if (!open || !isOrchestratorDigging(String(input.tool_name ?? ''), input, root)) return null;
  const dir = path.join(root, '.pipeline', '.agents');
  const file = path.join(dir, `main-${String(input.session_id ?? 'x').replace(/[^\w.-]/g, '_')}.json`);
  const prev = readJson(file, {});
  const st = prev.task === open.id ? prev : { task: open.id, reads: 0 };
  st.reads++;
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(st)); } catch { /* не критично */ }
  const every = Number(ws.pipeline?.orchestratorReadWarn ?? 10);
  const hard = Number(ws.pipeline?.orchestratorReadLimit ?? 0);
  const advice = `Investigation is not the orchestrator's job: call team-scout again with exact questions (it has read-only Bash: git show/log, grep, node_modules sources) or give the developer "find the root cause and fix" with the symptoms. Read only .pipeline/${open.id}/context.md and specs yourself.`;
  if (hard && st.reads > hard) return ['deny', `Orchestrator read limit (${hard}) for task ${open.id} reached. ${advice}`];
  if (st.reads % every === 0) return [null, `Note: you (the orchestrator, the most expensive model) have done ${st.reads} code reads/searches yourself in task ${open.id}. ${advice}`];
  return null;
}

/** Відповідь hook PreToolUse: заборона з поясненням для агента або додатковий контекст. */
function preToolOutput(decision, text) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(decision ? { permissionDecision: decision, permissionDecisionReason: text } : { additionalContext: text }) } }));
  process.exit(0);
}

/** Hook PreToolUse для ролей набору (team-*): ліміт викликів, однакові команди поспіль, межі запису. */
function cmdAgentGuard() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  const agent = String(input.agent_type ?? '');
  if (!agent && !input.agent_id) { // головна сесія (оркестратор): лише лічильник власних розслідувань
    const root = findRoot(input.cwd || process.cwd());
    /** Нагадування або заборона для оркестратора. */
    let out = null;
    try { out = root ? orchestratorWatch(input, root) : null; } catch { out = null; }
    if (out) preToolOutput(out[0], out[1]);
    process.exit(0);
  }
  if (!MODEL_MATRIX[agent]) process.exit(0); // чужі агенти — без обмежень
  const root = findRoot(input.cwd || process.cwd());
  if (!root) process.exit(0);
  const ws = readJson(path.join(root, MANIFEST_REL), null);
  if (!ws?.services) process.exit(0);
  const tool = String(input.tool_name ?? '');
  /** Лічильники цього запуску ролі (за agent_id). */
  const dir = path.join(root, '.pipeline', '.agents');
  const file = path.join(dir, `${String(input.agent_id ?? 'unknown').replace(/[^\w.-]/g, '_')}.json`);
  const st = readJson(file, { agent, calls: 0, sinceEdit: {}, warned: false });
  st.calls++;
  const limit = Number(ws.pipeline?.maxToolCalls?.[agent] ?? TOOL_CALL_LIMITS[agent]);
  /** Рішення, яке повернемо після збереження лічильників. */
  let out = null;
  if (st.calls > limit) {
    out = ['deny', `Tool-call limit for ${agent} reached (${limit}). Stop now: do not call more tools. Reply with STATUS: BLOCKED, what is done, what is left and why it took so long.`];
  } else if (tool === 'Bash' && agent === 'team-scout') { // скаут: shell лише для читання
    const problem = readOnlyProblem(String(input.tool_input?.command ?? ''));
    if (problem) out = ['deny', `team-scout has a read-only shell: ${problem}. Allowed: git show/log/diff/blame/grep, grep/rg, cat/head/tail, sed -n, ls/find, wc.`];
  } else if (tool === 'Bash' && DEV_ROLES.has(agent)) { // тестувальники й дизайнер законно повторюють ті самі команди (eyes, design-shot)
    const cmd = String(input.tool_input?.command ?? '').trim().replace(/\s+/g, ' ');
    st.sinceEdit[cmd] = (st.sinceEdit[cmd] ?? 0) + 1;
    if (st.sinceEdit[cmd] > SAME_CMD_LIMIT) out = ['deny', `You already ran this exact command ${SAME_CMD_LIMIT} times without changing any file. Repeating it will not help: fix the cause, try a different approach, or reply STATUS: BLOCKED with the error text.`];
  } else if (WRITE_TOOLS.has(tool)) {
    const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const problem = target ? writeScopeProblem(root, ws, agent, cleanPath(path.relative(root, path.resolve(input.cwd || root, target)))) : null;
    if (problem) out = ['deny', `Write blocked by team-kit scope: ${problem}.`];
    else st.sinceEdit = {}; // файл змінено — повтор команди знову має сенс
  }
  if (!out && !st.warned && st.calls >= Math.floor(limit * 0.8)) {
    st.warned = true;
    out = [null, `Note: ${st.calls} of ${limit} tool calls used for this ${agent} run. Wrap up: finish the essential part and reply.`];
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(st));
    for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > 3 * 864e5) fs.rmSync(p, { force: true }); } // старі лічильники
  } catch { /* лічильник не критичний */ }
  if (out) preToolOutput(out[0], out[1]);
  process.exit(0);
}

/** Що не так із фінальною відповіддю ролі: порожній список — усе гаразд. */
function replyProblems(agent, text) {
  const rule = REPLY_RULES[agent];
  if (!rule) return [];
  /** Значущі рядки відповіді (без порожніх і рамок блоку коду). */
  const lines = String(text ?? '').split('\n').filter((l) => l.trim() && !/^\s*```/.test(l));
  const problems = [];
  if (!lines.length) problems.push('the final reply is empty');
  if (rule.status && !/^\W*STATUS:\s*\**\s*(DONE|BLOCKED|QUESTIONS)\b/m.test(text ?? '')) problems.push('there is no "STATUS: DONE | BLOCKED | QUESTIONS" line');
  if (lines.length > rule.max + REPLY_SLACK) problems.push(`it has ${lines.length} lines, the limit is ${rule.max}: move details into your report file under .pipeline/<id>/`);
  return problems;
}

/** Hook SubagentStop (ролі team-*): якщо відповідь не за форматом — роль один раз переписує її сама. */
function cmdReplyCheck() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  if (input.stop_hook_active) process.exit(0); // вже переписувала — більше не тримаємо, щоб не зациклити
  const agent = String(input.agent_type ?? '');
  if (!REPLY_RULES[agent] || !findRoot(input.cwd || process.cwd())) process.exit(0);
  const problems = replyProblems(agent, input.last_assistant_message);
  if (!problems.length) process.exit(0);
  process.stdout.write(JSON.stringify({ decision: 'block', reason: `Your final reply does not follow the ${agent} reply format: ${problems.join('; ')}. Do not redo the work. Write ONLY the final reply again, in the format from the end of your instructions.` }));
  process.exit(0);
}

/** Змінені файли в усіх сервісах workspace (для перевірки меж запису після ролі в Gemini/Codex). */
function changedFilesAll(root, ws) {
  /** Унікальні шляхи (кілька сервісів можуть жити в одному репозиторії). */
  const seen = new Set();
  for (const s of ws.services) for (const f of changedFilesIn(root, s.path)) seen.add(f);
  return seen;
}

// --------------------------------- hooks: обрізання шумного виводу, стан задачі на старті сесії
/** «Шумні» команди: тести, збірки, встановлення пакетів. Лише їхній вивід скорочуємо (cat, git diff, pl rules — ніколи). */
const NOISY_CMD = /^(\S+=\S+\s+)*(npm|pnpm|yarn|bun|npx|pnpx|bunx|jest|vitest|tsc|eslint|playwright|pod|xcodebuild|xcrun|gradle|\.\/gradlew|gradlew|expo|eas|docker|docker-compose|pip3?|poetry|cargo|go|make|mvn|composer|dotnet|flutter)\b/;
/** Рядки, які завжди лишаємо: помилки, падіння тестів, підсумки. */
const IMPORTANT_LINE = /(error|fail|failed|failing|✖|✗|×|panic|exception|cannot|could not|not found|missing|denied|ERR!|FAIL\b|Tests?:|Test Suites:|passed|\d+ (problems?|errors?|warnings?))/i;
/** Скільки рядків лишаємо: початок, кінець, важливі з середини; і з якого розміру взагалі скорочуємо. */
const TRIM = { head: 15, tail: 40, important: 60, minLines: 150, minChars: 12000 };

/** Скорочує довгий текст: початок + важливі рядки з середини + кінець, з позначкою, скільки пропущено. */
function trimText(text, logRel, limits = TRIM) {
  const lines = String(text ?? '').split('\n');
  if (lines.length < limits.minLines && String(text ?? '').length < limits.minChars) return text;
  const head = lines.slice(0, limits.head);
  const tail = lines.slice(-limits.tail);
  const middle = lines.slice(limits.head, lines.length - limits.tail);
  /** Важливі рядки з середини (не більше limits.important). */
  const important = middle.filter((l) => IMPORTANT_LINE.test(l)).slice(0, limits.important);
  const skipped = middle.length - important.length;
  return [...head, `… [${skipped} lines omitted by team-kit; full output: ${logRel}] …`, ...important, ...(important.length ? ['…'] : []), ...tail].join('\n');
}

/** Зберігає повний вивід у .pipeline/logs/ і повертає відносний шлях (старші за 3 дні логи прибирає). */
function saveFullLog(root, name, body) {
  const dir = path.join(root, '.pipeline', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  try { for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > 3 * 864e5) fs.rmSync(p, { force: true }); } } catch { /* не критично */ }
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name.replace(/[^\w.-]/g, '_')}.log`);
  fs.writeFileSync(file, body);
  return cleanPath(path.relative(root, file));
}

/** Hook PostToolUse (Bash): довгий вивід тестів/збірок замінюємо скороченим, повний — у файл. */
/** Рядок довший за це (мініфікований код, .map, base64) обрізаємо: агенту він нічого не дає, а токенів коштує тисячі. */
const LONG_LINE = 400;

/** Обрізає задовгі рядки, лишаючи початок і позначку, скільки символів прибрано. */
function clipLongLines(text) {
  return String(text ?? '').split('\n').map((l) => (l.length > LONG_LINE ? `${l.slice(0, LONG_LINE)} … [+${l.length - LONG_LINE} chars cut by team-kit]` : l)).join('\n');
}

/** Hook PostToolUse (Bash): задовгі рядки обрізає завжди, довгий вивід тестів/збірок скорочує до важливого; повний — у файл. */
function cmdBashTrim() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  try {
    const cmd = String(input.tool_input?.command ?? '').trim();
    const res = input.tool_response;
    // вивід рушія (rules, services, current --json…) не чіпаємо ніколи
    if (/pipeline\.mjs/.test(cmd) || !res || typeof res !== 'object' || res.isImage) process.exit(0);
    const root = findRoot(input.cwd || process.cwd());
    if (!root) process.exit(0);
    const ws = readJson(path.join(root, MANIFEST_REL), {});
    if (ws.pipeline?.trimOutput === false) process.exit(0);
    const limits = { ...TRIM, ...(typeof ws.pipeline?.trimOutput === 'object' ? ws.pipeline.trimOutput : {}) };
    const stdout = String(res.stdout ?? ''); const stderr = String(res.stderr ?? '');
    const big = (t) => t.split('\n').length >= limits.minLines || t.length >= limits.minChars;
    /** Шумна команда з великим виводом — скорочуємо до важливого; інакше лише задовгі рядки. */
    const shorten = NOISY_CMD.test(cmd) && (big(stdout) || big(stderr));
    const outA = clipLongLines(stdout); const errA = clipLongLines(stderr);
    if (!shorten && outA === stdout && errA === stderr) process.exit(0);
    const logRel = saveFullLog(root, `${input.agent_type || 'main'}-${cmd.split(/\s+/).slice(0, 3).join('-')}`, `$ ${cmd}\n\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`);
    const fin = (t) => (shorten ? trimText(t, logRel, limits) : `${t}\n[long lines cut by team-kit; full output: ${logRel}]`);
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: { ...res, stdout: outA === stdout && !shorten ? stdout : fin(outA), stderr: errA === stderr && !shorten ? stderr : fin(errA) },
    } }));
  } catch { /* у разі збою Claude отримає вивід без змін */ }
  process.exit(0);
}

/** pl quiet <команда…>: запускає команду, друкує скорочений вивід, повний — у .pipeline/logs/; код виходу той самий (для Gemini/Codex і вручну). */
function cmdQuiet() {
  const argv = process.argv.slice(3).filter((a, i) => !(i === 0 && a === '--'));
  if (!argv.length) die('Usage: quiet <command…>   (runs it, prints only the important part, saves the full log)');
  const root = findRoot(process.cwd()) ?? process.cwd();
  const cmd = argv.join(' ');
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', maxBuffer: 1 << 28 });
  const out = `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`;
  const logRel = saveFullLog(root, `quiet-${argv.slice(0, 3).join('-')}`, `$ ${cmd}\n\n${out}`);
  process.stdout.write(`${trimText(out, logRel)}\n`);
  if (r.error) die(r.error.message);
  process.exit(r.status ?? 1);
}

/** Hook SessionStart: короткий стан поточної задачі в контекст — без зайвих викликів current/resume-info. */
function cmdSessionContext() {
  /** JSON події від Claude Code. */
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  try {
    const root = findRoot(input.cwd || process.cwd());
    if (!root) process.exit(0);
    const tasks = readJson(tasksPath(root), { tasks: [] }).tasks ?? [];
    const open = tasks.filter((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED').sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    /** Рядки контексту: коротко, бо вони йдуть у кожну сесію цього workspace. */
    const lines = [`Team Kit workspace: ${path.basename(root)}. Engine: ${PL} (run \`who\` and \`rules\` as the commands say).`];
    if (!open.length) lines.push('No open pipeline task.');
    for (const t of open.slice(0, 3)) {
      const gates = ['review.json', 'qa.json', 'verify.json'].map((f) => `${f.replace('.json', '')}=${verdictOf(root, t.id, f) ?? '-'}`).join(' ');
      lines.push(`Open task ${t.id}: stage ${t.stage} ${t.status}${t.complexity ? `, complexity ${t.complexity}` : ''}${t.depth ? `, QA depth ${t.depth}` : ''}; services ${(t.services ?? []).join(',') || '-'}; ${gates}${t.note ? `; note: ${t.note}` : ''}. Spec: docs/specs/${t.id}.md`);
    }
    if (open.length > 3) lines.push(`(+${open.length - 3} more open: ${PL} status)`);
    if (input.source === 'compact' && open.length) lines.push('Context was compacted: re-read only .pipeline/<id>/context.md and the spec when you need them, not the whole repo.');
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') } }));
  } catch { /* без контексту — теж нормально */ }
  process.exit(0);
}

// ------------------------------------------------------ install / setup
/** Hooks набору в ~/.claude/settings.json (лише Claude Code): подія, фільтр, підкоманда pipeline.mjs. */
const KIT_HOOKS = [
  { event: 'PreToolUse', matcher: 'Bash', arg: 'guard' },
  { event: 'PreToolUse', arg: 'agent-guard', timeout: 15 },
  { event: 'PostToolUse', matcher: 'Edit|Write|MultiEdit', arg: 'post-edit', timeout: 90 },
  { event: 'PostToolUse', matcher: 'Bash', arg: 'bash-trim', timeout: 30 },
  { event: 'SessionStart', arg: 'session-context', timeout: 15 },
  { event: 'SubagentStop', matcher: '^team-', arg: 'reply-check', timeout: 15 },
  { event: 'SubagentStop', arg: 'usage-hook', async: true, timeout: 30 },
  { event: 'Stop', arg: 'usage-hook', async: true, timeout: 30 },
];
/** Чи цей запис settings.hooks — наш hook з підкомандою arg. */
const isKitHook = (entry, arg) => { const j = JSON.stringify(entry); return j.includes('pipeline.mjs') && j.includes(`\\" ${arg}`); };
function cmdInstallHook({ pos }) {
  const [file, mjs] = pos;
  if (!file || !mjs) die('Usage: install-hook <settings.json> <path/to/pipeline.mjs>');
  const settings = readJson(file, {});
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak.${Date.now()}`);
  settings.hooks ??= {};
  for (const h of KIT_HOOKS) { // старий запис цього hook прибираємо, новий додаємо — повторна установка безпечна
    settings.hooks[h.event] = (settings.hooks[h.event] ?? []).filter((e) => !isKitHook(e, h.arg));
    const cmd = { type: 'command', command: `node "${posix(mjs)}" ${h.arg}`, ...(h.async ? { async: true } : {}), ...(h.timeout ? { timeout: h.timeout } : {}) };
    settings.hooks[h.event].push({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [cmd] });
  }
  settings.permissions ??= {};
  settings.permissions.allow ??= [];
  for (const a of SAFE_ALLOW) if (!settings.permissions.allow.includes(a)) settings.permissions.allow.push(a);
  writeJson(file, settings);
  log(`✔ hooks (${KIT_HOOKS.map((h) => `${h.event}:${h.arg}`).join(', ')}) + safe permissions added to ${file}`);
}
function cmdUninstallHook({ pos }) {
  const file = pos[0] ?? die('Usage: uninstall-hook <settings.json>');
  if (!fs.existsSync(file)) return;
  const settings = readJson(file, {});
  fs.copyFileSync(file, `${file}.bak.${Date.now()}`);
  for (const h of KIT_HOOKS) {
    if (!settings.hooks?.[h.event]) continue;
    settings.hooks[h.event] = settings.hooks[h.event].filter((e) => !isKitHook(e, h.arg));
    if (!settings.hooks[h.event].length) delete settings.hooks[h.event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  if (settings.permissions?.allow) settings.permissions.allow = settings.permissions.allow.filter((a) => !SAFE_ALLOW.includes(a));
  writeJson(file, settings);
  log(`✔ removed team-kit hook and permissions from ${file}`);
}
const MEM_START = '<!-- claude-team-kit:start -->';
const MEM_END = '<!-- claude-team-kit:end -->';
// Adds (or refreshes) the kit's block in the user-level CLAUDE.md without touching the rest of the file.
function cmdInstallMemory({ pos }) {
  const file = pos[0] ?? die('Usage: install-memory <~/.claude/CLAUDE.md>');
  const block = `${MEM_START}\n${fs.readFileSync(path.join(KIT_DIR, 'USER_CLAUDE.md'), 'utf8').trim()}\n${MEM_END}`;
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const re = new RegExp(`${MEM_START}[\\s\\S]*?${MEM_END}`);
  const next = re.test(cur) ? cur.replace(re, block) : `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${cur ? '\n' : ''}${block}\n`;
  if (next !== cur) { if (cur) fs.copyFileSync(file, `${file}.bak.${Date.now()}`); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, next); }
  log(`✔ language rules in ${file}`);
}
function cmdUninstallMemory({ pos }) {
  const file = pos[0] ?? die('Usage: uninstall-memory <~/.claude/CLAUDE.md>');
  if (!fs.existsSync(file)) return;
  const cur = fs.readFileSync(file, 'utf8');
  const next = cur.replace(new RegExp(`\\n*${MEM_START}[\\s\\S]*?${MEM_END}\\n?`), '\n').replace(/^\n+/, '');
  if (next !== cur) { fs.copyFileSync(file, `${file}.bak.${Date.now()}`); fs.writeFileSync(file, next); log(`✔ removed team-kit block from ${file}`); }
}
function copyIfMissing(root, tpl, rel) {
  const dst = path.join(root, rel);
  if (fs.existsSync(dst)) return log(`  = ${rel} (exists)`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(KIT_DIR, 'templates', tpl), dst);
  log(`  + ${rel}`);
}
function cmdScaffold() {
  const { root, ws } = loadWorkspace();
  log(`Scaffolding ${posix(root)}`);
  copyIfMissing(root, 'spec.md', 'docs/specs/_TEMPLATE.md');
  if (ws.services.some((s) => ['frontend', 'mobile'].includes(s.type))) copyIfMissing(root, 'testing-guide.md', 'docs/testing/_TEMPLATE.md');
  if (ws.contracts?.path) { fs.mkdirSync(path.join(root, ws.contracts.path, 'events'), { recursive: true }); log(`  + ${cleanPath(ws.contracts.path)}/ (and events/)`); }
  if (ws.e2e?.path) copyIfMissing(root, 'playwright.config.ts', path.join(cleanPath(ws.e2e.path), 'playwright.config.ts'));
  if (ws.e2e?.path) copyIfMissing(root, 'layout-checks.ts', path.join(cleanPath(ws.e2e.path), '_helpers', 'layout-checks.ts'));
  if (ws.e2eMobile?.path) copyIfMissing(root, 'maestro-flow.example.yaml', path.join(cleanPath(ws.e2eMobile.path), '_examples', 'AC-1.example.yaml'));
  if (!fs.existsSync(tasksPath(root))) { writeJson(tasksPath(root), { tasks: [] }); log('  + .pipeline/tasks.json'); }
  const gi = path.join(root, '.gitignore');
  const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!cur.includes('.pipeline/*')) {
    fs.appendFileSync(gi, `${cur && !cur.endsWith('\n') ? '\n' : ''}\n# claude team kit (only the manifest is versioned)\n.pipeline/*\n!.pipeline/workspace.json\n`);
    log('  + .gitignore entries for .pipeline/');
  }
  const w = repoInfo(root, root);
  if (w) {
    const subs = submodulePaths(w.root);
    const nested = allRepoRoots(root, ws).filter((o) => o !== w.root && o.startsWith(w.root + path.sep))
      .map((o) => posix(path.relative(w.root, o)))
      .filter((rel) => !subs.includes(rel)) // submodules are tracked by the parent repo — never ignore them
      .map((rel) => rel + '/');
    const text = fs.readFileSync(gi, 'utf8');
    const missing = nested.filter((n) => !text.split('\n').some((l) => l.trim() === n || l.trim() === '/' + n));
    if (missing.length) {
      fs.appendFileSync(gi, `${text.endsWith('\n') ? '' : '\n'}# separate service repos (managed in their own git)\n${missing.map((n) => '/' + n).join('\n')}\n`);
      log(`  + .gitignore: ${missing.join(', ')} (separate repos)`);
    }
  }
  if (ws.e2eMobile?.path && !which('maestro')) log('\nNext for mobile e2e: install Maestro → curl -Ls "https://get.maestro.mobile.dev" | bash  (needs Java 17+)');
  if (ws.e2e?.path && !fs.existsSync(path.join(root, ws.e2e.path, 'package.json'))) {
    log(`\nNext for e2e: cd ${cleanPath(ws.e2e.path)} && npm init -y && npm i -D @playwright/test && npx playwright install chromium`);
  }
}
function cmdDoctor() {
  const ok = (m) => log(`✔ ${m}`); const warn = (m) => log(`⚠ ${m}`);
  const major = Number(process.versions.node.split('.')[0]);
  major >= 18 ? ok(`node ${process.versions.node}`) : warn(`node ${process.versions.node} — need >= 18`);
  ok(gitOut(process.cwd(), ['--version']));
  const home = path.join(os.homedir(), '.claude');
  const settings = readJson(path.join(home, 'settings.json'), {});
  for (const h of KIT_HOOKS) (settings.hooks?.[h.event] ?? []).some((e) => isKitHook(e, h.arg)) ? ok(`hook ${h.event}: ${h.arg}`) : warn(`hook ${h.event}: ${h.arg} not found in ~/.claude/settings.json — re-run install.sh`);
  const here = detectHost();
  ok(`host: ${here.host ?? 'unknown (поза CLI це нормально)'}`);
  // залишки DeepSeek/Kimi (раніше `pl provider`): ANTHROPIC_BASE_URL у налаштуваннях тихо перенаправляє запити не в Anthropic
  const proj = findRoot(process.cwd());
  for (const f of [path.join(home, 'settings.json'), ...(proj ? [path.join(proj, '.claude', 'settings.local.json'), path.join(proj, '.claude', 'settings.json')] : [])]) {
    const base = readJson(f, {})?.env?.ANTHROPIC_BASE_URL;
    if (base && !/anthropic\.com/.test(base)) warn(`${f}: ANTHROPIC_BASE_URL=${base}: запити йдуть не в Anthropic (залишок DeepSeek?). Прибери з блока env ключі ANTHROPIC_* і TEAM_KIT_* та перезавантаж вікно`);
  }
  for (const h of ['gemini', 'codex']) {
    if (!hostBin(h)) continue;
    const n = fs.existsSync(SKILL_DIRS[h]) ? fs.readdirSync(SKILL_DIRS[h]).filter((d) => fs.existsSync(path.join(SKILL_DIRS[h], d, '.team-kit'))).length : 0;
    n ? ok(`${HOSTS[h].label}: ${HOSTS[h].bin} знайдено, команд/скілів набору: ${n}`) : warn(`${HOSTS[h].label}: ${HOSTS[h].bin} знайдено, але команд набору нема: ${PL} adapt`);
  }
  for (const a of Object.keys(MODEL_MATRIX)) {
    fs.existsSync(path.join(home, 'agents', `${a}.md`)) ? null : warn(`agent ${a} not installed in ~/.claude/agents`);
  }
  const root = findRoot(process.cwd());
  if (!root) return warn('no .pipeline/workspace.json here — run /pipeline-init-web or /pipeline-init-mobile');
  const { ws } = loadWorkspace();
  if (duoOn(ws)) ok(`iPhone Duo: on (skill ${fs.existsSync(DUO_SKILL) ? 'installed' : 'MISSING: run install.sh'}; details: ${PL} duo)`);
  ok(`workspace ${ws.name ?? path.basename(root)}: ${ws.services.length} service(s)`);
  for (const s of ws.services) {
    const info = repoInfo(root, path.resolve(root, s.path));
    const missing = (s.type === 'mobile' ? ['lint', 'typecheck', 'test'] : ['lint', 'typecheck', 'test', 'build']).filter((k) => !s.commands?.[k]);
    const msg = `${s.name} [${s.type}] ${s.path} — repo: ${info ? label(info) : 'NOT A GIT REPO'}${missing.length ? `, no ${missing.join('/')}` : ''}`;
    info && !missing.length ? ok(msg) : warn(msg);
    const local = path.join(root, s.path, 'CLAUDE.md');
    if (!fs.existsSync(local)) log(`   tip: add ${cleanPath(s.path)}/CLAUDE.md with this service's own conventions`);
  }
  if (ws.e2e?.path) playwrightFound(root, ws) ? ok('Playwright знайдено (браузер тестувальника)') : warn(`Playwright не знайдено: cd ${ws.e2e.path} && npm i -D @playwright/test && npx playwright install chromium`);
  ws.mail?.url ? ok(`перехоплювач листів: ${ws.mail.kind ?? 'mailpit'} ${ws.mail.url} (перевір, що запущений)`) : log('   tip: додай "mail": { "kind": "mailpit", "url": "http://localhost:8025" } у workspace.json, якщо застосунок шле листи — тестувальник звіряє їх із додатком');
  if (ws.e2e?.path) fs.existsSync(path.join(root, ws.e2e.path, 'playwright.config.ts')) ? ok(`e2e config in ${ws.e2e.path}`) : warn(`no playwright.config.ts in ${ws.e2e.path} — run scaffold`);
  for (const [env, c] of Object.entries(ws.deploy?.environments ?? {})) ok(`deploy ${env}: ${c.steps.length} step(s), ${(c.healthchecks ?? []).length} healthcheck(s)${c.requireApproval ? ', approval required' : ''}${c.rollback?.length ? ', rollback defined' : ''}`);
  fs.existsSync(path.join(root, 'docs/specs/_TEMPLATE.md')) ? ok('spec template present') : warn('no docs/specs/_TEMPLATE.md — run scaffold');
  commentsEnforced(ws) ? ok(`comments enforced: ${commentLanguage(ws).name}, level ${ws.conventions.comments.level ?? 'all'}`) : warn('conventions.comments not set — comment language is not enforced');
  for (const s of ws.services.filter((x) => x.type === 'mobile')) {
    const pf = s.mobile?.platforms ?? [];
    which('maestro') ? ok('maestro installed') : warn('maestro not installed: curl -Ls "https://get.maestro.mobile.dev" | bash (needs Java 17+)');
    which('java') ? ok('java found') : warn('java not found — Maestro needs Java 17+');
    if (pf.includes('ios')) {
      if (process.platform !== 'darwin') warn(`${s.name}: iOS simulator testing needs macOS — ios flows will be skipped here`);
      else if (!which('xcrun')) warn('xcrun not found — install Xcode + command line tools');
      else { try { iosDevice(s.mobile.device.ios); ok(`${s.name}: iOS simulator "${s.mobile.device.ios}" available`); } catch (e) { warn(`${s.name}: ${e.message}`); } }
    }
    if (pf.includes('android')) {
      which('adb') ? ok('adb found') : warn('adb not found — install Android SDK platform-tools and add to PATH');
      if (which('emulator')) {
        const avds = spawnSync('emulator', ['-list-avds'], { encoding: 'utf8' }).stdout?.split('\n').map((x) => x.trim()).filter(Boolean) ?? [];
        avds.includes(s.mobile.device.android) ? ok(`${s.name}: AVD "${s.mobile.device.android}" available`) : warn(`${s.name}: AVD "${s.mobile.device.android}" not found. Available: ${avds.join(', ') || 'none'}`);
      } else warn('emulator not found — add $ANDROID_HOME/emulator to PATH');
    }
  }
}
// ------------------------------------------------------ запуск ролей у Gemini / Codex (там, де немає сабагентів Claude)
/** Глобальні налаштування Antigravity CLI: тут лежать дозволи для безголового режиму. */
const AGY_SETTINGS = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
/** Дозволи, потрібні тестувальнику (без коментарів у кінці рядка: agy тоді ігнорує правило мовчки). */
const AGY_ALLOW_BASE = ['command(ls)', 'command(cat)', 'command(grep)', 'command(head)', 'command(tail)', 'command(mkdir)', 'command(pwd)', 'command(echo)', 'command(node)', 'command(npm)', 'command(npx)'];
const AGY_ALLOW_MOBILE = ['command(maestro)', 'command(xcrun)', 'command(adb)'];
const AGY_DENY = ['command(rm -rf)', 'command(git push)'];
/** Безпечно додає правила в settings.json agy: нічого не стирає, робить копію, не чіпає зіпсований JSON. */
function mergeAgySettings(allow, deny, { dry = false } = {}) {
  let cfg = {};
  if (fs.existsSync(AGY_SETTINGS)) {
    try { cfg = JSON.parse(fs.readFileSync(AGY_SETTINGS, 'utf8') || '{}'); } catch (e) { die(`${AGY_SETTINGS} — некоректний JSON (${e.message}); виправ вручну, я його не чіпаю`); }
  }
  cfg.permissions = cfg.permissions ?? {};
  const addTo = (key, rules) => {
    const cur = Array.isArray(cfg.permissions[key]) ? cfg.permissions[key] : [];
    const added = rules.filter((r) => !cur.includes(r));
    cfg.permissions[key] = [...cur, ...added];
    return added;
  };
  const added = [...addTo('allow', allow), ...addTo('deny', deny)];
  if (added.length && !dry) {
    fs.mkdirSync(path.dirname(AGY_SETTINGS), { recursive: true });
    if (fs.existsSync(AGY_SETTINGS)) fs.copyFileSync(AGY_SETTINGS, `${AGY_SETTINGS}.bak.${Date.now()}`);
    fs.writeFileSync(AGY_SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
  }
  return added;
}

/** Запускає CLI ШІ без інтерфейсу і повертає { ok, text, raw, status }. TEAM_KIT_HOST передається в оточення, щоб `pl who` усередині знав, де він. */
function runCli(host, prompt, { cwd, timeoutSec = 180, model, mode } = {}) {
  let cmd; let args;
  if (host === 'gemini') {
    cmd = 'agy'; args = ['-p', prompt, '--output-format', 'json', '--mode', mode ?? 'accept-edits', ...(model ? ['--model', model] : [])];
  } else if (host === 'codex') {
    cmd = hostBin('codex') ?? 'codex'; args = ['exec', '--skip-git-repo-check', '-s', mode ?? 'workspace-write', ...(model ? ['-m', model] : []), prompt];
  } else { // claude -p: запасний шлях (у самому Claude Code ролі йдуть сабагентами); не перевірено
    cmd = 'claude'; args = ['-p', prompt, '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', ...(model ? ['--model', model] : [])];
  }
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 1 << 28, env: { ...process.env, TEAM_KIT_HOST: host } });
  const raw = `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`;
  if (r.error) return { ok: false, text: '', raw: r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutSec}s` : r.error.message, status: null };
  if (host === 'gemini') {
    try {
      const j = JSON.parse(r.stdout);
      return { ok: j.status === 'SUCCESS' && Boolean(j.response), text: j.response ?? '', raw, status: j.status };
    } catch { return { ok: false, text: '', raw, status: r.status }; }
  }
  return { ok: r.status === 0 && Boolean((r.stdout ?? '').trim()), text: (r.stdout ?? '').trim(), raw, status: r.status };
}

/** Чому зовнішній запуск не вдався — одним словом, щоб PM знав, що казати користувачу. */
function failReason(raw) {
  if (/permission|auto-denied|not allowed/i.test(raw)) return 'PERMISSIONS';
  if (/quota|rate.?limit|exhausted|resource.?exhausted|\b429\b/i.test(raw)) return 'QUOTA';
  if (/sign.?in|log.?in|unauthori[sz]ed|credential|not authenticated|\b401\b/i.test(raw)) return 'AUTH';
  if (/timeout/i.test(raw)) return 'TIMEOUT';
  return 'UNKNOWN';
}


/** Усі ролі й команди однакові в усіх ШІ; тут лише запуск ролей там, де немає сабагентів (Gemini, Codex). */
const SHELL_RULES = 'SHELL RULES (your command monitor auto-rejects anything else): run ONE simple command per call. Never use `|`, `&&`, `||`, `;`, `>`, `>>`, `<`, `$(...)`, backticks or `&`; no `cd x && ...` (you already are in the workspace root), no shell variables. To save output use the command\'s own flag (`eyes text --out name`), to write a file use your file tool, to read a file use `cat <file>` alone. JavaScript for `eyes eval` and Maestro YAML for `eyes flow` go into a file under .pipeline/<id>/eyes/ and run as `eyes eval --file <path>` / `eyes flow --file <path>`. If a command was rejected, do not retry it in another disguise: split it into simple ones.';
/** Ролі, які не мають змінювати код застосунку: після запуску перевіряємо відбиток змін. */
const READ_ONLY_ROLES = new Set(['team-scout', 'team-reviewer', 'team-qa', 'team-qa-mobile']);

/** Текст інструкцій ролі (agents/<роль>.md без службового заголовка). */
function agentBody(agent) {
  const kit = path.dirname(KIT_DIR);
  const file = [path.join(os.homedir(), '.claude', 'agents', `${agent}.md`), path.join(kit, 'agents', `${agent}.md`)].find((f) => fs.existsSync(f)) ?? die(`Не знайшов інструкції ролі ${agent}`);
  return fs.readFileSync(file, 'utf8').replace(/^---[\s\S]*?\n---\n/, '');
}
/** Скільки секунд ролі дозволено працювати: QA — за глибиною тестування (як і ліміт самого тестувальника), решта за типом ролі. */
function roleTimeout(ws, root, id, agent) {
  if (agent === 'team-qa' || agent === 'team-qa-mobile') {
    const depth = id && id !== 'adhoc' ? taskDepth(root, ws, id) : null;
    const base = ws.qa?.budgetMin?.[depth] ?? BUDGET_MIN[depth] ?? BUDGET_MIN.deep;
    return Number(ws.qa?.timeoutSec ?? Math.round((base * 1.6 + 5 + (agent === 'team-qa-mobile' ? 40 : 0)) * 60));
  }
  return { 'team-scout': 600, 'team-reviewer': 1200, 'team-designer': 1800 }[agent] ?? 3600;
}
/** Виконує роль у вказаному ШІ без інтерфейсу. Повертає { ok, text, reason, detail, logFile }. */
function runRole({ root, ws, id, agent, host, prompt, model, timeoutSec, inline = false }) {
  const dir = path.join(taskDir(root, id), 'run');
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, `${agent}.prompt.md`);
  const logFile = path.join(dir, `${agent}.log`);
  const isQa = agent === 'team-qa' || agent === 'team-qa-mobile';
  fs.writeFileSync(promptFile, [
    `# Role run: ${agent}, task ${id}`,
    '',
    `You are the "${agent}" role of a multi-agent team, started headless by a command line helper inside ${HOSTS[host].label}. Everything below is your complete job description.`,
    '- Where it says Read/Write/Edit/Bash, use your own file and terminal tools. Ignore any "tools:" or "model:" lines.',
    `- Run commands from the workspace root (your current directory). \`${PL}\` is available.`,
    `- ${SHELL_RULES}`,
    ...(isQa ? [`- You have no browser tools of your own: use ONLY \`${PL} eyes …\`, \`mail …\` and \`compare …\` to see and use the app. Evidence must be files made by these commands. The time limit is enforced by them.`] : []),
    ...(READ_ONLY_ROLES.has(agent) ? ['- NEVER change application code: follow the WRITE limits in your instructions.'] : []),
    '- Do NOT run the `stamp` command and do not commit: the orchestrator does both after you finish.',
    `- Long noisy commands (tests, builds, installs): run them as \`${PL} quiet <command>\` — it prints only the important part and saves the full log under .pipeline/logs/.`,
    '- Your final message must be the short reply described at the end of the instructions.',
    '',
    '---',
    agentBody(agent),
    '---',
    '# Call',
    prompt,
    '',
  ].join('\n'));
  if (inline) return { ok: true, inline: true, promptFile }; // без вкладеного запуску: роль виконає сам оркестратор у цьому ж вікні
  const st = READ_ONLY_ROLES.has(agent) && fs.existsSync(statePath(root, id)) ? loadState(root, id) : null;
  const before = st ? fingerprint(st, auditSpecs(ws)) : null;
  const r = runCli(host, `Read the file ${path.relative(root, promptFile)} and do everything it says. It is your complete job description.`,
    { cwd: root, timeoutSec, model, mode: host === 'codex' ? (ws.pipeline?.codexSandbox ?? 'workspace-write') : 'accept-edits' });
  fs.writeFileSync(logFile, r.raw);
  if (!r.ok) return { ok: false, reason: failReason(r.raw), detail: r.raw.trim().split('\n').slice(-3).join(' | ').slice(0, 300), logFile };
  if (st && fingerprint(st, auditSpecs(ws)) !== before) return { ok: false, reason: 'CODE_MODIFIED', detail: 'роль змінила код застосунку, а не лише файли в .pipeline: перевір git diff і відкоти зайве', logFile };
  return { ok: true, text: r.text, logFile };
}
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** pl run <agent> [<task-id>] --prompt "<текст>" | --prompt-file <файл> [--bg] [--model m] [--host h] [--timeout сек] [--core] */
async function cmdRun({ pos, flags }) {
  const agent = pos[0] ?? die('Usage: run <agent> [<task-id>] --prompt "<text>" | --prompt-file <file> [--bg|--inline] [--model m] [--host h] [--timeout sec] [--core]');
  if (!MODEL_MATRIX[agent]) die(`Unknown agent "${agent}". Known: ${Object.keys(MODEL_MATRIX).join(', ')}`);
  const { root, ws } = loadWorkspace();
  const id = pos[1] ?? currentTaskId(root) ?? 'adhoc';
  const host = detectHost(flags.host).host ?? die('Не визначено ШІ: додай --host claude|gemini|codex (або перевір: pl who)');
  const prompt = flags['prompt-file'] ? fs.readFileSync(path.resolve(flags['prompt-file']), 'utf8') : (typeof flags.prompt === 'string' && flags.prompt.trim() ? flags.prompt : die('Потрібен --prompt "<текст виклику>" або --prompt-file <файл>'));
  const cx = (fs.existsSync(statePath(root, id)) ? readJson(statePath(root, id)) : null)?.complexity ?? 'M';
  const model = flags.model ?? tierModel(host, tierOf(agent, cx, Boolean(flags.core)), ws) ?? null;
  const timeoutSec = Number(flags.timeout ?? roleTimeout(ws, root, id, agent));
  const dir = path.join(taskDir(root, id), 'run');
  fs.mkdirSync(dir, { recursive: true });
  const statusFile = path.join(dir, `${agent}.status.json`);
  const outFile = path.join(dir, `${agent}.out`);
  const startedAt = now();
  const write = (o) => fs.writeFileSync(statusFile, JSON.stringify({ agent, host, model, startedAt, ...o }, null, 2) + '\n');

  if (flags.inline) { // запасний шлях: вкладений запуск неможливий (пісочниця/мережа) — оркестратор сам виконує роль за файлом
    const r = runRole({ root, ws, id, agent, host, prompt, model, timeoutSec, inline: true });
    log(`RUN_INLINE ${agent}: виконай цю роль САМ, у цьому ж вікні, суворо за файлом ${path.relative(root, r.promptFile)} (прочитай його повністю).`
      + `\nПісля завершення відповідай у тому ж короткому форматі, що й роль. Контекст не ізольований: ${READ_ONLY_ROLES.has(agent) ? 'для цієї ролі НЕ спирайся на spec/звіти розробників, лише на те, що дозволяє її файл.' : 'тримайся лише меж ролі.'}`);
    return;
  }
  if (flags.bg) { // довга роль: запускаємо окремим процесом і одразу повертаємось; результат забирає run-wait
    const cur = readJson(statusFile, null);
    if (cur?.state === 'running' && cur.pid && isAlive(cur.pid)) die(`${agent} уже працює (pid ${cur.pid}). Дочекайся: ${PL} run-wait ${agent} ${id}`);
    const args = [process.argv[1], 'run', agent, id, '--host', host, '--timeout', String(timeoutSec), ...(model ? ['--model', model] : []), ...(flags.core ? ['--core'] : []),
      ...(flags['prompt-file'] ? ['--prompt-file', path.resolve(flags['prompt-file'])] : ['--prompt', prompt])];
    write({ state: 'running', pid: null });
    const out = fs.openSync(outFile, 'w');
    const child = spawn(process.execPath, args, { cwd: process.cwd(), detached: true, stdio: ['ignore', out, out], env: process.env });
    child.unref();
    log(`RUN_STARTED ${agent} (хост ${host}, модель ${model ?? 'за замовчуванням CLI'}, ліміт ${Math.round(timeoutSec / 60)} хв). Дочекайся: ${PL} run-wait ${agent} ${id}`);
    return;
  }
  write({ state: 'running', pid: process.pid });
  const t0 = Date.now();
  /** Файли, змінені ще до запуску розробника: їх не зараховуємо йому як вихід за межі. */
  const changedBefore = DEV_ROLES.has(agent) ? changedFilesAll(root, ws) : null;
  const r = runRole({ root, ws, id, agent, host, prompt, model, timeoutSec });
  // журнал витрат (як hooks у Claude): час, успіх, токени Codex, якщо CLI їх надрукував
  try {
    const raw = r.logFile && fs.existsSync(r.logFile) ? fs.readFileSync(r.logFile, 'utf8') : '';
    appendUsageEvent(root, id, { agent, host, model, ms: Date.now() - t0, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }), ...(host === 'codex' && codexTokens(raw) ? { totalTokens: codexTokens(raw) } : {}) });
  } catch { /* журнал не критичний */ }
  if (!r.ok) {
    write({ state: 'failed', exit: 6, reason: r.reason, finishedAt: now() });
    console.log(`RUN_FAILED: ${r.reason}${r.detail ? ` — ${r.detail}` : ''}\nLog: ${path.relative(root, r.logFile)}`);
    process.exit(6);
  }
  write({ state: 'done', exit: 0, finishedAt: now() });
  log(`RUN_DONE ${agent} (хост ${host}, модель ${model ?? 'за замовчуванням CLI'})\n${r.text.split('\n').slice(0, 40).join('\n')}`);
  // аналог hook post-edit для Gemini/Codex: перевіряємо змінені файли сервісу розробника одразу після його запуску
  const svcName = DEV_ROLES.has(agent) ? /Service:\s*([\w.-]+)/.exec(prompt)?.[1] : null;
  if (svcName && ws.services.some((s) => s.name === svcName)) {
    const problems = changedFilesIn(root, getService(ws, svcName).path).flatMap((rel) => { try { return postEditChecks(root, ws, rel).problems; } catch { return []; } });
    if (problems.length) log(`POST_CHECKS_FAILED (${svcName}): call ${agent} again with these lines before the review:\n${problemsText(problems)}`);
  }
  // аналог hooks agent-guard і reply-check: межі запису розробника та формат відповіді ролі
  if (changedBefore) {
    const outside = [...changedFilesAll(root, ws)].filter((f) => !changedBefore.has(f)).map((f) => writeScopeProblem(root, ws, agent, f)).filter(Boolean);
    if (outside.length) log(`SCOPE_VIOLATION: ${agent} changed files outside its scope — show the user git diff and ask what to keep:\n${outside.slice(0, POST_EDIT_MAX_LINES).join('\n')}`);
  }
  const badReply = replyProblems(agent, r.text);
  if (badReply.length) log(`REPLY_FORMAT: ${badReply.join('; ')} — read the role's report under .pipeline/${id}/ instead of guessing`);
}

/** pl run-wait <agent> [<task-id>] [--max сек]: чекає завершення фонової ролі. Код виходу: 0 готово, 6 збій, 10 ще працює (виклич ще раз). */
async function cmdRunWait({ pos, flags }) {
  const agent = pos[0] ?? die('Usage: run-wait <agent> [<task-id>] [--max sec]');
  const { root } = loadWorkspace();
  const id = pos[1] ?? currentTaskId(root) ?? 'adhoc';
  const dir = path.join(taskDir(root, id), 'run');
  const statusFile = path.join(dir, `${agent}.status.json`);
  const outFile = path.join(dir, `${agent}.out`);
  const max = Number(flags.max ?? 120);
  const t0 = Date.now();
  for (;;) {
    const s = readJson(statusFile, null) ?? die(`Немає запуску ${agent} для ${id}: спершу ${PL} run ${agent} ${id} --prompt "…" --bg`);
    if (s.state === 'running' && s.pid && !isAlive(s.pid)) { // процес зник без підсумку (збій, перезавантаження)
      fs.writeFileSync(statusFile, JSON.stringify({ ...s, state: 'failed', exit: 6, reason: 'LOST', finishedAt: now() }, null, 2) + '\n');
      log(`RUN_FAILED: LOST — процес ролі ${agent} зник без результату. Запусти ще раз.`);
      process.exit(6);
    }
    if (s.state !== 'running') { // завершено: показуємо те, що роль надрукувала, і віддаємо її код виходу
      log((fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '').trim());
      process.exit(s.exit ?? (s.state === 'done' ? 0 : 6));
    }
    if (Date.now() - t0 >= max * 1000) {
      log(`RUN_RUNNING ${agent}: працює ${Math.round((Date.now() - Date.parse(s.startedAt)) / 60000)} хв. Виклич run-wait ще раз.`);
      process.exit(10);
    }
    await sleep(Math.min(2000, Math.max(200, max * 1000 - (Date.now() - t0))));
  }
}

/** pl pretest [<task-id>|adhoc] [--run] [--round n] [--host h]: готує diff і дає точний «сліпий» запит претестеру; з --run виконує ревʼю у поточному ШІ та друкує вердикт. */
async function cmdPretest({ pos, flags }) {
  const { root } = loadWorkspace();
  const id = pos[0] ?? currentTaskId(root) ?? 'adhoc';
  cmdDiff({ pos: [id] });
  const dir = taskDir(root, id);
  const t = readJson(tasksPath(root), { tasks: [] }).tasks.find((x) => x.id === id);
  const round = flags.round ? Number(flags.round) : (t?.loops?.review ?? 0) + 1;
  const prev = round > 1 && fs.existsSync(path.join(dir, 'review.prev.json'));
  const prompt = `Review task ${id}. Round: ${round}. Diff: .pipeline/${id}/diff.patch. Changed files: .pipeline/${id}/changed_files.txt.${prev ? ` Previous review: .pipeline/${id}/review.prev.json.` : ''} Write report to .pipeline/${id}/review.json.`;
  if (!flags.run) { log(`\nPRETEST_PROMPT (віддай ролі team-reviewer дослівно, нічого не додавай):\n${prompt}`); return; }
  await cmdRun({ pos: ['team-reviewer', id], flags: { ...flags, prompt } });
  cmdReview({ pos: [id] });
}

/** Скіли для не-Claude ШІ: ті самі команди (commands/*.md) і скіли (skills/*), що в Claude, у форматі SKILL.md. */
const SKILL_DIRS = { gemini: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills'), codex: path.join(os.homedir(), '.agents', 'skills') };
const HOST_HOME = { gemini: path.join(os.homedir(), '.gemini'), codex: path.join(os.homedir(), '.codex') };
/** Перетворює команду Claude (frontmatter + $ARGUMENTS) на SKILL.md для іншого ШІ. */
function commandToSkill(name, text, host) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const fm = m ? m[1] : ''; const body = m ? m[2] : text;
  const desc = (/^description:\s*(.+)$/m.exec(fm)?.[1] ?? name).trim().replaceAll('"', "'");
  const hint = /^argument-hint:\s*(.+)$/m.exec(fm)?.[1]?.trim();
  const head = `Host: ${host}. First run \`${PL} who --host ${host}\` and follow the "Host" part of the rules it points to (roles through \`${PL} run\`, questions to me as plain text with numbered options). Add \`--host ${host}\` to every \`who\`, \`model\` and \`run\` command. My arguments for this command are the text I typed after the command name${hint ? ` (format: ${hint})` : ''}.\n\n`;
  return `---\nname: ${name}\ndescription: "${desc}"\n---\n<!-- Claude Team Kit: generated from commands/${name}.md by "pl adapt". Do not edit: run install.sh again. -->\n${head}${body.replaceAll('$ARGUMENTS', 'my arguments (see above)').replaceAll(`${PL} who`, `${PL} who --host ${host}`)}`;
}
/** pl adapt [--host gemini,codex|auto] [--dry] [--remove]: ставить/оновлює/прибирає команди й скіли набору для Gemini (agy) і Codex. */
function cmdAdapt({ flags }) {
  const kit = path.dirname(KIT_DIR);
  const hosts = flags.host && flags.host !== 'auto' ? String(flags.host).split(',').filter((h) => h !== 'claude') : Object.keys(SKILL_DIRS).filter((h) => hostBin(h) || fs.existsSync(HOST_HOME[h]));
  if (!hosts.length) return log('Gemini (agy) і Codex не знайдено: нічого адаптувати (Claude Code працює напряму). Пізніше: pl adapt --host gemini,codex');
  const cmdDir = path.join(kit, 'commands'); const skDir = path.join(kit, 'skills');
  const cmds = fs.existsSync(cmdDir) ? fs.readdirSync(cmdDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)) : [];
  const skills = fs.existsSync(skDir) ? fs.readdirSync(skDir).filter((f) => fs.statSync(path.join(skDir, f)).isDirectory()) : [];
  for (const h of hosts) {
    const dest = SKILL_DIRS[h] ?? die(`Невідомий хост "${h}": gemini | codex`);
    const mine = (d) => fs.existsSync(path.join(dest, d, '.team-kit'));
    const current = new Set(flags.remove ? [] : [...cmds, ...skills]);
    let wrote = 0; let skipped = 0; let removed = 0;
    if (fs.existsSync(dest)) for (const d of fs.readdirSync(dest)) if (mine(d) && !current.has(d)) { if (!flags.dry) fs.rmSync(path.join(dest, d), { recursive: true, force: true }); removed++; }
    if (!flags.remove) {
      const put = (name, write) => {
        const target = path.join(dest, name);
        if (fs.existsSync(target) && !mine(name)) { log(`  ⚠ ${h}: «${name}» уже є і не від набору: не чіпаю`); skipped++; return; }
        if (!flags.dry) { fs.rmSync(target, { recursive: true, force: true }); fs.mkdirSync(target, { recursive: true }); write(target); fs.writeFileSync(path.join(target, '.team-kit'), 'claude-team-kit\n'); }
        wrote++;
      };
      for (const c of cmds) put(c, (t) => fs.writeFileSync(path.join(t, 'SKILL.md'), commandToSkill(c, fs.readFileSync(path.join(cmdDir, `${c}.md`), 'utf8'), h)));
      for (const s of skills) put(s, (t) => fs.cpSync(path.join(skDir, s), t, { recursive: true, filter: (src) => !src.endsWith('.team-kit') }));
    }
    log(`${flags.remove ? '✔ прибрано' : '✔'} ${h}: ${flags.remove ? `${removed} шт.` : `${wrote} команд/скілів у ${dest}${skipped ? `, пропущено ${skipped}` : ''}${removed ? `, прибрано застарілих ${removed}` : ''}`}${flags.dry ? ' (dry-run)' : ''}`);
    if (!flags.remove && h === 'codex' && fs.existsSync(HOST_HOME.codex) && !flags.dry) cmdInstallMemory({ pos: [path.join(HOST_HOME.codex, 'AGENTS.md')] });
  }
  if (!flags.remove) log(`Виклик: у Gemini (agy) — /feature …; у Codex — $feature … (або /skills). Перевірка середовища: ${PL} setup`);
}

/** pl setup [gemini|codex] [--yes] [--mobile] [--probe]: готує headless-запуск ролей у Gemini/Codex: CLI, дозволи, моделі. Нічого не встановлює сам. */
function cmdSetup({ pos, flags }) {
  const root = findRoot(process.cwd());
  const ws = root ? readJson(path.join(root, MANIFEST_REL), {}) : {};
  const hosts = pos[0] ? [pos[0]] : ['gemini', 'codex'];
  const ok = (m) => log(`  ✔ ${m}`); const warn = (m) => log(`  ⚠ ${m}`);
  log(`Зараз: ${detectHost().host ?? 'ШІ не визначено (це нормально поза CLI)'}`);
  for (const h of hosts) {
    if (!HOSTS[h]) die(`Невідомий ШІ "${h}": gemini | codex`);
    log(`\n▶ ${HOSTS[h].label}`);
    if (!hostBin(h)) { warn(`${HOSTS[h].bin} не знайдено в PATH. ${h === 'gemini' ? 'Встановлення: curl -fsSL https://antigravity.google/cli/install.sh | bash, потім agy auth login' : 'Встановлення за документацією Codex (developers.openai.com/codex), потім codex login'}`); continue; }
    ok(`${HOSTS[h].bin} знайдено`);
    if (h === 'gemini') {
      const mobile = flags.mobile || (ws.services ?? []).some((s) => s.type === 'mobile');
      const allow = [...AGY_ALLOW_BASE, ...(mobile ? AGY_ALLOW_MOBILE : [])];
      const missing = mergeAgySettings(allow, AGY_DENY, { dry: true });
      if (!missing.length) ok('дозволи для headless-режиму є');
      else if (flags.yes) { mergeAgySettings(allow, AGY_DENY); ok(`дозволи додано в ${AGY_SETTINGS} (копія файла збережена): ${missing.join(', ')}`); }
      else warn(`не вистачає дозволів: ${missing.join(', ')}. Додати: ${PL} setup gemini --yes`);
      const list = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
      if (list.status === 0 && list.stdout.trim()) {
        ok('доступні моделі (agy models):'); log(list.stdout.trim().split('\n').slice(0, 15).map((l) => `      ${l}`).join('\n'));
        for (const tier of ['fast', 'std', 'deep']) { const m = tierModel('gemini', tier, ws); if (m && !list.stdout.includes(m)) warn(`модель "${m}" (рівень ${tier}) не знайдена в списку: задай свою в ${path.join(os.homedir(), '.claude', 'team-kit-models.json')} → {"gemini": {"${tier}": "<назва>"}}`); }
      } else warn('agy models не відповів (вхід не виконано?): agy auth login');
    } else {
      ok('дозволи задає прапорець sandbox (workspace-write); змінити: workspace.json → pipeline.codexSandbox');
      warn(`назви моделей Codex не задані (береться модель за замовчуванням). Щоб розрізняти рівні: ${path.join(os.homedir(), '.claude', 'team-kit-models.json')} → {"codex": {"fast": "<назва>", "std": "<назва>", "deep": "<назва>"}}`);
    }
    if (flags.probe) {
      const hello = runCli(h, 'Reply with one word: ok', { cwd: os.tmpdir(), timeoutSec: 120 });
      hello.ok ? ok('headless-запуск відповідає') : warn(`headless-запуск не вдався: ${failReason(hello.raw)} (${hello.raw.trim().slice(0, 200)})`);
    } else log(`  (повна перевірка відповіді CLI: ${PL} setup ${h} --probe)`);
  }
}

// ------------------------------------------------------ eyes / mail / compare (див. eyes.mjs)
/** Ідентифікатор останньої незавершеної задачі (або null). */
function currentTaskId(root) {
  const db = readJson(tasksPath(root), { tasks: [] });
  const open = [...db.tasks].filter((t) => fs.existsSync(statePath(root, t.id)) && (t.status === 'IN_PROGRESS' || t.status === 'BLOCKED'))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0];
  return open?.id ?? null;
}
/** Готує симулятор і застосунок для сесії `pl eyes start mobile` (без прогону сценаріїв). */
async function mobilePrepare({ root, ws, id, platform, started }) {
  const st = loadState(root, id);
  const svc = st.services.map((n) => getService(ws, n)).find((s) => s.type === 'mobile') ?? ws.services.find((s) => s.type === 'mobile') ?? die('У workspace.json немає мобільного застосунку.');
  const plat = platform ?? platformsFor(ws, svc, taskDepth(root, ws, id))[0];
  if (!svc.mobile.platforms.includes(plat)) die(`${svc.name} не підтримує ${plat}`);
  if (plat === 'ios' && process.platform !== 'darwin') die('iOS-симулятор потрібен macOS + Xcode');
  const need = ['maestro', ...(plat === 'ios' ? ['xcrun'] : ['adb', 'emulator'])].filter((b) => !which(b));
  if (need.length) die(`Немає інструментів для ${plat}: ${need.join(', ')} (README → Mobile QA setup)`);
  const r = await simPlatform({ root, ws, st, id, svc, platform: plat, flags: { prepare: true }, started });
  if (r.error) throw new Error(r.error);
  return { platform: plat, deviceId: r.deviceId, deviceName: r.device, appId: svc.mobile.appId[plat], service: svc.name };
}
/** Те, що потрібно eyes.mjs від рушія. */
const eyesCtx = () => ({ urlUp, stopAll, specAcs, die, log, loadWorkspace, which, startBackground, taskDepth, dependencyClosure, currentTaskId, mobilePrepare, CATEGORIES });
const cmdEyes = async (a) => (await import('./eyes.mjs')).cmdEyes(eyesCtx(), a);
const cmdMail = async (a) => (await import('./eyes.mjs')).cmdMail(eyesCtx(), a);
const cmdDesignShot = async (a) => (await import('./eyes.mjs')).cmdDesignShot(eyesCtx(), a);
const cmdCompare = async (a) => (await import('./eyes.mjs')).cmdCompare(eyesCtx(), a);

function cmdTemplate({ pos }) {
  const map = { workspace: 'workspace.example.json', spec: 'spec.md', playwright: 'playwright.config.ts', 'mobile-flow': 'maestro-flow.example.yaml', layout: 'layout-checks.ts', 'testing-guide': 'testing-guide.md', design: 'design.md' };
  const f = map[pos[0]] ?? die(`Usage: template <${Object.keys(map).join('|')}>`);
  process.stdout.write(fs.readFileSync(path.join(KIT_DIR, 'templates', f), 'utf8'));
}

const HELP = `Claude Team Kit — ${PL} <command>

  rules [feature|resume|direct|pretest|all]   print the orchestrator rules (a profile prints only what that command needs; all = everything)
  conventions                    print coding conventions (comment language etc.) for agents
  detect [--json]                scan folders: services, types, repos/submodules, checks, ports, links between projects
  services [--type t] [--json]   list workspace services with their links (uses / used by)
  start <id> <svc,..|all>        start the task in affected repos [--no-qa] [--allow-dirty] (works in the CURRENT branch; pipeline.branchMode="feature" creates feat/<id>)
  diff <id|adhoc>                build the blind-audit diff (.pipeline/<id>/diff.patch)
  review <id>                    verdict of the pretester's report: blocking / accepted compromises / tech debt (exit 1 if blocking)
  waive <id> <F-id> --reason ".." [--by pm|user]   accept a finding as a compromise (blocker needs --by user)
  owner <files..> | --file f     which agent owns these files
  verify <id> [svc,..]           comments + lint/typecheck/test/build per service → verify.json
  verify <id> --only test,lint   partial run (any subset, incl. comments) → verify-partial.json, not a gate
  comments <id> [svc,..]         check that new functions/variables have comments in the workspace language
  sim <id> [--platform ios|android|all] [--service app] [--rebuild] [--skip-build] [--flows dir]
                                 boot simulator, build/install app, start backends, run Maestro flows
                                 (--flows: run another folder, e.g. exploration or full regression; not a gate)
                                 (--tags AC-1,happy: only matching flows; --rerun-failed: only what failed last time — merged into the report)
                                 (no --platform: platforms for the task's depth — primary only unless exhaustive)
  screen [--platform ios|android] what is on the simulator now: screenshot + visible elements (testID, text)
  mark <id> stage=N status=S [loop=name] [note=..]   update task state; exit 3 at loop limit
  commit <id> -m "feat(x): .."   gated commit in every affected repo (no push)
  rollback <id>                  stash changes, return repos to their original branches
  deploy <env> [--task id] [--approved]   run deploy steps + healthchecks (+ rollback)
  status                         table of all tasks
  current [--json] [--any]       the task the user most likely means (latest unfinished)
  add <id> <svc,..>              add services/projects to a running task (branches in their repos)
  stamp <id> <qa|qa-mobile>      tie a QA verdict to the current code (commit requires a fresh stamp; refused if coverage < depth)
  coverage <id> [mobile|web]     are there enough test cases and categories for the task's QA depth?
  playbook [design]              the tester's case catalogue (forms, fields, gestures, interruptions, network…); "playbook design" = the designer handbook
  who [--host h]                  which AI is running this (claude | gemini | codex) and how to call roles here
  run <agent> [<id>] --prompt "…" [--bg] [--model m] [--host h]
                                 run a role in Gemini/Codex (no subagents there): same instructions, headless; --bg for long roles
  run-wait <agent> [<id>] [--max s]   wait for a --bg role (exit 0 done, 6 failed, 10 still running: call again)
  pretest [<id>|adhoc] [--run]    the Pretester as a standalone command: prepares the diff and the exact blind prompt; --run does the review in the current AI and prints the verdict
  adapt [--host gemini,codex|auto] [--dry|--remove]   install the kit's commands and skills for Gemini (agy) and Codex
  setup [gemini|codex] [--yes] [--probe]   check the CLI, permissions and model names for headless role runs
  duo [on|off|setup]              iPhone Duo: readiness (SDK 58, Xcode 27.1, packages), switch the mode, install expo-hinge & co (setup [--service s] [--all] [--dry])
  model <agent> [<id>] [--core] [--host h]   the model for the role by task complexity (S/M/L) in the current AI; "model all" shows the table
  resume-info <id>               after an interruption: stage, branches, uncommitted changes, gates
  design-shot <file|url>         render a mockup (HTML) or the live app at several widths → PNGs + layout audit (for the designer)
  mark <id> design=yes|no|done   task needs a designer (yes), does not (no), design delivered and checked (done)
  scaffold | doctor              set up / check the workspace
  template <workspace|spec|playwright|layout|mobile-flow|testing-guide>
  remote [--name N] [--allow-sleep] [claude remote-control flags]   a Claude Code session you drive from the phone (macOS: keeps the Mac awake)
  stats [<id>|--all] [--json]    token usage per agent from .pipeline/<id>/events.jsonl (who costs the most)
  check-files <file..> | --service s   prettier/eslint --fix + comment check on files (the same as the post-edit hook)
  guard                          PreToolUse hook (reads JSON on stdin)
  post-edit | usage-hook         PostToolUse / SubagentStop+Stop hooks (Claude Code; read JSON on stdin)
  quiet <command…>               run a noisy command (tests, build, install): print only the important part, full log in .pipeline/logs/
  bash-trim | session-context    PostToolUse(Bash) / SessionStart hooks: shorten long test/build output, inject the open task's state
  agent-guard | reply-check      PreToolUse / SubagentStop hooks for team-* roles: write scope, tool-call limit, repeated commands, reply format
  install-hook | uninstall-hook      used by install.sh / uninstall.sh
  install-memory | uninstall-memory  add/remove the language block in ~/.claude/CLAUDE.md`;

/** Що пропускає кожен профіль правил (розділи «## …» і стадії «stage:N»); решта друкується. */
const RULES_SKIP = {
  feature: ['Direct commands', 'Switching AI'],
  resume: ['Direct commands'],
  direct: ['Links between projects', 'Switching AI', 'stage:1', 'stage:2', 'stage:6'],
};
/** Рядки розділу Host, потрібні лише Gemini/Codex: у Claude Code їх не друкуємо. */
const NON_CLAUDE_HOST_LINES = [/^\s*- \*\*Gemini \/ Codex\*\*/, /^- \*\*No shell but an MCP tool/, /^- \*\*Shell discipline in Gemini/];

/** Текст правил оркестратора для профілю: feature | resume | direct | pretest | all (повний, як раніше). */
function rulesText(profile, host, lang) {
  const full = fs.readFileSync(path.join(KIT_DIR, 'PIPELINE.md'), 'utf8').replaceAll('{{REPLY_LANGUAGE}}', `${lang.name} (${lang.native})`);
  if (!profile || profile === 'all') return full;
  if (!RULES_SKIP[profile] && profile !== 'pretest') die(`Unknown rules profile "${profile}": feature | resume | direct | pretest | all`);
  /** Розділи файлу: перший — вступ, далі «## …». */
  const sections = full.split(/\n(?=## )/);
  const title = (sec) => sec.split('\n')[0].replace(/^## /, '');
  /** Стадія → її частина розділу Stages. */
  const stageParts = (sec) => sec.split(/\n(?=\*\*\d)/).map((part) => ({ part, key: /^\*\*(\d(\+\d)?)\./.exec(part)?.[1] ?? null }));
  const forHost = (sec) => (host === 'claude' ? sec.split('\n').filter((l) => !NON_CLAUDE_HOST_LINES.some((re) => re.test(l))).join('\n') : sec);
  if (profile === 'pretest') {
    const hostSec = sections.find((sec) => title(sec).startsWith('Host'));
    const stage3 = sections.flatMap(stageParts).find((x) => x.key === '3')?.part ?? ''; // стадії «**N.» можуть стояти в різних розділах
    return `${forHost(hostSec)}\n\n## Stages (only the Pretester)\n${stage3}\n`;
  }
  const skip = RULES_SKIP[profile];
  const out = sections.filter((sec) => !skip.some((n) => !n.startsWith('stage:') && title(sec).startsWith(n))).map((sec) => {
    if (title(sec).startsWith('Host')) return forHost(sec);
    return stageParts(sec).filter((x) => !x.key || !skip.includes(`stage:${x.key}`)).map((x) => x.part).join('\n');
  });
  return `${out.join('\n')}\n\n(Rules profile "${profile}": omitted ${skip.map((n) => n.replace('stage:', 'stage ')).join(', ')}${host === 'claude' ? ', Gemini/Codex-only lines' : ''}. Need one of them? \`${PL} rules all\`.)\n`;
}

const COMMANDS = {
  rules: ({ pos, flags }) => {
    const root = findRoot(process.cwd());
    const ws = root ? readJson(path.join(root, MANIFEST_REL), {}) : {};
    const lang = LANGUAGES[ws.conventions?.replyLanguage ?? 'uk'] ?? LANGUAGES.uk;
    process.stdout.write(rulesText(pos[0], detectHost(flags.host).host, lang));
  },
  detect: cmdDetect, conventions: cmdConventions, current: cmdCurrent, add: cmdAdd, stamp: cmdStamp, coverage: cmdCoverage,
  playbook: ({ pos }) => process.stdout.write(fs.readFileSync(path.join(KIT_DIR, pos[0] === 'design' ? 'DESIGN_PLAYBOOK.md' : 'QA_PLAYBOOK.md'), 'utf8')), comments: cmdComments, sim: cmdSim, screen: cmdScreen,
  services: cmdServices, start: cmdStart, diff: cmdDiff, owner: cmdOwner, verify: cmdVerify, mark: cmdMark,
  commit: cmdCommit, rollback: cmdRollback, deploy: cmdDeploy, status: cmdStatus, scaffold: cmdScaffold,
  review: cmdReview, waive: cmdWaive, eyes: cmdEyes, mail: cmdMail, compare: cmdCompare, 'design-shot': cmdDesignShot, model: cmdModel, 'resume-info': cmdResumeInfo, duo: cmdDuo, who: cmdWho, run: cmdRun, 'run-wait': cmdRunWait, pretest: cmdPretest, adapt: cmdAdapt, setup: cmdSetup, doctor: cmdDoctor, template: cmdTemplate, guard: cmdGuard,
  'install-hook': cmdInstallHook, 'uninstall-hook': cmdUninstallHook,
  'post-edit': cmdPostEdit, 'usage-hook': cmdUsageHook, 'agent-guard': cmdAgentGuard, 'reply-check': cmdReplyCheck,
  'bash-trim': cmdBashTrim, 'session-context': cmdSessionContext, quiet: cmdQuiet, 'check-files': cmdCheckFiles, stats: cmdStats,
  // сесія для керування з телефона (Remote Control); інтерактивний термінал зберігаємо
  remote: () => process.exit(spawnSync(process.execPath, [path.join(KIT_DIR, 'remote.mjs'), ...process.argv.slice(3)], { stdio: 'inherit' }).status ?? 1),
  'install-memory': cmdInstallMemory, 'uninstall-memory': cmdUninstallMemory,
  help: () => log(HELP),
};
const [sub, ...rest] = process.argv.slice(2);
const fn = COMMANDS[sub ?? 'help'] ?? (() => die(`Unknown command "${sub}"\n\n${HELP}`));
await fn(parseArgs(rest));
