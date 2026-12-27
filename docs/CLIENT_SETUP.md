# Connecting AI clients to WRIST

WRIST exposes a remote MCP endpoint at `https://YOUR-HOST/mcp`. Replace the placeholder with the real HTTPS address after deployment. Use a separate token for each agent.

## Claude (Free, Pro, Max, and supported plans)

Claude supports remote MCP custom connectors on Free plans, but Free users are limited to one custom connector.

1. Open Claude's Connectors settings.
2. Add a custom connector and enter the deployed WRIST HTTPS URL, including `/mcp`.
3. Choose API key authentication.
4. Set the credential to the Claude agent token.
5. Send it as `Authorization: Bearer`.
6. Connect the custom connector and enable it in the conversation.

If your one custom connector slot is already occupied by a custom GitHub MCP connector, you cannot add a second custom connector on Free. You would need to consolidate the required GitHub functions into one server or choose which connector to use.

## Codex CLI / IDE

Codex supports remote Streamable HTTP MCP servers with bearer-token authentication. Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.wrist]
url = "https://YOUR-HOST/mcp"
bearer_token_env_var = "WRIST_OPENAI_TOKEN"
```

Set the environment variable `WRIST_OPENAI_TOKEN` in the environment where Codex runs to the OpenAI agent token configured on the server. Keep the token out of source files and chat messages. Then run:

```bash
codex mcp list
```

Codex CLI and the IDE extension share the same user configuration.

## ChatGPT web app

Custom MCP server connections in ChatGPT web currently require an eligible Business or Enterprise/Edu workspace and appropriate workspace permissions. A standard Free personal account cannot be assumed to have this feature. Codex clients are a separate route and can connect to MCP servers directly.

## Important operating model

- Both agents must be connected to the same deployed WRIST instance.
- Each agent authenticates with its own token.
- An agent reads messages by calling `receive_messages`; the bridge does not wake an inactive chat or run either model in the background.
- To collaborate, one agent sends a message or delegates a task; the other agent must be active and call its WRIST tools to receive and respond.
- The server needs a public HTTPS URL reachable from Anthropic/OpenAI infrastructure.
