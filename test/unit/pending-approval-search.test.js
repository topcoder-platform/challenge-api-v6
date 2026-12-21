if (!process.env.REVIEW_DB_URL && process.env.DATABASE_URL) {
  process.env.REVIEW_DB_URL = process.env.DATABASE_URL;
}

require("../../app-bootstrap");
const chai = require("chai");
const service = require("../../src/services/ChallengeService");
const helper = require("../../src/common/helper");

const should = chai.should();

describe("pending approval challenge search access unit tests", () => {
  const getPendingApprovalSearchProjectIds =
    service.__testables.getPendingApprovalSearchProjectIds;
  const originalUserHasProjectManagerAccess = helper.userHasProjectManagerAccess;
  const normalUser = { userId: "40000001", handle: "normal-user", roles: ["Topcoder User"] };
  let checkedProjectIds;

  beforeEach(() => {
    checkedProjectIds = [];
    helper.userHasProjectManagerAccess = async (projectId) => {
      checkedProjectIds.push(projectId);
      return projectId === 1001 || projectId === 1003;
    };
  });

  afterEach(() => {
    helper.userHasProjectManagerAccess = originalUserHasProjectManagerAccess;
  });

  it("does not restrict searches that are not for pending approval challenges", async () => {
    should.equal(await getPendingApprovalSearchProjectIds(normalUser, {}), null);
    should.equal(
      await getPendingApprovalSearchProjectIds(normalUser, { approvalStatus: "APPROVED" }),
      null,
    );
    checkedProjectIds.should.deep.equal([]);
  });

  it("does not restrict admin or machine callers", async () => {
    const criteria = { approvalStatus: "PENDING_APPROVAL" };

    should.equal(
      await getPendingApprovalSearchProjectIds(
        { userId: "1", handle: "admin", roles: ["administrator"] },
        criteria,
      ),
      null,
    );
    should.equal(
      await getPendingApprovalSearchProjectIds({ isMachine: true }, criteria),
      null,
    );
    checkedProjectIds.should.deep.equal([]);
  });

  it("returns no projects for anonymous callers", async () => {
    const result = await getPendingApprovalSearchProjectIds(undefined, {
      approvalStatus: "PENDING_APPROVAL",
      projectId: 1001,
    });

    result.should.deep.equal([]);
    checkedProjectIds.should.deep.equal([]);
  });

  it("returns no projects when a normal user does not scope the search", async () => {
    const result = await getPendingApprovalSearchProjectIds(normalUser, {
      approvalStatus: "pending_approval",
    });

    result.should.deep.equal([]);
  });

  it("returns no projects when a normal user manages none of the requested projects", async () => {
    const result = await getPendingApprovalSearchProjectIds(normalUser, {
      approvalStatus: "PENDING_APPROVAL",
      projectId: 1002,
    });

    result.should.deep.equal([]);
    checkedProjectIds.should.deep.equal([1002]);
  });

  it("narrows the requested projects to the ones the user manages", async () => {
    const result = await getPendingApprovalSearchProjectIds(normalUser, {
      approvalStatus: "PENDING_APPROVAL",
      projectId: 1001,
      projectIds: [1001, 1002, 1003],
    });

    result.should.deep.equal([1001, 1003]);
    checkedProjectIds.should.have.members([1001, 1002, 1003]);
  });

  it("returns an empty pending approval list to users who cannot approve budgets", async () => {
    const result = await service.searchChallenges(normalUser, {
      approvalStatus: "PENDING_APPROVAL",
      status: "Draft",
      projectIds: [1002],
    });

    result.should.deep.equal({ total: 0, page: 1, perPage: 20, result: [] });
    checkedProjectIds.should.deep.equal([1002]);
  });
});
