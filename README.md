# paseo-harness-default

A Paseo plugin that makes Paseo's default model follow each harness's own configuration:

- Claude: `~/.claude/settings.json` (model, effort)
- Codex: `~/.codex/config.toml`
- OpenCode: `opencode debug config`, run in the directory Paseo starts `opencode serve` in
- DeepSeek Harness: `agent-default-model` in the `paseo` (dsh-pi) and `acp` (dsh-tui) DSH profiles

It marks that model as the default in Paseo's provider settings and puts it first in the
provider's `shownModels` order, so a new agent's model picker defaults to it. A model picked
explicitly is never changed. Disabling the plugin restores the previous entries and order.

See [OVERVIEW.md](OVERVIEW.md) for the full behavior and sync triggers.

## Install

```bash
# from npm
paseo plugin install npm:paseo-harness-default

# or from GitHub
paseo plugin install https://github.com/kaopupengpeng/paseo-plugin-harness-default
```

## Development

Requires Node.js 22+ (TypeScript tests run with `node --test`).

```bash
npm install
npm run typecheck
npm test
```
