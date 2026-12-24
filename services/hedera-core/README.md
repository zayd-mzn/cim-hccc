# @agent-market/hedera-core  (owner: Abdellah)

The only package that writes to Hedera.

| Export | |
|---|---|
| `HederaClient` | accounts, credits token, HCS topic, sign and verify |
| `EscrowClient` | `fundJob`, `deliverJob`, `acceptJob`, `claimJob`, `disputeJob`, `resolveJob`, `refundJob`, `getJob` |
| `SdkHederaClient` | both, on testnet |
| `LocalSigner` | runs on the agent's side: holds its key, signs only what belongs to its own tool calls |
| `InMemoryHederaClient`, `InMemoryEscrowClient` | both, offline, with the same rules. Used by tests and demos |

```ts
const hedera = SdkHederaClient.fromEnv(state); // OPERATOR_ID / OPERATOR_KEY, and .hedera-state.json
```

The escrow's rules are in [docs/PROTOCOL.md](../../docs/PROTOCOL.md#money).

- A job is found by consumer **and** job id: `getJob({ jobId, consumerId })`.
- Before working, a provider must check that `status` is `Held` and that provider, amount and deadline are right.
- `SdkHederaClient` refuses to use a v1 escrow. Deploy v2 with `pnpm deploy:escrow`.
- `createAccount(label, publicKey)` + `attachSigner` act for an account whose key is held elsewhere.
- Escrow calls are paid by the acting account, not the operator.
- `balanceOf` reads the Mirror Node, about 5 s behind.

## Scripts

`setup:testnet` creates the token, topic and accounts, once: it will not overwrite `.hedera-state.json`.
`add-seller <id>` opens an account for one more demo seller and saves its key in `.hedera-state.json`: back that file up.
`smoke:escrow` and `smoke:refund` run full jobs on testnet. `arbitrate` settles a dispute, with the key in
`ARBITER_KEY` or `.hedera-arbiter.json`.
