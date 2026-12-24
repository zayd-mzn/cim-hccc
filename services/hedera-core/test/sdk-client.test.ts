import { describe, expect, it } from 'vitest';
import { PrivateKey } from '@hiero-ledger/sdk';
import { SdkHederaClient } from '../src/sdk-client.js';


// Offline: signing/verification needs no network, only custodied keys.
describe('SdkHederaClient signing (offline)', () => {
  const op = PrivateKey.generateECDSA();
  const agent = PrivateKey.generateECDSA();
  const h = new SdkHederaClient('0.0.1', op.toStringDer(), {
    keys: { '0.0.2': agent.toStringDer() },
  });

  const base = {
    type: 'request', jobId: '00000000-0000-4000-8000-000000000000',
    fromAgent: '0.0.2', toAgent: '0.0.3', timestamp: new Date().toISOString(),
    payload: { capability: 'dataset', spec: {} }, signature: '',
  } as never;

  it('signs and verifies, and detects tampering', async () => {
    const sig = await h.signMessage('0.0.2', base);
    const signed = { ...(base as object), signature: sig } as never;
    expect(await h.verifyMessage(signed)).toBe(true);
    const tampered = { ...(signed as object), jobId: 'x' } as never;
    expect(await h.verifyMessage(tampered)).toBe(false);
    h.close();
  });
});

describe('SdkHederaClient guards (offline)', () => {
  const op = PrivateKey.generateECDSA().toStringDer();
  const ref = { jobId: 'j', consumerId: '0.0.2', providerId: '0.0.3' };

  it('refuses to talk to a v1 escrow contract instead of sending a mismatched call', async () => {
    const h = new SdkHederaClient('0.0.1', op, { tokenId: '0.0.9', escrow: { contractId: '0.0.5' }, keys: {} });
    await expect(h.getJob(ref)).rejects.toThrow(/v1.*deploy:escrow/);
    h.close();
  });

  it('refuses fractional credits before any transaction', async () => {
    const h = new SdkHederaClient('0.0.1', op, { tokenId: '0.0.9', escrow: { contractId: '0.0.5', version: 2 }, keys: {} });
    await expect(h.fundJob({ ...ref, amount: 15.5, deadline: 1, reviewWindow: 1 })).rejects.toThrow(/whole number/);
    h.close();
  });
});
