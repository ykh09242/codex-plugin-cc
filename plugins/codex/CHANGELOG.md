# Changelog

## 1.0.6

- Run git commands without a shell so repository-derived arguments are never shell-expanded, including on Windows (#447)

## 1.0.5

- Add the `/codex:transfer` command to transfer the current Claude Code session into a resumable Codex thread (#374)

## 1.0.4

- Route `/codex:rescue` through the Agent tool to stop Skill recursion (#235)
- Quote `$ARGUMENTS` in the `cancel`, `result` and `status` commands (#168)
- Declare a model in the `codex-rescue` agent frontmatter (#169)
- Honor `--cwd` when reporting the session runtime (#35)
- Docs: correct the invalid `xhigh` reasoning effort in the README (#99)

## 1.0.3

- Avoid embedding large diffs in adversarial reviews, while keeping untracked content in lightweight reviews (#179)
- Scope the default `cancel` selection and implicit resume-last selection to the current Claude session (#83, #84)
- Use the app-server auth status to check Codex readiness (#177)
- Gracefully handle `thread/name/set` being unsupported on older Codex CLI versions (#126)
- Inherit `process.env` when spawning the app server without an explicit env (#159)
- Respect `SHELL` on Windows so Git Bash works (#178)
- Fix a working-tree review crash on untracked directories (#166)
- Reduce flakiness in background task tests (#37)
- Add a version bump script (#180)

## 1.0.2

- Fix the `/codex:rescue` AskUserQuestion contract (#43)
- Resolve Windows `ENOENT` when spawning the Codex app server (#55)
- Make the test suite portable across platforms (#34, #56)
- Add a pull request CI workflow for tests and build (#73)

## 1.0.1

- Add `shell: true` on Windows so `spawnSync` can resolve `.cmd` shims (#13)
- Docs: add plugin reload and setup instructions to the README (#2)

## 1.0.0

- Initial version of the Codex plugin for Claude Code
