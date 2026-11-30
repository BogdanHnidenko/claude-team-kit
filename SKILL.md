---
name: claude-team-kit
description: Installs and explains Claude Team Kit, a team of 8 AI roles (PM orchestrator, scout, backend, web frontend, mobile, designer, pretester code reviewer, web and mobile QA) with slash commands /feature, /fix, /pretest, /resume and a local Node.js pipeline engine. Use when the user asks to install, set up, update or remove the team kit, to get "the agents" or "the team", or to run /pipeline-init for a project. Works the same in Claude Code, Codex and Gemini (agy). Needs a shell, Node 18+ and git.
---

# Claude Team Kit

A team of AI roles that plans, builds, reviews and tests a feature, then commits only when every check passed. The roles are Markdown files; the deterministic part (task state, stamps, commit gates, tester tools) is a local Node.js engine, `pipeline.mjs`. **The roles do not work without the engine**, so this skill is a bootstrap: its first job is to put both on the machine.

## 1. Install (do this first)

Use your shell tool. Never claim the team is installed before step 4 passes.

1. **Find the kit.** Look for `install.sh` next to this `SKILL.md`. If it is there, that folder is the kit.
2. **No `install.sh` next to this file** (only the skill file was delivered): ask the user for a git URL or a path to the `.zip`, then
   - git URL: `git clone --depth 1 <url> ~/.team-kit/src`
   - zip: `mkdir -p ~/.team-kit/src && unzip -o <zip> -d ~/.team-kit/src` (if the archive has one top folder, use that folder)
   - or, if the user gave a raw `bootstrap.sh` URL: `curl -fsSL <url> | bash -s -- --repo <git-url>`
3. **Run the installer** from the kit folder: `bash install.sh`. It copies the agents and commands into `~/.claude`, installs the engine into `~/.claude/pipeline`, and, if `codex` or `agy` is found, installs the same commands as skills for them. It is safe to run again. If an older install exists, first run `bash uninstall.sh --dry-run`, show the list to the user, and continue only after they agree.
4. **Verify:** `node ~/.claude/pipeline/pipeline.mjs doctor`. Report what it says in plain words.
5. **Tell the user to restart the session** (Claude Code or Codex): agents and commands are read at start.

If there is no shell, no Node 18+ or no git, say exactly which is missing and stop; do not pretend to install.

## 2. Use (after the restart)

In any project folder:
- `/pipeline-init` (or `/pipeline-init-web`, `/pipeline-init-mobile`): scan the project, write `.pipeline/workspace.json`.
- `/feature <what to build>`: plan, build, review, test, commit. The PM asks once whether a tester is needed and how deep.
- `/pretest`: the code reviewer alone, on the current changes. `/fix`, `/resume <id>`, `/pipeline-status`, `/test`, `/verify`, `/commit`.
- Codex: the same commands as `$feature`, `$fix`… (skills). Gemini (agy): `/feature`…

The first thing the PM does in every run is `node ~/.claude/pipeline/pipeline.mjs who`, which detects the AI in use (Claude, Gemini or Codex) and picks the model by task size. Read `~/.claude/pipeline/PIPELINE.md` for the full rules.

## 3. Update and remove
- **Update:** pull or unpack the newer kit over the folder and run `bash install.sh` again.
- **Remove:** `bash uninstall.sh --dry-run`, then `bash uninstall.sh`. Project files (`.pipeline/`, specs) are never touched.

## 4. Limits (say them to the user when relevant)
- Installs on the machine where the shell runs. A chat without a shell cannot install it.
- Mobile testing needs macOS + Xcode (iOS simulator) or an Android emulator, and Maestro.
- In Gemini and Codex the roles run as headless sub-runs (`pipeline.mjs run`); where the sandbox forbids that, they run inline in the same window.
- Optional extra skill: `skills/iphone-duo` (standards for the foldable iPhone), read only when a project is Duo-enabled.
