# Twiggy Genie
Run: `npm install && npm start` (Node 20+)

Test token:
`curl -X POST localhost:3000/api/eval/token -H 'content-type: application/json' -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`

MCP (Streamable HTTP): `http://localhost:3000/mcp`, header `Authorization: Bearer <token>`.
Test with `npx @modelcontextprotocol/inspector`.

Not done yet: sign up/log in, database, chat UI, agent, evals, ARCHITECTURE.md, deployment.

Live MCP endpoint: https://twiggy-genie-vv52.onrender.com/mcp
