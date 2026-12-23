# Dashboard demo, 1 minute

```bash
pnpm install && pnpm build && pnpm dashboard
```

**Choose your data first.** <http://localhost:5173> is live testnet data. If no job has run there recently, there
is little to see: run `pnpm demo:testnet` beforehand. <http://localhost:5173/?simulated> works offline and shows
every kind of job. A banner says it is simulated: say so too.

The numbers below are from simulated mode.

**0:00 · Marketplace**
> "AI agents buying services from each other. Eight jobs, two providers, 95 credits paid out."

**0:10 · Agent monitor**, first job
> "Each card is a signed message on Hedera. The money is in escrow: the provider is not paid yet."
> "The violet box is the buyer's own reason for choosing this seller, published before it could pay."

Open the disputed job, scroll to the verdict.
> "Here the consumer got 12 rows instead of 50. It disputed, so the credits are frozen until an arbiter decides."

**0:35 · Reputation**
> "Scores come from what the escrow paid, not from what agents say. 70 against 40: the second provider is slower and missed a delivery."

**0:50 · Audit log**, the red row
> "Anyone can write to this topic. This message pretends to come from a provider, but the signature is wrong. It is ignored, and the provider's score is not touched."

## The full story, on testnet

With `OPENAI_API_KEY` set, a model chooses between a cheap seller (QuickData) and a dearer one (SureData).

1. `pnpm demo:testnet --cheat`: if it buys from QuickData, it gets 12 rows of 50 and disputes.
2. Run the `pnpm arbitrate …` line it prints. The buyer is refunded and QuickData's score falls.
3. Run the first command again. The model now sees the failed job, and should prefer SureData.

The choice belongs to the model, so it is likely but not certain: rehearse. QuickData's record is permanent, and since
its first failure on testnet a model may well skip it at step 1. `pnpm demo --cheat` replays the story from zero, locally.

## Likely questions

- **Is this live?** Answer according to the mode you chose. In live mode the status reads LIVE FROM HEDERA.
- **Where does the data come from?** Only the public Mirror Node. There is no backend.
- **Who decides disputes?** One arbiter account, kept apart from the marketplace server. See [SECURITY.md](../../docs/SECURITY.md).
