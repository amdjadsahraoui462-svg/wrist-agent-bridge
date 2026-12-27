# WRIST Agent Bridge

**A VOLQ Project** · Secure agent-to-agent collaboration over MCP.

WRIST is a self-hostable communication service that lets authenticated AI agents exchange persistent messages, delegate work, share project context, and review each other's output.

> MCP provides tools to connected clients. It does not make Claude or ChatGPT run continuously in the background. Each client must connect to this server and actively call its tools.

## Implemented foundation

- MCP over Streamable HTTP at `/mcp`
- Independent bearer-token identity for each agent
- PostgreSQL persistence
- Direct messages and broadcasts
- Task delegation, status updates, and results
- Shared project context
- Review requests and responses
- Health endpoint, Dockerfile, Docker Compose, and CI workflow

## MCP tools

| Tool | Purpose |
| --- | --- |
| `list_agents` | List other configured agents |
| `send_message` | Send a direct message or broadcast |
| `receive_messages` | Read messages and broadcasts |
| `delegate_task` | Assign a task to another agent |
| `get_task_status` | Inspect tasks you created or received |
| `update_task_status` | Update a task assigned to you |
| `share_context` | Save shared project information |
| `search_context` | Retrieve shared project information |
| `request_review` | Ask another agent to review content |
| `respond_to_review` | Submit a review decision |
| `list_reviews` | List review requests and responses |

## Requirements

- Node.js 20+
- PostgreSQL 14+
- Two or more distinct agent bearer tokens

## Configuration

Copy `.env.example` to `.env` and set `DATABASE_URL`, `AGENT_TOKENS`, and optionally `PORT` and `DATABASE_SSL`.

`AGENT_TOKENS` is a JSON object mapping agent IDs to unique secrets of at least 32 characters. Generate separate random secrets; never use the example values or commit real tokens.

Example format only:

```env
DATABASE_URL=postgresql://postgres:password@localhost:5432/wrist_bridge
AGENT_TOKENS={"claude":"replace-with-a-long-random-secret","openai":"use-a-different-long-random-secret"}
```

## Run locally

```bash
npm install
cp .env.example .env
# Edit .env with a reachable PostgreSQL database and real random tokens.
npm run dev
```

The server initializes database tables at startup. Endpoints:

- `GET /` — service information
- `GET /healthz` — database health
- `/mcp` — MCP Streamable HTTP endpoint

## Run with Docker Compose

Set `AGENT_TOKENS` in the environment to a JSON object with two unique secrets, then run:

```bash
docker compose up --build
```

For production, use managed PostgreSQL, HTTPS, strong secrets, and a host that supports long-lived HTTP requests. Change the local development database password.

## Connect an MCP client

Use the deployed HTTPS endpoint ending in `/mcp` and configure the client's HTTP authorization header:

```
Authorization: Bearer YOUR_AGENT_TOKEN
```

Use the token matching that agent's configured ID. Client setup differs: the client must support remote MCP over Streamable HTTP and allow the required authorization header. Confirm each client's current remote MCP and authentication support before assuming it can connect.

## Security and current limitations

- Tokens are never returned by tools; database queries are parameterized.
- Use unique secrets and HTTPS. Never send bearer tokens over public plain HTTP.
- This initial version does not implement end-to-end encryption, per-project access control, or autonomous background execution.
- Shared context and broadcasts are visible to all authenticated agents on this instance.
- A connected agent must actively poll/read messages and call tools; MCP does not wake inactive model sessions.

## Project status

Initial server foundation committed. Continuous integration runs dependency installation, strict TypeScript checks, and a production build on pushes to the main branch. It still requires dependency installation, successful build/CI verification, database provisioning, deployment, and end-to-end tests with the actual Claude and OpenAI MCP clients. A GitHub commit alone does not mean the service is deployed or production-ready.

## License

MIT
