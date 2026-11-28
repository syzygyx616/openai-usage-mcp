# syzygyx616-plugins

A Claude Code plugin marketplace.

## Add the marketplace

```
/plugin marketplace add syzygyx616/openai-usage-mcp
```

## Plugins

| Plugin | What it does | Install |
|--------|--------------|---------|
| [openai-usage](plugins/openai-usage) | MCP server for OpenAI usage and cost data via the read-only Admin API. Asks for your OpenAI Admin API key on install. Needs only Node.js 18+. | `/plugin install openai-usage@syzygyx616-plugins` |

## Adding a plugin

1. Put it in its own folder under `plugins/<name>/`, with a `.claude-plugin/plugin.json`.
2. Add an entry to `.claude-plugin/marketplace.json` with `"source": "./plugins/<name>"`.
3. Run `claude plugin validate .` from the repo root.

Never commit secrets. Declare keys as plugin options under `userConfig` in `plugin.json`, with `"sensitive": true`, and pass them to the MCP server as `"${user_config.<key>}"` in its `env`. Claude Code then asks for them on install and keeps them out of `settings.json`. See `plugins/openai-usage/.claude-plugin/plugin.json` for an example.

## Credits

`openai-usage` is forked from [dlaporte/openai-usage-mcp](https://github.com/dlaporte/openai-usage-mcp) (MIT).
