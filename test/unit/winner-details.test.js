const assert = require("node:assert/strict");
const axios = require("axios");
const { winnerDetails } = require("../../src/services/WinnerDetailsService");

const winners = Array.from({ length: 52 }, (_, i) => ({
  userId: i + 1,
  placement: i + 1,
  handle: `member${i + 1}`,
}));
const challenge = {
  id: "a-challenge",
  status: "COMPLETED",
  type: "Marathon Match",
  track: "Data Science",
  winners,
  prizeSets: [{ type: "PLACEMENT", prizes: [{ type: "USD", value: 500 }] }],
};
const viewer = "Bearer test-viewer";
const originalGet = axios.get;

describe("published winner details", () => {
  afterEach(() => {
    axios.get = originalGet;
  });

  it("loads 52 public winner profiles in one request and omits review data", async () => {
    let calls = 0;
    axios.get = async (url, options) => {
      calls++;
      assert.ok(url.endsWith("/members"));
      assert.equal(options.headers, undefined);
      const ids = JSON.parse(options.params.userIds);
      assert.equal(ids.length, 52);
      return {
        data: [
          {
            userId: 1,
            handle: "current",
            photoURL: "https://example.org/avatar",
            maxRating: { rating: 1800 },
            stats: [{ DATA_SCIENCE: { wins: 0 }, wins: 52 }],
            email: "private@example.org",
          },
        ],
      };
    };
    const response = await winnerDetails(challenge);
    assert.equal(calls, 1);
    assert.equal(response.showFinalScores, false);
    assert.equal(response.winners.length, 52);
    assert.deepEqual(JSON.parse(JSON.stringify(response.winners[0])), {
      userId: "1",
      handle: "current",
      placement: 1,
      photoURL: "https://example.org/avatar",
      rating: 1800,
      wins: 0,
      prize: { type: "USD", value: 500 },
    });
    assert.equal(response.winners[1].handle, "member2");
  });

  it("reads authorized pages and resolves full-precision scores only for the matching winner", async () => {
    const calls = [];
    axios.get = async (url, options) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith("/members")) return { data: [] };
      assert.equal(options.headers.Authorization, viewer);
      if (path.includes("ai-review")) return { data: { mode: "AI_ONLY" } };
      assert.equal(options.params.challengeId, challenge.id);
      if (path.endsWith("projectResult"))
        return {
          data: {
            data: [
              { userId: "1", placement: 1, submissionId: "s1", finalScore: 0 },
              { userId: "2", placement: 2, submissionId: "old", finalScore: 0 },
              { userId: "3", placement: 1, finalScore: 100 },
            ],
          },
        };
      if (path.endsWith("submissions"))
        return {
          data: {
            data: [
              { memberId: "1", id: "s1", finalScore: 80.987654321 },
              { memberId: "2", id: "different", finalScore: 10 },
            ],
          },
        };
      const row =
        options.params.page === 1
          ? { submitterId: "99", isFinal: true, aggregateScore: 100 }
          : { submitterId: "2", isFinal: true, aggregateScore: 93.25 };
      return { data: { data: [row], meta: { totalPages: 2 } } };
    };
    const result = await winnerDetails(challenge, viewer);
    assert.equal(calls.length, 6);
    assert.equal(result.showFinalScores, true);
    assert.deepEqual(
      result.winners.slice(0, 3).map((w) => w.finalScore),
      [80.987654321, 93.25, undefined],
    );
  });

  it("skips score reads during open Marathon submissions and keeps missing profiles optional", async () => {
    const calls = [];
    axios.get = async (url) => {
      calls.push(url);
      throw Object.assign(new Error(), { response: { status: 403 } });
    };
    const result = await winnerDetails(
      { ...challenge, phases: [{ name: "Submission", isOpen: true }] },
      viewer,
    );
    assert.equal(result.showFinalScores, false);
    assert.equal(result.winners.length, 52);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].endsWith("/members"));
  });

  it("keeps unfinished system tests hidden and accepts settled failed zero scores", async () => {
    axios.get = async (url) => {
      if (url.endsWith("/members")) return { data: [] };
      if (!url.endsWith("reviewSummations")) return { data: { data: [] } };
      return {
        data: {
          data: [
            {
              memberId: "1",
              isFinal: true,
              aggregateScore: 88,
              metadata: { testStatus: "running" },
            },
            { memberId: "2", isFinal: true, aggregateScore: 0, metadata: { testStatus: "failed" } },
          ],
        },
      };
    };
    const result = await winnerDetails(challenge, viewer);
    assert.equal(result.winners[0].finalScore, undefined);
    assert.equal(result.winners[1].finalScore, 0);
  });
});

describe("winner details route", () => {
  const id = "dc48ea71-f38e-4b92-9875-9b8ac290aca7";
  let queries, previousFind, previousAccess, controller, helper, prisma;
  async function request(authUser) {
    let body;
    await controller.getWinnerDetails(
      { authUser, params: { challengeId: id }, headers: { authorization: viewer } },
      {
        set: (field, value) =>
          assert.deepEqual([field, value], ["Cache-Control", "private, no-store"]),
        send: (result) => {
          body = result;
        },
      },
    );
    return body;
  }
  before(() => {
    require("../../app-bootstrap");
    helper = require("../../src/common/helper");
    prisma = require("../../src/common/prisma").getClient();
    controller = require("../../src/controllers/ChallengeController");
    previousFind = prisma.challenge.findUnique;
    previousAccess = helper.ensureUserCanViewChallenge;
  });
  beforeEach(() => {
    queries = [];
    axios.get = async (url) => {
      queries.push(url);
      return { data: [] };
    };
  });
  afterEach(() => {
    prisma.challenge.findUnique = previousFind;
    helper.ensureUserCanViewChallenge = previousAccess;
    axios.get = originalGet;
  });

  it("checks challenge access before performing any winner enrichment", async () => {
    prisma.challenge.findUnique = async () => challenge;
    helper.ensureUserCanViewChallenge = async (user, resource) => {
      assert.equal(user.userId, "7");
      assert.equal(resource, challenge);
      throw new Error("challenge access denied");
    };
    await assert.rejects(request({ userId: "7" }), /challenge access denied/);
    assert.deepEqual(queries, []);
  });

  it("only selects placement winners and withholds them before completion", async () => {
    let checked = false;
    prisma.challenge.findUnique = async (query) => {
      assert.equal(query.where.id, id);
      assert.equal(query.select.winners.where.type, "PLACEMENT");
      return { ...challenge, status: "ACTIVE" };
    };
    helper.ensureUserCanViewChallenge = async () => {
      checked = true;
    };
    assert.deepEqual(await request(undefined), {
      status: "ACTIVE",
      track: "Data Science",
      showFinalScores: false,
      winners: [],
    });
    assert.equal(checked, true);
    assert.deepEqual(queries, []);
  });

  it("returns not found for a missing challenge", async () => {
    prisma.challenge.findUnique = async () => null;
    await assert.rejects(request(undefined), /not found/);
    assert.deepEqual(queries, []);
  });
});
