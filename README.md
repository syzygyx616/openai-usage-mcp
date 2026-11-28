# syzygyx616-plugins

A Claude Code plugin marketplace.

## Add the marketplace

```
/plugin marketplace add syzygyx616/openai-usage-mcp
```

## Plugins

| Plugin | What it does | Install |
|--------|--------------|---------|
| [openai-usage](plugins/openai-usage) | MCP server for OpenAI usage and cost data via the read-only Admin API. Needs `uv` and `OPENAI_ADMIN_KEY`. | `/plugin install openai-usage@syzygyx616-plugins` |

## Adding a plugin

1. Put it in its own folder under `plugins/<name>/`, with a `.claude-plugin/plugin.json`.
2. Add an entry to `.claude-plugin/marketplace.json` with `"source": "./plugins/<name>"`.
3. Run `claude plugin validate .` from the repo root.

Never commit secrets. MCP servers should read keys from environment variables (`"${VAR}"` in `.mcp.json`).

## Credits

`openai-usage` is forked from [dlaporte/openai-usage-mcp](https://github.com/dlaporte/openai-usage-mcp) (MIT).
