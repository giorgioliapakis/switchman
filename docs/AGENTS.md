# Use Switchman from your own agent

Install the CLI with `npm install -D @switchman/cli`. Your existing assistant can read `skills/switchman/SKILL.md`, run CLI commands with `--json`, or connect over MCP. No model key is required.

## Start locally

```sh
npx switchman setup demo --port 8788
```

Leave this running. It creates the config, registers a new site and serves a sample page on loopback. Default port is 8787. SQLite and a generated mode 0600 key file live in `~/.switchman`. CLI commands pick up the local key automatically. To restart, run `setup` in the same project. Existing sites keep their published configuration. Use `push` for intentional changes.

```sh
npx switchman verify http://127.0.0.1:8788
npx switchman show --json
```

With an existing collector, set `SWITCHMAN_ADMIN_KEY` in the environment and run `npx switchman setup demo --collector https://collector.example.org` in a fresh project. This registers a new site on that collector. Get approval for the write. Setup refuses to replace a site from a new config. The shorthand `npm create switchman demo` runs local setup.

Install the printed snippet first in the head. Add a wrapper with `data-sm-slot="hero"` and direct children with `data-sm-variant="default"` and `data-sm-variant="challenger" hidden`. Call `switchman.track('signup')` on success or identify the account and submit trusted conversions server-side.

## Verify attribution

Install Chrome or run `npx playwright-core install chromium`. Plain `verify` uses generated markup for the first page and a fresh in-memory collector. Pass an installed page URL to load real markup in an isolated browser. This makes real GET requests. Switchman event POSTs go to memory, other writes are blocked and the browser closes after the check. The check compares exposure with rendered markup, then calls identify and sends an artificial account conversion to the temporary collector. It does not exercise your payment provider, production ingest or actual signup handler. Run `doctor` for live tracking health.

## Read evidence

```sh
npx switchman opportunities --json
npx switchman simulate home/hero --days 28 --effect 0.2 --context '{"device":"mobile"}'
npx switchman explain home --vid visitor123 --visit visit123 --context '{"device":"mobile"}'
```

Opportunities rank slots by mature routed visits without an objective conversion. Visitors may appear in several slots. Set `"funnel": ["checkout", "purchase"]` for an ordered collector funnel. The largest absolute drop is a page-level observation repeated for each slot. Never sum those losses across slots or attribute them to a particular variant. Separate secondary outcome rates lack event order and overlap.

The simulator routes 10,000 deterministic fresh visitors with the supplied context. Its separate planning estimate pools historical routed conversions over the lookback less the objective window. Short histories, gaps and downweighted old versions can depress the daily estimate. The estimate is for conversion rates even on value objectives. It assumes independent visits, equal allocation, 80% power, two-sided 5% family error and Bonferroni adjustment for up to three challengers. The default effect means a 20% relative increase. Duration excludes waiting for the objective window. Adaptive shares and repeated visitors can require more traffic. Zero feasible variants means wait or change the design. See [simulation](SIMULATION.md) for outcome scenarios and logged policy evaluation.

Explain replays the public policy with supplied IDs and dimensions. Pass only the optional `sm_as` value via `--cookie` to reproduce a pinned assignment. Preview and consent overrides are outside the replay.

## MCP

Configure your agent to start `npx switchman mcp` in the project directory. Pass the hosted key through its environment. Include `--html dist` for briefs with current copy. Tools default to read-only. The verification tool only runs the generated fixture. Adding `--allow-act` exposes live writes, so only enable it with approval.
