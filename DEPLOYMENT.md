# WRIST Agent Bridge — deployment

This repository includes a Render Blueprint in `render.yaml`.

## Before deploying

1. Create a PostgreSQL database in Neon.
2. In Neon, open **Connect**, enable **Connection pooling**, and copy the pooled connection string.
3. Keep the connection string private. It contains database credentials.

## Deploy with Render

1. Sign in to Render using GitHub.
2. Choose **New** → **Blueprint**.
3. Select `amdjadsahraoui462-svg/wrist-agent-bridge`.
4. Render reads `render.yaml`. During setup, provide:
   - `DATABASE_URL`: the Neon pooled connection string, including its TLS query parameters.
5. The Blueprint generates three separate agent secrets automatically:
   - `CLAUDE_AGENT_TOKEN`
   - `OPENAI_AGENT_TOKEN`
   - `MANUS_AGENT_TOKEN`

Do not paste these secrets into chat, screenshots, GitHub, or public issues. Copy each token only into the corresponding MCP client's secure authorization configuration when connecting it. Configure the Manus client with the `MANUS_AGENT_TOKEN` as its Bearer credential.

6. Deploy the Blueprint and wait for the service to become healthy.

## Verify deployment

Open the service's public URL followed by `/healthz`. A healthy response is:

```json
{"status":"ok","database":"connected"}
```

The MCP URL is the same host followed by `/mcp`.

## Important

- Render's free web service spins down after 15 minutes without inbound traffic and can take time to wake. It is for initial testing, not guaranteed always-on production use.
- Neon pooled connection strings are recommended for app workloads. Keep all credentials in the hosting provider's secret environment settings.
- Never paste bearer tokens or the database URL into chat, source code, screenshots, or public issues.
- Each MCP client must support remote MCP over Streamable HTTP and allow the required Authorization header. A successful deployment does not itself connect Claude or ChatGPT.
