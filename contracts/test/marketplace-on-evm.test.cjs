/** The whole testnet path (engine → x402 → SdkHederaClient → AgentEscrow → events → reputation). */
const { expect } = require('chai');
const { time } = require('@nomicfoundation/hardhat-network-helpers');
const { hederaOnEvm, ESCROW_ID, TOKEN_ID, TOPIC_ID, ARBITER_ID } = require('./hedera-on-evm.cjs');

describe('SdkHederaClient against the real contract', () => {
  let net, H, M, P, R, K, hedera, engine, reputation;

  before(async () => {
    [H, M, P, R, K] = await Promise.all(['hedera-core', 'mcp-server', 'protocol', 'reputation', 'agent-kit'].map((p) => import(`@agent-market/${p}`)));
  });

  beforeEach(async () => {
    net = await hederaOnEvm();
    const { PrivateKey } = net.sdk;
    const key = () => PrivateKey.generateECDSA();
    const [operator, provider, arbiter] = [key(), key(), key()];
    net.publicKeys.set('0.0.800', provider.publicKey).set(ARBITER_ID, arbiter.publicKey);
    hedera = new H.SdkHederaClient('0.0.2', operator.toStringDer(), {
      ...net.state,
      keys: { '0.0.800': provider.toStringDer(), [ARBITER_ID]: arbiter.toStringDer() },
    });
    // The EVM has its own clock.
    let offset = 0;
    net.sync = async () => (offset = (await time.latest()) * 1000 - Date.now());
    await net.sync();
    const now = (net.now = () => Date.now() + offset);
    reputation = new R.ReputationEngine({
      now,
      source: {
        topicEntries: async () => net.topic,
        escrowEvents: async () => (await net.logs()).map(R.decodeEscrowLog).filter(Boolean),
        verifySignature: (m) => hedera.verifyMessage(m),
      },
    });
    engine = new M.MarketplaceEngine({
      hedera,
      payment: new M.X402PaymentGateway(hedera, hedera),
      topicId: TOPIC_ID,
      tokenId: TOKEN_ID,
      reputation,
      now,
      signatureTimeoutMs: 5000,
    });
    engine.bindAccount('seller', '0.0.800');
    engine.connectProvider(
      { providerId: 'seller', name: 'S', capabilities: ['dataset'], basePrice: 25, tokenId: TOKEN_ID },
      { quote: async () => ({ price: 25 }), deliver: async () => ({ data: 'id\n1', mimeType: 'text/csv' }) },
    );
  });
  afterEach(() => {
    hedera.close();
    net.restore();
  });

  const buy = async (agentId) => {
    const { jobId } = await engine.requestService({ consumerAgentId: agentId, providerId: 'seller', capability: 'dataset', spec: {} });
    const me = { consumerAgentId: agentId, jobId };
    await engine.payForJob(me);
    return { me, ref: { jobId, consumerId: engine.identity(agentId).accountId, providerId: '0.0.800' } };
  };

  it('completes a job, and the reader agrees with every byte', async () => {
    await engine.registerAgent({ agentId: 'buyer', initialGrant: 100 });
    const { me, ref } = await buy('buyer');
    const held = await hedera.getJob(ref);
    expect(held).to.include({ status: 'Held', provider: '0.0.800', amount: 25, reviewWindow: 600, resultHash: '' });
    expect(await net.balance(ref.consumerId)).to.equal(75);

    const delivery = await engine.getDelivery(me);
    expect(await hedera.getJob(ref)).to.include({ status: 'Delivered', resultHash: P.sha256Hex(delivery.data) });
    await engine.confirmDelivery({ ...me, accept: true });
    expect(await net.balance('0.0.800')).to.equal(25);

    const report = await reputation.compute();
    expect(report.anomalies).to.deep.equal([]);
    expect(report.jobs[0]).to.include({ outcome: 'completed', escrow: 'Released' });
    expect(report.providers[0]).to.include({ completed: 1, volume: 25 });
  });

  it('dispute and arbitration, both ways', async () => {
    await engine.registerAgent({ agentId: 'buyer', initialGrant: 100 });
    for (const [payProvider, outcome] of [[true, 'completed'], [false, 'refunded']]) {
      const { me, ref } = await buy('buyer');
      await engine.getDelivery(me);
      await engine.confirmDelivery({ ...me, accept: false, reason: 'bad' });
      await hedera.resolveJob(ref, payProvider);
      const job = (await reputation.compute()).jobs.find((j) => j.jobId === ref.jobId);
      expect(job.outcome).to.equal(outcome);
    }
    expect(await net.balance('0.0.800')).to.equal(25);
  });

  it('claim after silence, refund after no delivery', async () => {
    await engine.registerAgent({ agentId: 'buyer', initialGrant: 100 });
    const silent = await buy('buyer');
    await engine.getDelivery(silent.me);
    const undelivered = await buy('buyer');
    await time.increase(700);
    await net.sync();
    expect(await engine.settleDue()).to.equal(1);
    await engine.refundJob(undelivered.me);
    expect(await net.balance('0.0.800')).to.equal(25);
    expect(await net.balance(silent.ref.consumerId)).to.equal(75);
  });

  it('an agent with its own key buys, while the server never holds that key', async () => {
    const signer = new H.LocalSigner({ escrowId: ESCROW_ID, tokenId: TOKEN_ID, maxSpend: 30, now: net.now });
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const [a, b] = InMemoryTransport.createLinkedPair();
    await M.createMcpServer({ engine }).connect(b);
    const raw = new Client({ name: 't', version: '1' });
    await raw.connect(a);
    const mcp = K.withSigner(raw, signer.sign);
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      if (r.isError) throw new Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const me = await call('register_agent', { agentId: 'sovereign', publicKey: signer.publicKey });
    expect(me.custody).to.equal('agent');
    expect(Object.keys(hedera.exportState().keys)).to.not.include(me.accountId);

    const order = { providerId: 'seller', capability: 'dataset', spec: { rows: 1 } };
    const { jobId } = await call('request_service', order);
    await call('pay_for_job', { jobId });
    await call('get_delivery', { jobId });
    expect(await call('confirm_delivery', { jobId, accept: true })).to.deep.equal({ status: 'released' });
    expect(await net.balance('0.0.800')).to.equal(25);
    expect((await reputation.compute()).anomalies).to.deep.equal([]);

    const second = await call('request_service', order);
    let refused;
    await call('pay_for_job', { jobId: second.jobId }).catch((e) => (refused = e.message));
    expect(refused).to.match(/refused to sign: 25 credits would exceed the budget \(5 left\)/);
    expect(await net.balance(me.accountId)).to.equal(975);
  });
});
