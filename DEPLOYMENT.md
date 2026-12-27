# WRIST Agent Bridge — deployment

This repository includes a Render Blueprint in `render.yaml`.

## Before deploying

1. Create a PostgreSQL database in Neon.
2. In Neon, open **Connect**, enable **Connection pooling**, and copy the pooled connection string.
3. Keep the connection string private. It contains database credentials.
4. Prepare two different agent bearer tokens, each at least 32 characters. Do not reuse passwords or commit tokens to Git.

## Deploy with Render

1. Sign in to Render using GitHub.
2. Choose **New** → **Blueprint**.
3. Select `amdjadsahraoui462-svg/wrist-agent-bridge`.
4. Render reads `render.yaml`. During setup, provide:
   - `DATABASE_URL`: the Neon pooled connection string, including its TLS query parameters.
   - `AGENT_TOKENS`: a JSON object mapping agent IDs to distinct long random secrets, for example the shape `{"claude":"LONG_SECRET_ONE","openai":"LONG_SECRET_TWO"}`. Replace both example values; do not use literal placeholders.
5. Deploy the Blueprint and wait for the service to become healthy.

The service listens on Render's `PORT` and exposes:
- `/` — service information
- `/healthz` — database readiness
- `/mcp` — MCP Streamable HTTP endpoint

## Verify deployment

Open the service's public URL followed by `/healthz`. A healthy response is:

```json
{"status":"ok","database":"connected"}
```

The MCP URL is the same host followed by `/mcp`.

## Important

- Render's free web service may sleep when idle and is intended for initial testing, not guaranteed always-on production use.
- Neon pooled connection strings are recommended for app workloads. Keep all credentials in the hosting provider's secret environment settings.
- Never paste bearer tokens or the database URL into chat, source code, screenshots, or public issues.
- Each MCP client must support remote MCP over Streamable HTTP and allow the required Authorization header. A successful deployment does not itself connect Claude or ChatGPT.
