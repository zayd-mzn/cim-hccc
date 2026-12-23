const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const Status = { None: 0n, Held: 1n, Delivered: 2n, Released: 3n, Refunded: 4n, Disputed: 5n };
const REVIEW = 600;
const DAY = 86_400;

describe('AgentEscrow', () => {
  const jobId = ethers.id('job-1');
  const hash = ethers.id('result');
  const reason = ethers.id('garbage data');
  let token, escrow, arbiter, consumer, provider, other, deadline;

  beforeEach(async () => {
    [arbiter, consumer, provider, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory('MockToken')).deploy();
    escrow = await (await ethers.getContractFactory('AgentEscrow')).deploy(await token.getAddress(), arbiter.address);
    for (const s of [consumer, other]) {
      await token.mint(s.address, 1000);
      await token.connect(s).approve(await escrow.getAddress(), 1000);
    }
    deadline = (await time.latest()) + 3600;
  });

  const fund = (amount = 100) => escrow.connect(consumer).fund(jobId, provider.address, amount, deadline, REVIEW);
  const deliver = () => escrow.connect(provider).deliver(consumer.address, jobId, hash);
  const status = async () => (await escrow.jobs(consumer.address, jobId)).status;
  const balance = (a) => token.balanceOf(a.address ?? a);
  const held = async () => token.balanceOf(await escrow.getAddress());

  it('holds funds on fund()', async () => {
    await expect(fund()).to.emit(escrow, 'JobFunded').withArgs(jobId, consumer.address, provider.address, 100, deadline);
    expect(await held()).to.equal(100);
    expect(await balance(consumer)).to.equal(900);
    expect(await status()).to.equal(Status.Held);
  });

  it('a delivery hash alone does not pay the provider', async () => {
    await fund();
    await expect(deliver()).to.emit(escrow, 'JobDelivered');
    expect(await status()).to.equal(Status.Delivered);
    expect(await balance(provider)).to.equal(0);
    expect(await held()).to.equal(100);
  });

  it('releases when the consumer accepts', async () => {
    await fund();
    await deliver();
    await expect(escrow.connect(consumer).accept(jobId))
      .to.emit(escrow, 'JobReleased').withArgs(jobId, consumer.address, provider.address, 100);
    expect(await balance(provider)).to.equal(100);
    expect(await held()).to.equal(0);
  });

  it('lets the provider claim only after a silent review window', async () => {
    await fund();
    await deliver();
    await expect(escrow.connect(provider).claim(consumer.address, jobId)).to.be.revertedWith('review not over');
    await time.increase(REVIEW + 1);
    await expect(escrow.connect(other).claim(consumer.address, jobId)).to.be.revertedWith('only provider');
    await escrow.connect(provider).claim(consumer.address, jobId);
    expect(await balance(provider)).to.equal(100);
  });

  it('only the named provider can deliver, and only until the deadline', async () => {
    await fund();
    await expect(escrow.connect(other).deliver(consumer.address, jobId, hash)).to.be.revertedWith('only provider');
    await expect(escrow.connect(provider).deliver(consumer.address, jobId, ethers.ZeroHash)).to.be.revertedWith('empty hash');
    await time.increaseTo(deadline + 1);
    await expect(deliver()).to.be.revertedWith('deadline passed');
  });

  it('refunds only after the deadline, only the funding consumer', async () => {
    await fund();
    await expect(escrow.connect(consumer).refund(jobId)).to.be.revertedWith('deadline not passed');
    await time.increaseTo(deadline + 1);
    await expect(escrow.connect(other).refund(jobId)).to.be.revertedWith('not held');
    await expect(escrow.connect(consumer).refund(jobId))
      .to.emit(escrow, 'JobRefunded').withArgs(jobId, consumer.address, provider.address, 100);
    expect(await balance(consumer)).to.equal(1000);
  });

  it('a delivered job cannot be refunded once the deadline passes', async () => {
    await fund();
    await deliver();
    await time.increaseTo(deadline + 1);
    await expect(escrow.connect(consumer).refund(jobId)).to.be.revertedWith('not held');
  });

  describe('disputes', () => {
    beforeEach(async () => { await fund(); await deliver(); });

    it('freeze the funds until the arbiter pays the provider', async () => {
      await expect(escrow.connect(consumer).dispute(jobId, reason))
        .to.emit(escrow, 'JobDisputed').withArgs(jobId, consumer.address, provider.address, 100, reason);
      await time.increase(REVIEW + 1);
      await expect(escrow.connect(provider).claim(consumer.address, jobId)).to.be.revertedWith('not delivered');
      await expect(escrow.connect(consumer).refund(jobId)).to.be.revertedWith('arbitration not over');
      await expect(escrow.connect(other).resolve(consumer.address, jobId, true)).to.be.revertedWith('only arbiter');
      await escrow.connect(arbiter).resolve(consumer.address, jobId, true);
      expect(await balance(provider)).to.equal(100);
    });

    it('can be resolved for the consumer', async () => {
      await escrow.connect(consumer).dispute(jobId, reason);
      await escrow.connect(arbiter).resolve(consumer.address, jobId, false);
      expect(await balance(consumer)).to.equal(1000);
      expect(await status()).to.equal(Status.Refunded);
    });

    it('fall back to the consumer if the arbiter never answers', async () => {
      await escrow.connect(consumer).dispute(jobId, reason);
      await time.increase(7 * DAY + 1);
      await escrow.connect(consumer).refund(jobId);
      expect(await balance(consumer)).to.equal(1000);
    });

    it('must be raised inside the review window', async () => {
      await time.increase(REVIEW + 1);
      await expect(escrow.connect(consumer).dispute(jobId, reason)).to.be.revertedWith('review over');
    });

    it('the arbiter has no power over undisputed jobs', async () => {
      await expect(escrow.connect(arbiter).resolve(consumer.address, jobId, false)).to.be.revertedWith('not disputed');
    });
  });

  it('nobody can squat a consumer\'s job slot', async () => {
    await escrow.connect(other).fund(jobId, provider.address, 1, deadline, REVIEW);
    await fund();
    expect((await escrow.jobs(consumer.address, jobId)).amount).to.equal(100);
    // The squatter's delivery and settlement stay in their own slot.
    await escrow.connect(provider).deliver(other.address, jobId, hash);
    expect(await status()).to.equal(Status.Held);
  });

  it('pays out exactly once', async () => {
    await fund();
    await deliver();
    await escrow.connect(consumer).accept(jobId);
    await time.increaseTo(deadline + DAY);
    await expect(escrow.connect(consumer).accept(jobId)).to.be.revertedWith('not delivered');
    await expect(escrow.connect(provider).claim(consumer.address, jobId)).to.be.revertedWith('not delivered');
    await expect(escrow.connect(consumer).refund(jobId)).to.be.revertedWith('not held');
    await expect(escrow.connect(consumer).dispute(jobId, reason)).to.be.revertedWith('not delivered');
    await expect(deliver()).to.be.revertedWith('not held');
    await expect(fund()).to.be.revertedWith('job exists');
  });

  it('rejects bad input', async () => {
    const c = escrow.connect(consumer);
    await expect(fund(0)).to.be.revertedWith('amount=0');
    await expect(c.fund(jobId, consumer.address, 1, deadline, REVIEW)).to.be.revertedWith('bad provider');
    await expect(c.fund(jobId, arbiter.address, 1, deadline, REVIEW)).to.be.revertedWith('arbiter is a party');
    await expect(c.fund(jobId, provider.address, 1, 1, REVIEW)).to.be.revertedWith('deadline in past');
    await expect(c.fund(jobId, provider.address, 1, deadline, 0)).to.be.revertedWith('bad review window');
    await expect(c.fund(jobId, provider.address, 1, deadline, 31 * DAY)).to.be.revertedWith('bad review window');
    await expect(fund(5000)).to.be.reverted;
    expect(await status()).to.equal(Status.None);
  });

  it('refuses a zero token or arbiter', async () => {
    const F = await ethers.getContractFactory('AgentEscrow');
    await expect(F.deploy(ethers.ZeroAddress, arbiter.address)).to.be.revertedWith('zero address');
    await expect(F.deploy(await token.getAddress(), ethers.ZeroAddress)).to.be.revertedWith('zero address');
  });
});
