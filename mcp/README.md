# pulsefeed-x402-mcp

[![Wellknown](https://wellknown.network/agents/pulsefeed-x402-mcp/badge.svg)](https://wellknown.network/agents/pulsefeed-x402-mcp) [![npm](https://img.shields.io/npm/v/pulsefeed-x402-mcp.svg)](https://www.npmjs.com/package/pulsefeed-x402-mcp)

MCP server for the **x402 agent-payment ecosystem** and the **MCP supply chain**. Gives AI agents (Claude Desktop, Cursor, Cline, Windsurf, VS Code) eleven tools, all free, no API key:

**Before your agent pays**
- **`check_x402_endpoint`** — is this x402 endpoint live, and does it return a valid payment challenge? Liveness, price and network are measured separately from the spending recommendation. Do not pay on an `avoid` result. Abstain when current evidence is missing, stale or inconsistent.
- **`x402_working_services`** — the x402 services that are actually alive, ranked by trust score.
- **`x402_leaderboard`** — most reliable services over time.
- **`x402_incidents`** — recent scam/anomaly incidents: payTo hijack, price bait-and-switch, honeypots, dead-on-arrival.
- **`x402_changes`** — what changed in the ecosystem since yesterday.
- **`x402_ecosystem_stats`** — population, liveness, dead share.
- **`x402_data_sample`** — a sample of the trust dataset.

**Before your agent installs an MCP server**
- **`mcp_check_server`** — audit an npm MCP package: install scripts, abandonment, repository, licence, provenance — verdict safe/caution/avoid.
- **`mcp_drift_check`** — the rug-pull check: what changed in a package *after* you adopted it — install script added later, ownership swapped, repository removed, unpublished, provenance lost. Pass your own dependency list.
- **`mcp_security_report`** — state of MCP security with day-over-day deltas.

**About PulseFeed**
- **`pulsefeed_products`** — what PulseFeed offers and at what price.

Backed by [PulseFeed](https://pulsefeed.dev), an independent daily re-audit of the x402 endpoint population and the whole MCP registry. The same tools are served over Streamable HTTP at `https://pulsefeed.dev/mcp-server`.

## Use in Claude Desktop / Cursor / Cline

```json
{
  "mcpServers": {
    "pulsefeed-x402": {
      "command": "npx",
      "args": ["-y", "pulsefeed-x402-mcp"]
    }
  }
}
```

Config: `PULSEFEED_URL` overrides the backend base URL. Node 20+.

When PulseFeed cannot be consulted (non-2xx, non-JSON, unexpected body, malformed drift events) a tool returns an MCP error (`isError: true`) saying that **no verdict was produced** — an agent must not read that as "clean" or "safe".

## Development

```bash
npm ci --include=dev
npm run build          # tsc → dist/
npm test               # packs a tarball, installs it in a clean directory as a consumer would,
                       # runs the server over stdio and checks the tool set against
                       # test/live-tools.snapshot.json
```

`dist/` and `node_modules/` are not tracked in git. The published tarball is built once in CI and tested as installed; publication requires `release-accepted.json` binding the version, the tarball digest, the reviewed commit and the workflow itself, and the same acceptance is re-run on the package as npm serves it — see `.github/workflows/publish-mcp.yml` and `CHANGELOG.md` for the versioning policy. Release: push a tag `mcp-v<version>` matching `package.json`, or run the workflow manually and type the version to confirm.

## Licence

MIT

### Network and local access

The CLI uses standard input/output for MCP. Tool calls can send the supplied endpoint URL or package name to the PulseFeed API. The endpoint check can also make a read-only HTTP request to the supplied public endpoint. Do not include credentials or private URLs in tool inputs. Set `PULSEFEED_URL` only to a backend you trust. The packaged tools do not read arbitrary local files. The 402 response body is limited to 256 KiB after decompression.
