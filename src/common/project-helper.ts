const _ = require("lodash");

const axios = require("axios");
const config = require("config");
const HttpStatus = require("http-status-codes");
const m2mHelper = require("./m2m-helper");
const { hasAdminRole } = require("./role-helper");
const errors = require("./errors");
const logger = require("./logger");
const { createLookupCache } = require("./lookup-cache");

// Raw projects-api `GET /projects/:id?fields=members` responses. They are fetched
// with the M2M token, so they do not depend on the caller; per-user access checks
// are applied on every read.
const projectCache = createLookupCache({
  name: "projectWithMembers",
  ttlSeconds: _.get(config, "LOOKUP_CACHE.PROJECT_TTL", 60),
  maxKeys: _.get(config, "LOOKUP_CACHE.MAX_KEYS", 10000),
});

/**
 * Normalizes billing-account markup to the multiplier format persisted on
 * challenges.
 *
 * Billing-account records use the direct multiplier consumed by challenge,
 * finance, and billing-account ledger math. Values greater than `1` are valid
 * and must not be converted to percentage form.
 *
 * @param {unknown} rawMarkup Markup value returned by Projects API.
 * @returns {number|null} Billing markup multiplier or `null` when the input is empty or invalid.
 */
function normalizeBillingMarkup(rawMarkup) {
  if (_.isNil(rawMarkup) || rawMarkup === "") {
    return null;
  }

  const markup = _.toNumber(rawMarkup);
  if (!Number.isFinite(markup)) {
    return null;
  }

  return markup;
}

/**
 * Normalizes optional billing-account string values returned by upstream APIs.
 *
 * @param {unknown} rawValue String-like value from Projects API or Billing Accounts API.
 * @returns {string|null} Trimmed string or `null` when the value is empty.
 */
function normalizeOptionalString(rawValue) {
  if (_.isNil(rawValue)) {
    return null;
  }

  const normalizedValue = _.toString(rawValue).trim();

  return normalizedValue || null;
}

/**
 * Normalizes optional billing-account boolean values returned by upstream APIs.
 *
 * @param {unknown} rawValue Boolean-like value from Projects API or Billing Accounts API.
 * @returns {boolean|null} Parsed boolean or `null` when the value cannot be resolved.
 */
function normalizeOptionalBoolean(rawValue) {
  if (_.isBoolean(rawValue)) {
    return rawValue;
  }

  if (_.isString(rawValue)) {
    const normalizedValue = rawValue.trim().toLowerCase();

    if (normalizedValue === "true") {
      return true;
    }

    if (normalizedValue === "false") {
      return false;
    }
  }

  return null;
}

/**
 * Normalizes optional billing-account numeric values returned by upstream APIs.
 *
 * @param {unknown} rawValue Number-like value from Billing Accounts API.
 * @returns {number|null} Parsed finite number or `null` when the value is empty.
 */
function normalizeOptionalNumber(rawValue) {
  if (_.isNil(rawValue) || rawValue === "") {
    return null;
  }

  const normalizedValue = _.toNumber(rawValue);

  return Number.isFinite(normalizedValue) ? normalizedValue : null;
}

class ProjectHelper {
  /**
   * Fetch `GET /projects/:id?fields=members` with the M2M token. Successful
   * responses are cached per project id for LOOKUP_CACHE.PROJECT_TTL seconds.
   * Errors propagate unchanged and are not cached.
   *
   * @param {String|Number} projectId the project id
   * @param {Object} [options]
   * @param {Boolean} [options.skipCache] bypass (and refresh) the cached entry
   * @returns {Promise<{ data: object, fromCache: boolean }>} response-like object with the
   * project data; `fromCache` is true when no request was made by this call
   */
  async getProjectWithMembers(projectId, options: any = {}) {
    if (_.get(options, "skipCache") === true) {
      projectCache.del(projectId);
    }
    let fetched = false;
    const data = await projectCache.getOrLoad(projectId, async () => {
      fetched = true;
      const token = await m2mHelper.getM2MToken();
      const url = `${config.PROJECTS_API_URL}/${projectId}`;
      logger.debug(`projectHelper.getProject: GET ${url}`);
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${token}` },
        // projects-api-v6 omits members unless explicitly requested.
        params: { fields: "members" },
      });
      logger.debug(
        `projectHelper.getProject: response status ${res.status} for project ${projectId}`
      );
      return res.data;
    });
    return { data, fromCache: !fetched };
  }

  /**
   * Drop the cached project so the next lookup fetches it again (call after
   * modifying the project).
   * @param {String|Number} projectId the project id
   */
  invalidateProjectCache(projectId) {
    projectCache.del(projectId);
  }

  /**
   * Get Project Details.
   * Requests project members explicitly so caller membership can be validated.
   * The projects-api response may be served from a short-TTL cache; the caller's
   * membership check is always evaluated.
   * @param {String} projectId the project id
   * @param {String} currentUser the user
   * @param {Object} [options]
   * @param {Boolean} [options.skipCache] fetch a fresh copy (use for read-modify-write)
   * @param {Boolean} [options.refreshOnDeny] when a cached copy says the caller is not a
   * member, re-check against a fresh copy before denying (use where a denial fails a
   * write, so a just-added member is not rejected because of the cache)
   *
   * @returns {Promise<object>} the project details
   */
  async getProject(projectId, currentUser, options: any = {}) {
    try {
      const res = await this.getProjectWithMembers(projectId, options);
      if (currentUser.isMachine || hasAdminRole(currentUser)) {
        return res.data;
      }
      if (
        _.get(res, "data.type") === "self-service" &&
        _.includes(config.SELF_SERVICE_WHITELIST_HANDLES, currentUser.handle.toLowerCase())
      ) {
        return res.data;
      }
      if (
        !_.find(
          _.get(res, "data.members", []),
          (m) => _.toString(m.userId) === _.toString(currentUser.userId)
        )
      ) {
        if (res.fromCache && _.get(options, "refreshOnDeny") === true) {
          return await this.getProject(projectId, currentUser, { skipCache: true });
        }
        throw new errors.ForbiddenError(`You don't have access to project with ID: ${projectId}`);
      }
      return res.data;
    } catch (err) {
      logger.debug(
        `projectHelper.getProject: error for project ${projectId} - status ${
          _.get(err, "response.status", "n/a")
        }: ${err.message}`
      );
      if (_.get(err, "response.status") === HttpStatus.NOT_FOUND) {
        throw new errors.BadRequestError(`Project with id: ${projectId} doesn't exist`);
      } else {
        // re-throw other error
        throw err;
      }
    }
  }

  /**
   * Gets the default billing-account metadata for a project.
   *
   * Returns the linked billing-account id and markup for challenge persistence,
   * along with activity/expiry metadata used to validate challenge launches.
   *
   * @param {Number} projectId Project identifier whose default billing account should be fetched.
   * @returns {Promise<object>} Normalized billing-account fields resolved from Projects API.
   */
  async getProjectBillingInformation(projectId) {
    const token = await m2mHelper.getM2MToken();
    const projectUrl = `${config.PROJECTS_API_URL}/${projectId}/billingAccount`;
    logger.debug(`projectHelper.getProjectBillingInformation: GET ${projectUrl}`);
    try {
      const res = await axios.get(projectUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      logger.debug(
        `projectHelper.getProjectBillingInformation: response status ${res.status} for project ${projectId}`
      );
      const active = normalizeOptionalBoolean(_.get(res, "data.active", null));
      const endDate = normalizeOptionalString(_.get(res, "data.endDate", null));

      return {
        billingAccountId: _.get(res, "data.tcBillingAccountId", null),
        markup: normalizeBillingMarkup(_.get(res, "data.markup", null)),
        ...(active !== null ? { active } : {}),
        ...(endDate ? { endDate } : {}),
      };
    } catch (err) {
      const responseCode = _.get(err, "response.status");

      if (responseCode === HttpStatus.NOT_FOUND) {
        return {
          billingAccountId: null,
          markup: null,
        };
      } else {
        logger.debug(
          `projectHelper.getProjectBillingInformation: error for project ${projectId} - status ${
            responseCode || "n/a"
          }: ${err.message}`
        );
        throw err;
      }
    }
  }

  /**
   * Gets detailed billing-account metadata needed for launch validation.
   *
   * The Billing Accounts API is the source of truth for lifecycle status and
   * remaining budget. Challenge launch validation uses this method to block
   * launches for inactive, expired, or depleted billing accounts.
   *
   * @param {string|number} billingAccountId Billing-account identifier to fetch.
   * @returns {Promise<object|null>} Normalized billing-account details, or `null` when not found.
   */
  async getBillingAccountDetails(billingAccountId) {
    const normalizedBillingAccountId = normalizeOptionalString(billingAccountId);

    if (!normalizedBillingAccountId) {
      return null;
    }

    const token = await m2mHelper.getM2MToken();
    const url = `${config.BILLING_ACCOUNTS_API_URL}/${encodeURIComponent(normalizedBillingAccountId)}`;
    logger.debug(`projectHelper.getBillingAccountDetails: GET ${url}`);

    try {
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      logger.debug(
        `projectHelper.getBillingAccountDetails: response status ${res.status} for billingAccountId ${normalizedBillingAccountId}`
      );

      return {
        active: normalizeOptionalBoolean(_.get(res, "data.active", null)),
        billingAccountId:
          normalizeOptionalString(_.get(res, "data.id", null)) || normalizedBillingAccountId,
        endDate: normalizeOptionalString(_.get(res, "data.endDate", null)),
        status: normalizeOptionalString(_.get(res, "data.status", null)),
        totalBudgetRemaining: normalizeOptionalNumber(
          _.get(res, "data.totalBudgetRemaining", null)
        ),
      };
    } catch (err) {
      const responseCode = _.get(err, "response.status");

      if (responseCode === HttpStatus.NOT_FOUND) {
        return null;
      }

      logger.debug(
        `projectHelper.getBillingAccountDetails: error for billingAccountId ${normalizedBillingAccountId} - status ${
          responseCode || "n/a"
        }: ${err.message}`
      );
      throw err;
    }
  }

  /**
   * Locks the current challenge member-payment budget against a billing account.
   *
   * The billing-account ledger stores amounts after markup is applied. This
   * helper accepts the member-payment amount from challenge persistence,
   * applies the billing markup, and writes one CHALLENGE lock row keyed by the
   * challenge id.
   *
   * @param {object} params Lock request parameters.
   * @param {string|number} params.billingAccountId Billing-account identifier.
   * @param {string} params.challengeId Challenge id to use as the external reference.
   * @param {number|string} params.memberPaymentAmount Challenge member-payment amount before markup.
   * @param {number|string|null|undefined} params.markup Billing-account markup multiplier.
   * @returns {Promise<object>} Billing Accounts API lock response.
   * @throws {errors.BadRequestError} When required values are missing or invalid.
   * @throws {Error} When the Billing Accounts API rejects the lock request.
   */
  async lockChallengeBillingAccountAmount({
    billingAccountId,
    challengeId,
    memberPaymentAmount,
    markup,
  }) {
    const normalizedBillingAccountId = normalizeOptionalString(billingAccountId);
    const normalizedChallengeId = normalizeOptionalString(challengeId);
    const amount = normalizeOptionalNumber(memberPaymentAmount);
    const normalizedMarkup = normalizeBillingMarkup(markup) || 0;

    if (!normalizedBillingAccountId) {
      throw new errors.BadRequestError("Cannot lock challenge budget without a billing account.");
    }

    if (!normalizedChallengeId) {
      throw new errors.BadRequestError("Cannot lock challenge budget without a challenge id.");
    }

    if (_.isNil(amount) || amount < 0) {
      throw new errors.BadRequestError("Cannot lock challenge budget with an invalid amount.");
    }

    if (normalizedMarkup < 0) {
      throw new errors.BadRequestError("Cannot lock challenge budget with an invalid markup.");
    }

    const token = await m2mHelper.getM2MToken();
    const lockAmount = Number((amount * (1 + normalizedMarkup)).toFixed(4));
    const url = `${config.BILLING_ACCOUNTS_API_URL}/${encodeURIComponent(
      normalizedBillingAccountId
    )}/lock-amount`;
    logger.debug(
      `projectHelper.lockChallengeBillingAccountAmount: PATCH ${url} challengeId=${normalizedChallengeId}`
    );

    const res = await axios.patch(
      url,
      {
        amount: lockAmount,
        challengeId: normalizedChallengeId,
        externalId: normalizedChallengeId,
        externalType: "CHALLENGE",
      },
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    return res.data;
  }
}

module.exports = new ProjectHelper();
