/** Random sequences of calls by everyone, at random times. Whatever happens, no credit is created, lost or misdirected. */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time, loadFixture } = require('@nomicfoundation/hardhat-network-helpers');

// Deterministic, so a failure can be replayed.
function random(seed) {
  let s = seed;
  return (n) => ((s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0) % n);
}

describe('AgentEscrow invariants', () => {
  async function deploy() {
    const [arbiter, ...rest] = (await ethers.getSigners()).slice(0, 5);
    const token = await ethers.deployContract('MockToken');
    const escrow = await ethers.deployContract('AgentEscrow', [await token.getAddress(), arbiter.address]);
    for (const p of rest) {
      await token.mint(p.address, 1000);
      await token.connect(p).approve(await escrow.getAddress(), 1_000_000);
    }
    return { arbiter, people: rest, token, escrow };
  }

  for (const seed of [1, 2, 3, 4]) {
    it(`holds over 250 random calls (seed ${seed})`, async function () {
      this.timeout(60_000);
      const { arbiter, people, token, escrow } = await loadFixture(deploy);
      const rnd = random(seed);
      const pick = (list) => list[rnd(list.length)];
      const ids = Array.from({ length: 5 }, (_, i) => ethers.id(`job${i}`));
      const settled = new Map();
      let succeeded = 0;

      for (let step = 0; step < 250; step += 1) {
        const actor = pick([...people, arbiter]);
        const [consumer, id, c] = [pick(people), pick(ids), escrow.connect(actor)];
        const now = await time.latest();
        const call = pick([
          () => c.fund(id, pick(people).address, 1 + rnd(50), now + 5 + rnd(300), 1 + rnd(200)),
          () => c.fund(id, pick(people).address, 1 + rnd(50), now + 5 + rnd(300), 1 + rnd(200)),
          () => c.deliver(consumer.address, id, ethers.id('r')),
          () => c.deliver(consumer.address, id, ethers.id('r')),
          () => c.accept(id),
          () => c.claim(consumer.address, id),
          () => c.dispute(id, ethers.id('why')),
          () => c.resolve(consumer.address, id, rnd(2) === 0),
          () => c.refund(id),
          async () => time.increase(rnd(20) === 0 ? 8 * 86_400 : 1 + rnd(150)),
        ]);
        await call().then(() => (succeeded += 1), (e) => expect(e.message).to.match(/reverted/));

        let open = 0n;
        for (const p of people) {
          for (const jobId of ids) {
            const job = await escrow.jobs(p.address, jobId);
            if ([1n, 2n, 5n].includes(job.status)) open += job.amount;
            const key = p.address + jobId;
            if (settled.has(key)) expect(job.status, 'a settled job changed').to.equal(settled.get(key));
            if ([3n, 4n].includes(job.status)) settled.set(key, job.status);
          }
        }
        expect(await token.balanceOf(await escrow.getAddress()), 'escrow holds exactly the open jobs').to.equal(open);
        let total = open;
        for (const p of [...people, arbiter]) total += await token.balanceOf(p.address);
        expect(total, 'no credit created or lost').to.equal(4000n);
      }
      expect(await token.balanceOf(arbiter.address), 'the arbiter never gains').to.equal(0n);
      expect(succeeded).to.be.greaterThan(40);
      expect(settled.size).to.be.greaterThan(3);
    });
  }
});
