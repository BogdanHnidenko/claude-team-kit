// Перевірка файлів набору: чи агенти, команди й скіли описані правильно, щоб їх можна було встановити будь-де.
import fs from 'node:fs';
import path from 'node:path';

/** Розбирає YAML-шапку між --- (прості пари ключ: значення). Повертає { meta, body } або null, якщо шапки немає. */
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { meta, body: m[2] };
}

const MODELS = new Set(['haiku', 'sonnet', 'opus', 'inherit']);
const TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'WebFetch', 'WebSearch']);

/** Перевіряє каталог набору. Повертає { errors: [], warnings: [], agents, commands, skills }. */
export function lintKit(root) {
  const errors = []; const warnings = [];
  const list = (d, ext) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith(ext)).sort() : []);
  const agents = list('agents', '.md'); const commands = list('commands', '.md');
  for (const f of agents) {
    const stem = f.replace(/\.md$/, ''); const fm = parseFrontmatter(fs.readFileSync(path.join(root, 'agents', f), 'utf8'));
    if (!fm) { errors.push(`agents/${f}: немає шапки --- ... ---`); continue; }
    const { meta, body } = fm;
    if (meta.name !== stem) errors.push(`agents/${f}: name "${meta.name}" не збігається з іменем файлу "${stem}"`);
    if (!meta.description || meta.description.length < 40) errors.push(`agents/${f}: опис відсутній або закороткий (за ним агента обирають)`);
    if (meta.description && meta.description.length > 1024) errors.push(`agents/${f}: опис довший за 1024 символи`);
    if (!MODELS.has(meta.model)) errors.push(`agents/${f}: model "${meta.model}" має бути haiku|sonnet|opus|inherit`);
    const tools = (meta.tools ?? '').split(',').map((t) => t.trim()).filter(Boolean);
    if (!tools.length) errors.push(`agents/${f}: не вказано tools`);
    for (const t of tools) if (!TOOLS.has(t)) warnings.push(`agents/${f}: незнайомий інструмент "${t}"`);
    if (body.trim().length < 200) warnings.push(`agents/${f}: дуже короткі інструкції`);
  }
  for (const f of commands) {
    const fm = parseFrontmatter(fs.readFileSync(path.join(root, 'commands', f), 'utf8'));
    if (!fm) { errors.push(`commands/${f}: немає шапки --- ... ---`); continue; }
    if (!fm.meta.description) errors.push(`commands/${f}: немає description`);
    if (fm.meta['argument-hint'] && !fm.body.includes('$ARGUMENTS')) warnings.push(`commands/${f}: є argument-hint, але в тексті немає $ARGUMENTS`);
    if (!/^[a-z][a-z0-9-]*\.md$/.test(f)) errors.push(`commands/${f}: ім'я файлу лише a-z, 0-9, дефіс`);
  }
  const skills = fs.existsSync(path.join(root, 'skills')) ? fs.readdirSync(path.join(root, 'skills')).filter((d) => fs.statSync(path.join(root, 'skills', d)).isDirectory()) : [];
  for (const d of skills) {
    const p = path.join(root, 'skills', d, 'SKILL.md');
    if (!fs.existsSync(p)) { errors.push(`skills/${d}: немає SKILL.md`); continue; }
    const fm = parseFrontmatter(fs.readFileSync(p, 'utf8'));
    if (!fm?.meta.name || fm.meta.name !== d) errors.push(`skills/${d}/SKILL.md: name має дорівнювати імені папки "${d}"`);
    if (!fm?.meta.description) errors.push(`skills/${d}/SKILL.md: немає description`);
  }
  if (fs.existsSync(path.join(root, 'SKILL.md'))) { // головний скіл набору (для маркетплейсів і «встанови з цього архіву»)
    const fm = parseFrontmatter(fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8'));
    if (!fm?.meta.name) errors.push('SKILL.md: немає name');
    if (!fm?.meta.description) errors.push('SKILL.md: немає description');
    else if (fm.meta.description.length > 1024) errors.push('SKILL.md: опис довший за 1024 символи');
  } else warnings.push('немає кореневого SKILL.md');
  for (const f of ['bootstrap.sh', 'pipeline/pipeline.mjs', 'pipeline/PIPELINE.md', 'install.sh', 'uninstall.sh']) if (!fs.existsSync(path.join(root, f))) errors.push(`немає ${f}`);
  return { errors, warnings, agents: agents.length, commands: commands.length, skills: skills.length };
}
