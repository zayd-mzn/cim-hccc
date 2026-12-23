# Dashboard  (owner: Abdelghafour)

A read-only view of the market. It has no backend: the browser reads the public Mirror Node and recomputes
every hash, signature, job and score itself, with the same code as the `pnpm reputation` CLI.

```bash
pnpm install && pnpm build    # from the repo root
pnpm dashboard                # http://localhost:5173
```

- **Marketplace**: providers, their scores, totals.
- **Agent monitor**: each job's messages and what the escrow did with the money.
- **Reputation**: how each score is made up.
- **Audit log**: every message on the topic, including rejected ones and why.

It shows live data. If the Mirror Node is unreachable it says so; it never swaps in sample data. For an offline
demo, add `?simulated` to the URL or set `VITE_USE_MOCK=1`: a banner then marks the page as simulated.

Settings are in `.env.local.example`. `src/lib/feed.ts` is the only data source.

`brand/` holds full-size artwork that the site does not serve. `ServiceGrid`, `evervault-card` and
`github-globe` are kept as alternatives and are not in the build.
