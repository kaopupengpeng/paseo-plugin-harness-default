Paseo picks a default model for every provider and passes it to the harness, which overrides what
the harness's own configuration says. This plugin makes Paseo's default follow the harness instead:
Claude's `settings.json`, Codex's `config.toml`, OpenCode's resolved config, and DeepSeek Harness's
`agent-default-model` row in the `paseo` (dsh-pi) and `acp` (dsh-tui) DSH profiles.

It marks that model as the default in Paseo's provider settings, so the model picker shows the model
a new agent will really run. A model you pick yourself is never changed. For DSH, the profile patch
outranks the bundle defaults and `~/.dsh/cordis.patch.yml` outranks the profile; `PASEO_DSH_PROFILE`
selects the profile dsh-pi follows (default `paseo`), while dsh-tui always runs `acp`.

It also puts that model first in the provider's `shownModels` order, because the app's new-agent
picker lists models in that order and defaults to the first row. Models the provider marks legacy
stay folded. The plugin records the order it wrote in `plugin-data/paseo-harness-default/shown-models.json`
so it can replace its own order when the default changes, leave an order changed by hand alone,
and put the previous order back when it is disabled.

The plugin reads the harness configuration files and runs `opencode debug config` in the directory
Paseo starts `opencode serve` in, with the daemon's environment, so the answer is the server's. It
writes one entry per provider under `agents.providers.<id>.additionalModels` in `~/.paseo/config.json`,
labelled `Harness default · …`, and orders that provider's `shownModels`. Disabling or removing the
plugin removes those entries and puts the order back; restarting the daemon or reloading the plugin
keeps them.

It syncs when the app loads the plugin, when an agent is created or takes a turn, and when one of
those config files changes; enabling the plugin or restarting the daemon does not sync by itself.
Before reading the DSH model lists it asks Paseo to refresh the `dsh-pi` and `dsh-tui` catalogs,
so a profile whose model ids changed (for example through magpie) is read fresh in the same sync.
