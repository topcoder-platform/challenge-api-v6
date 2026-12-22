/*
 * Unit tests for the short-TTL outbound lookup caches.
 */
require("../../app-bootstrap");

const chai = require("chai");
const axios = require("axios");
const config = require("config");
const m2mHelper = require("../../src/common/m2m-helper");
const helper = require("../../src/common/helper");
const projectHelper = require("../../src/common/project-helper");
const { createLookupCache } = require("../../src/common/lookup-cache");

const { expect } = chai;

describe("lookup cache", () => {
  describe("createLookupCache", () => {
    it("caches successful results and returns private copies", async () => {
      const cache = createLookupCache({ name: "t1", ttlSeconds: 60, maxKeys: 10 });
      let calls = 0;
      const loader = async () => {
        calls += 1;
        return { members: [{ userId: 1 }] };
      };

      const first = await cache.getOrLoad("k", loader);
      first.members.push({ userId: 2 });
      const second = await cache.getOrLoad("k", loader);

      expect(calls).to.equal(1);
      expect(second).to.deep.equal({ members: [{ userId: 1 }] });
    });

    it("does not cache rejected loads", async () => {
      const cache = createLookupCache({ name: "t2", ttlSeconds: 60 });
      let calls = 0;
      const failing = async () => {
        calls += 1;
        throw new Error("boom");
      };

      let error;
      try {
        await cache.getOrLoad("k", failing);
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal("boom");

      const value = await cache.getOrLoad("k", async () => {
        calls += 1;
        return "ok";
      });
      expect(value).to.equal("ok");
      expect(calls).to.equal(2);
    });

    it("shares one in-flight load between concurrent callers", async () => {
      const cache = createLookupCache({ name: "t3", ttlSeconds: 60 });
      let calls = 0;
      const loader = () =>
        new Promise((resolve) => {
          calls += 1;
          setTimeout(() => resolve({ id: "x" }), 10);
        });

      const [a, b] = await Promise.all([cache.getOrLoad("k", loader), cache.getOrLoad("k", loader)]);

      expect(calls).to.equal(1);
      expect(a).to.deep.equal({ id: "x" });
      expect(b).to.deep.equal({ id: "x" });
      expect(a).to.not.equal(b);
    });

    it("does not store an in-flight result after the key was invalidated", async () => {
      const cache = createLookupCache({ name: "t4", ttlSeconds: 60 });
      let calls = 0;
      const loader = () =>
        new Promise((resolve) => {
          calls += 1;
          setTimeout(() => resolve(calls), 10);
        });

      const pending = cache.getOrLoad("k", loader);
      cache.del("k");
      expect(await pending).to.equal(1);
      expect(await cache.getOrLoad("k", loader)).to.equal(2);
    });

    it("is disabled when the TTL is 0", async () => {
      const cache = createLookupCache({ name: "t5", ttlSeconds: 0 });
      let calls = 0;
      const loader = async () => {
        calls += 1;
        return calls;
      };

      await cache.getOrLoad("k", loader);
      await cache.getOrLoad("k", loader);

      expect(cache.isEnabled()).to.equal(false);
      expect(calls).to.equal(2);
    });

    it("stops adding entries once maxKeys is reached", async () => {
      const cache = createLookupCache({ name: "t6", ttlSeconds: 60, maxKeys: 1 });
      let calls = 0;
      const loader = async () => {
        calls += 1;
        return calls;
      };

      await cache.getOrLoad("a", loader);
      await cache.getOrLoad("b", loader);
      await cache.getOrLoad("b", loader);

      expect(cache.keys()).to.deep.equal(["a"]);
      expect(calls).to.equal(3);
    });
  });

  describe("helper lookups", () => {
    let originalAxiosGet;
    let originalGetM2MToken;

    beforeEach(() => {
      helper.flushLookupCaches();
      originalAxiosGet = axios.get;
      originalGetM2MToken = m2mHelper.getM2MToken;
      m2mHelper.getM2MToken = async () => "test-token";
    });

    afterEach(() => {
      axios.get = originalAxiosGet;
      m2mHelper.getM2MToken = originalGetM2MToken;
      helper.flushLookupCaches();
    });

    it("caches member groups per user id", async () => {
      const requested = [];
      axios.get = async (url) => {
        requested.push(url);
        const userId = url.split("/").pop();
        return { status: 200, headers: {}, data: [{ id: `group-of-${userId}` }] };
      };

      expect(await helper.getCompleteUserGroupTreeIds("1")).to.deep.equal(["group-of-1"]);
      expect(await helper.getCompleteUserGroupTreeIds("1")).to.deep.equal(["group-of-1"]);
      expect(await helper.getCompleteUserGroupTreeIds("2")).to.deep.equal(["group-of-2"]);

      expect(requested).to.deep.equal([
        `${config.GROUPS_API_URL}/memberGroups/1`,
        `${config.GROUPS_API_URL}/memberGroups/2`,
      ]);
    });

    it("caches resource roles but not failures", async () => {
      let calls = 0;
      axios.get = async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("unavailable"), { response: { status: 503 } });
        }
        return { status: 200, data: [{ id: "role-1", fullWriteAccess: true }] };
      };

      let error;
      try {
        await helper.getResourceRoles();
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal("unavailable");

      expect(await helper.getResourceRoles()).to.deep.equal([
        { id: "role-1", fullWriteAccess: true },
      ]);
      expect(await helper.getResourceRoles()).to.deep.equal([
        { id: "role-1", fullWriteAccess: true },
      ]);
      expect(calls).to.equal(2);
    });

    it("only requests standardized skills missing from the cache", async () => {
      const requested = [];
      axios.get = async (url) => {
        requested.push(url);
        const ids = new URL(url).searchParams.getAll("skillId");
        return {
          status: 200,
          data: ids.filter((id) => id !== "unknown").map((id) => ({ id, name: `name-${id}` })),
        };
      };

      const first = await helper.getStandSkills(["a", "b"]);
      const second = await helper.getStandSkills(["b", "c", "unknown"]);

      expect(first.map((skill) => skill.id).sort()).to.deep.equal(["a", "b"]);
      expect(second.map((skill) => skill.id).sort()).to.deep.equal(["b", "c"]);
      expect(requested.map((url) => new URL(url).searchParams.getAll("skillId"))).to.deep.equal([
        ["a", "b"],
        ["c", "unknown"],
      ]);
    });

    it("reuses a cached project but checks membership for every caller", async () => {
      let calls = 0;
      axios.get = async () => {
        calls += 1;
        return { status: 200, data: { id: 100, members: [{ userId: 1, role: "manager" }] } };
      };
      const member = { userId: 1, handle: "member", roles: [] };
      const outsider = { userId: 2, handle: "outsider", roles: [] };

      const project = await projectHelper.getProject(100, member);
      expect(project.members).to.have.length(1);

      let error;
      try {
        await projectHelper.getProject(100, outsider);
      } catch (e) {
        error = e;
      }
      expect(error.name).to.equal("ForbiddenError");
      expect(await helper.userHasProjectManagerAccess(100, member)).to.equal(true);
      expect(await helper.userHasProjectManagerAccess(100, outsider)).to.equal(false);
      expect(calls).to.equal(1);

      await projectHelper.getProject(100, member, { skipCache: true });
      expect(calls).to.equal(2);
    });

    it("re-checks a cached non-membership against a fresh project when asked", async () => {
      let members = [{ userId: 1, role: "manager" }];
      let calls = 0;
      axios.get = async () => {
        calls += 1;
        return { status: 200, data: { id: 200, members } };
      };
      const newMember = { userId: 3, handle: "new-member", roles: [] };

      await projectHelper.getProject(200, { isMachine: true });
      members = [...members, { userId: 3, role: "copilot" }];

      let error;
      try {
        await projectHelper.getProject(200, newMember);
      } catch (e) {
        error = e;
      }
      expect(error.name).to.equal("ForbiddenError");
      expect(calls).to.equal(1);

      const project = await projectHelper.getProject(200, newMember, { refreshOnDeny: true });
      expect(project.members).to.have.length(2);
      expect(calls).to.equal(2);
    });

    it("maps a missing project to BadRequestError without caching it", async () => {
      let calls = 0;
      axios.get = async () => {
        calls += 1;
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
      };

      for (let i = 0; i < 2; i += 1) {
        let error;
        try {
          await projectHelper.getProject(404, { isMachine: true });
        } catch (e) {
          error = e;
        }
        expect(error.name).to.equal("BadRequestError");
      }
      expect(calls).to.equal(2);
    });

    it("validates terms concurrently and reports the first failing term in order", async () => {
      axios.get = async (url) => {
        const id = url.split("/").pop();
        if (id === "t2") {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw Object.assign(new Error("missing"), { response: { status: 404 } });
        }
        if (id === "t3") {
          throw Object.assign(new Error("missing"), { response: { status: 404 } });
        }
        return { status: 200, data: { id } };
      };

      const ok = await helper.validateChallengeTerms([
        { id: "t1", roleId: "r" },
        { id: "t4", roleId: "r" },
      ]);
      expect(ok).to.deep.equal([
        { id: "t1", roleId: "r" },
        { id: "t4", roleId: "r" },
      ]);

      let error;
      try {
        await helper.validateChallengeTerms([
          { id: "t1", roleId: "r" },
          { id: "t2", roleId: "r" },
          { id: "t3", roleId: "r" },
        ]);
      } catch (e) {
        error = e;
      }
      expect(error.name).to.equal("BadRequestError");
      expect(error.message).to.equal("Terms of use identified by the id t2 does not exist");
    });
  });

  describe("concurrent view checks", () => {
    it("reports the group error before the task error, as the sequential checks did", async () => {
      let error;
      try {
        await helper.ensureUserCanViewChallenge(
          undefined,
          {
            id: "challenge-id",
            groups: ["private-group"],
            taskIsTask: true,
            taskIsAssigned: true,
            taskMemberId: "123",
          },
          { skipWhitelistCheck: true },
        );
      } catch (e) {
        error = e;
      }
      expect(error.name).to.equal("ForbiddenError");
      expect(error.message).to.contain("You don't have access to this group");
    });
  });

  describe("resolveAllInOrder", () => {
    it("throws the error of the earliest failing promise by position", async () => {
      const late = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("first")), 20));
      const early = Promise.reject(new Error("second"));

      let error;
      try {
        await helper.resolveAllInOrder([Promise.resolve(1), late, early]);
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal("first");
      expect(await helper.resolveAllInOrder([1, Promise.resolve(2), undefined])).to.deep.equal([
        1,
        2,
        undefined,
      ]);
    });
  });
});
