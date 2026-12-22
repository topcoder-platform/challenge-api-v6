/**
 * This file defines helper methods
 */
const _ = require("lodash");
const querystring = require("querystring");
const constants = require("../../app-constants");
const errors = require("./errors");
const util = require("util");
const { S3Client, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const config = require("config");
const axios = require("axios");
const axiosRetry = require("axios-retry").default;
const busApi = require("tc-core-library-js").createBusApiClient;
const NodeCache = require("node-cache");
const HttpStatus = require("http-status-codes");
const cityTimezones = require("city-timezones");
const momentTimezone = require("moment-timezone");
const logger = require("./logger");

const projectHelper = require("./project-helper");
const m2mHelper = require("./m2m-helper");
const { hasAdminRole } = require("./role-helper");
const { getClient } = require("./prisma");
const { createLookupCache, flushAllLookupCaches } = require("./lookup-cache");

const DISABLED_TOPICS = new Set(constants.DisabledTopics || []);
const PROJECT_WRITE_ACCESS_ROLES = new Set(["manager", "copilot", "customer", "write"]);
const PROJECT_MANAGER_ACCESS_ROLES = new Set(["manager"]);
const PROJECT_TASK_VIEW_ACCESS_ROLES = new Set(["manager", "copilot"]);
const prisma = getClient();

// Bus API Client
let busApiClient;

// Create S3 Client
const s3Client = new S3Client({
  region: config.AMAZON.AWS_REGION,
});

let s3;

// lazy initialization of S3 instance (kept for backward compatibility)
function getS3() {
  if (!s3) {
    s3 = s3Client;
  }
  return s3;
}

/**
 * Wrap async function to standard express function
 * @param {Function} fn the async function
 * @returns {Function} the wrapped function
 */
function wrapExpress(fn) {
  return function (req, res, next) {
    fn(req, res, next).catch(next);
  };
}

// Internal cache
const internalCache = new NodeCache({ stdTTL: config.INTERNAL_CACHE_TTL });

// Short-TTL caches for outbound lookups. Results are fetched with the M2M token, so
// they do not depend on the caller beyond the explicit key (e.g. userId).
const LOOKUP_CACHE_MAX_KEYS = _.get(config, "LOOKUP_CACHE.MAX_KEYS", 10000);
const memberGroupsCache = createLookupCache({
  name: "memberGroups",
  ttlSeconds: _.get(config, "LOOKUP_CACHE.MEMBER_GROUPS_TTL", 60),
  maxKeys: LOOKUP_CACHE_MAX_KEYS,
});
const resourceRolesCache = createLookupCache({
  name: "resourceRoles",
  ttlSeconds: _.get(config, "LOOKUP_CACHE.RESOURCE_ROLES_TTL", 600),
  maxKeys: 1,
});
const standardizedSkillsCache = createLookupCache({
  name: "standardizedSkills",
  ttlSeconds: _.get(config, "LOOKUP_CACHE.STANDARDIZED_SKILLS_TTL", 600),
  maxKeys: LOOKUP_CACHE_MAX_KEYS,
});

/**
 * Await every promise, then return their values in order or throw the error of
 * the first (by position, not by time) promise that rejected. Lets independent
 * checks run concurrently while preserving the error a sequential run would throw.
 *
 * @param {Array<Promise|any>} promises promises (or values) in their sequential order
 * @returns {Promise<Array>} resolved values in the same order
 */
async function resolveAllInOrder(promises) {
  // Promise.allSettled is not used: the global Promise is Bluebird (app-bootstrap),
  // whose allSettled returns inspection objects instead of { status, value }.
  const results = await Promise.all(
    _.map(promises, (promise) =>
      Promise.resolve(promise).then(
        (value) => ({ rejected: false, value }),
        (reason) => ({ rejected: true, reason }),
      ),
    ),
  );
  const values = [];
  for (const result of results) {
    if (result.rejected) {
      throw result.reason;
    }
    values.push(result.value);
  }
  return values;
}

/**
 * Start a lookup early without risking an unhandled rejection if the caller
 * never ends up awaiting it. Awaiting the returned promise still rejects.
 *
 * @param {Promise} promise the started lookup
 * @returns {Promise} the same promise
 */
function startEarly(promise) {
  if (promise && typeof promise.catch === "function") {
    promise.catch(() => {});
  }
  return promise;
}

/**
 * Flush the outbound lookup caches (member groups, projects, resource roles, skills).
 */
function flushLookupCaches() {
  flushAllLookupCaches();
}

/**
 * Wrap all functions from object
 * @param obj the object (controller exports)
 * @returns {Object|Array} the wrapped object
 */
function autoWrapExpress(obj) {
  if (_.isArray(obj)) {
    return obj.map(autoWrapExpress);
  }
  if (_.isFunction(obj)) {
    if (obj.constructor.name === "AsyncFunction") {
      return wrapExpress(obj);
    }
    return obj;
  }
  _.each(obj, (value, key) => {
    obj[key] = autoWrapExpress(value);
  });
  return obj;
}

/**
 * Get link for a given page.
 * @param {Object} req the HTTP request
 * @param {Number} page the page number
 * @returns {String} link for the page
 */
function getPageLink(req, page) {
  const q = _.assignIn({}, req.query, { page });
  return `${config.API_BASE_URL}${req.path}?${querystring.stringify(q)}`;
}

/**
 * Set HTTP response headers from result.
 * @param {Object} req the HTTP request
 * @param {Object} res the HTTP response
 * @param {Object} result the operation result
 */
function setResHeaders(req, res, result) {
  const totalPages = Math.ceil(result.total / result.perPage);
  if (parseInt(result.page, 10) > 1) {
    res.set("X-Prev-Page", parseInt(result.page, 10) - 1);
  }
  if (parseInt(result.page, 10) < totalPages) {
    res.set("X-Next-Page", parseInt(result.page, 10) + 1);
  }
  res.set("X-Page", parseInt(result.page, 10));
  res.set("X-Per-Page", result.perPage);
  res.set("X-Total", result.total);
  res.set("X-Total-Pages", totalPages);
  // set Link header
  if (totalPages > 0) {
    let link = `<${getPageLink(req, 1)}>; rel="first", <${getPageLink(
      req,
      totalPages,
    )}>; rel="last"`;
    if (parseInt(result.page, 10) > 1) {
      link += `, <${getPageLink(req, parseInt(result.page, 10) - 1)}>; rel="prev"`;
    }
    if (parseInt(result.page, 10) < totalPages) {
      link += `, <${getPageLink(req, parseInt(result.page, 10) + 1)}>; rel="next"`;
    }
    res.set("Link", link);
  }
}

/**
 * Remove invalid properties from the object and hide long arrays
 * @param {Object} obj the object
 * @returns {Object} the new object with removed properties
 * @private
 */
function _sanitizeObject(obj) {
  try {
    return JSON.parse(
      JSON.stringify(obj, (name, value) => {
        if (_.isArray(value) && value.length > 30) {
          return `Array(${value.length})`;
        }
        return value;
      }),
    );
  } catch (e) {
    return obj;
  }
}

/**
 * Convert the object into user-friendly string which is used in error message.
 * @param {Object} obj the object
 * @returns {String} the string value
 */
function toString(obj) {
  return util.inspect(_sanitizeObject(obj), { breakLength: Infinity });
}

/**
 * Check if exists.
 *
 * @param {Array} source the array in which to search for the term
 * @param {Array | String} term the term to search
 */
function checkIfExists(source, term) {
  let terms;

  if (!_.isArray(source)) {
    throw new Error("Source argument should be an array");
  }

  source = source.map((s) => s.toLowerCase());

  if (_.isString(term)) {
    terms = term.toLowerCase().split(" ");
  } else if (_.isArray(term)) {
    terms = term.map((t) => t.toLowerCase());
  } else {
    throw new Error("Term argument should be either a string or an array");
  }

  for (let i = 0; i < terms.length; i++) {
    if (source.includes(terms[i])) {
      return true;
    }
  }

  return false;
}

/**
 * Download file from S3
 * @param {String} bucket the bucket name
 * @param {String} key the key name
 * @return {Promise} promise resolved to downloaded data
 */
async function downloadFromFileStack(url) {
  const res = await axios.get(url);
  return {
    data: res.data,
    mimetype: _.get(res, `headers['content-type']`, "application/json"),
  };
}

/**
 * Download file from S3
 * @param {String} bucket the bucket name
 * @param {String} key the key name
 * @return {Promise} promise resolved to downloaded data
 */
async function downloadFromS3(bucket, key) {
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const response = await s3Client.send(command);

  // Convert the readable stream to buffer
  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);

  return {
    data: buffer,
    mimetype: response.ContentType,
  };
}

/**
 * Delete file from S3
 * @param {String} bucket the bucket name
 * @param {String} key the key name
 * @return {Promise} promise resolved to deleted data
 */
async function deleteFromS3(bucket, key) {
  const command = new DeleteObjectCommand({ Bucket: bucket, Key: key });
  return s3Client.send(command);
}

/**
 * Get challenge resources
 * @param {String} challengeId the challenge id
 * @returns {Promise<Array>} the challenge resources
 */
async function getChallengeResources(challengeId, roleId = null) {
  const token = await m2mHelper.getM2MToken();
  const perPage = 100;
  let page = 1;
  let result = [];
  logger.debug(
    `helper.getChallengeResources: start challenge ${challengeId}${roleId ? ` role ${roleId}` : ""}`,
  );
  while (true) {
    const url = `${
      config.RESOURCES_API_URL
    }?challengeId=${challengeId}&perPage=${perPage}&page=${page}${
      roleId ? `&roleId=${roleId}` : ""
    }`;
    logger.debug(`helper.getChallengeResources: GET ${url}`);

    let res;
    try {
      res = await axios.get(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      logger.debug(
        `helper.getChallengeResources: error page ${page} for challenge ${challengeId} - status ${_.get(
          err,
          "response.status",
          "n/a",
        )}: ${err.message}`,
      );
      throw err;
    }
    logger.debug(
      `helper.getChallengeResources: page ${page} -> status ${res.status}, items ${
        _.get(res, "data.length", 0) || 0
      }`,
    );
    if (!res.data || res.data.length === 0) {
      break;
    }
    result = result.concat(res.data);
    page += 1;
    if (res.headers["x-total-pages"] && page > Number(res.headers["x-total-pages"])) {
      break;
    }
  }
  return result;
}

/**
 * Get challenge resources count
 * @param {String} challengeId the challenge id
 * @returns {Promise<Object>} the challenge resources count
 */
async function getChallengeResourcesCount(challengeId, roleId = null) {
  const token = await m2mHelper.getM2MToken();
  const url = `${config.RESOURCES_API_URL}/count?challengeId=${challengeId}${
    roleId ? `&roleId=${roleId}` : ""
  }`;
  logger.debug(`helper.getChallengeResourcesCount: GET ${url}`);
  try {
    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    logger.debug(
      `helper.getChallengeResourcesCount: response status ${res.status} for challenge ${challengeId}`,
    );
    return res.data;
  } catch (err) {
    logger.debug(
      `helper.getChallengeResourcesCount: error for challenge ${challengeId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Create challenge resources
 * @param {String} challengeId the challenge id
 * @param {String} memberId the user's member handle
 * @param {String} roleId the resource role ID to assign
 */
async function createResource(challengeId, memberId, roleId) {
  const token = await m2mHelper.getM2MToken();

  const userObj = {
    challengeId,
    memberId,
    roleId,
  };
  const url = `${config.RESOURCES_API_URL}`;
  const res = await axios.post(url, userObj, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res || false;
}

function exponentialDelay(retryNumber = 0) {
  const delay = Math.pow(2, retryNumber) * 200;
  const randomSum = delay * 0.2 * Math.random(); // 0-20% of the delay
  return delay + randomSum;
}

axiosRetry(axios, {
  retries: `${config.AXIOS_RETRIES}`, // number of retries
  retryCondition: (e) => {
    return (
      e.config.url.indexOf("v5/projects") > 0 &&
      (axiosRetry.isNetworkOrIdempotentRequestError(e) ||
        e.response.status === HttpStatus.TOO_MANY_REQUESTS)
    );
  },
  onRetry: (retryCount, error, requestConfig) =>
    logger.info(
      `${error.message} while calling: ${requestConfig.url} - retry count: ${retryCount}`,
    ),
  retryDelay: exponentialDelay,
});

/**
 * Create Project
 * @param {String} name The name
 * @param {String} description The description
 * @param {String} type The type
 * @param {String} token The token
 * @returns
 */
async function createSelfServiceProject(name, description, type, token) {
  const projectObj = {
    name,
    description,
    type,
  };
  if (!token) {
    token = await m2mHelper.getM2MToken();
  }
  const url = `${config.PROJECTS_API_URL}`;
  const res = await axios.post(url, projectObj, {
    headers: { Authorization: `Bearer ${token}` },
  });

  return _.get(res, "data.id");
}

/**
 * Get project id by roundId
 * @param {String} roundId the round id
 */
async function getProjectIdByRoundId(roundId) {
  const url = `${config.CHALLENGE_MIGRATION_APP_URL}/getChallengeProjectId/${roundId}`;
  const res = await axios.get(url);
  return _.get(res, "data.projectId");
}

/**
 * Get project payment
 * @param {String} projectId the project id
 */
async function getProjectPayment(projectId) {
  const token = await m2mHelper.getM2MToken();
  const url = `${config.CUSTOMER_PAYMENTS_URL}`;
  logger.debug(`helper.getProjectPayment: GET ${url} (project ${projectId})`);
  try {
    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        referenceId: projectId,
        reference: "project",
      },
    });
    logger.debug(
      `helper.getProjectPayment: response status ${res.status} (records=${
        _.get(res, "data.length", 0) || 0
      })`,
    );
    const [payment] = res.data;
    return payment;
  } catch (err) {
    logger.debug(
      `helper.getProjectPayment: error for project ${projectId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Charge payment
 * @param {String} paymentId the payment ID
 */
async function capturePayment(paymentId) {
  const token = await m2mHelper.getM2MToken();
  const url = `${config.CUSTOMER_PAYMENTS_URL}/${paymentId}/charge`;
  logger.info(`Calling: ${url} to capture payment`);
  try {
    const res = await axios.patch(url, {}, { headers: { Authorization: `Bearer ${token}` } });
    logger.debug(`helper.capturePayment: response status ${res.status}`);
    logger.debug(`Payment API Response: ${JSON.stringify(res.data)}`);
    if (res.data.status !== "succeeded") {
      throw new Error(`Failed to charge payment. Current status: ${res.data.status}`);
    }
    return res.data;
  } catch (err) {
    logger.debug(
      `helper.capturePayment: error for payment ${paymentId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Cancel payment
 * @param {String} paymentId the payment ID
 */
async function cancelPayment(paymentId) {
  const token = await m2mHelper.getM2MToken();
  const url = `${config.CUSTOMER_PAYMENTS_URL}/${paymentId}/cancel`;
  logger.debug(`helper.cancelPayment: PATCH ${url}`);
  try {
    const res = await axios.patch(url, {}, { headers: { Authorization: `Bearer ${token}` } });
    logger.debug(`helper.cancelPayment: response status ${res.status}`);
    if (res.data.status !== "canceled") {
      throw new Error(`Failed to cancel payment. Current status: ${res.data.status}`);
    }
    return res.data;
  } catch (err) {
    logger.debug(
      `helper.cancelPayment: error for payment ${paymentId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Generate payments for challenge resources via finance API
 * @param {String|Number} challengeId the challenge id
 * @returns {Boolean} true if the request succeeds, false otherwise
 */
async function generateChallengePayments(challengeId) {
  if (!config.FINANCE_API_URL) {
    logger.warn("helper.generateChallengePayments: FINANCE_API_URL not configured");
    return false;
  }

  const token = await m2mHelper.getM2MToken();
  const url = `${config.FINANCE_API_URL}/challenges/${challengeId}`;
  logger.debug(`helper.generateChallengePayments: POST ${url}`);

  try {
    const res = await axios.post(
      url,
      {},
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    logger.debug(`helper.generateChallengePayments: response status ${res.status}`);
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    logger.debug(
      `helper.generateChallengePayments: error for challenge ${challengeId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    return false;
  }
}

/**
 * Trigger member-api to rerate all rating dimensions for submitters on a completed challenge.
 * Member-api owns the rating dimension selection, including native track/type
 * ratings and configured named rating paths such as AI.
 * @param {String|Number} challengeId the completed challenge id
 * @returns {Boolean} true if member-api accepted the request, false otherwise
 */
async function rerateChallengeSubmitterRatings(challengeId) {
  if (!config.MEMBERS_API_URL) {
    logger.warn("helper.rerateChallengeSubmitterRatings: MEMBERS_API_URL not configured");
    return false;
  }

  const baseUrl = String(config.MEMBERS_API_URL).replace(/\/+$/, "");
  const url = `${baseUrl}/stats/rerate-challenge`;
  logger.debug(`helper.rerateChallengeSubmitterRatings: POST ${url}`);

  try {
    const token = await m2mHelper.getM2MToken();
    const res = await axios.post(
      url,
      { challengeId },
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    logger.debug(
      `helper.rerateChallengeSubmitterRatings: response status ${res.status} for challenge ${challengeId}`,
    );
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    logger.debug(
      `helper.rerateChallengeSubmitterRatings: error for challenge ${challengeId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    return false;
  }
}

/**
 * Cancel project
 * @param {String} projectId the project id
 * @param {String} cancelReason the cancel reasonn
 * @param {Object} currentUser the current user
 */
async function cancelProject(projectId, cancelReason, currentUser) {
  let payment = await getProjectPayment(projectId);
  // read-modify-write: always use a fresh project, never the lookup cache
  const project = await projectHelper.getProject(projectId, currentUser, { skipCache: true });
  if (project.status === "cancelled") return; // already canceled
  try {
    payment = await cancelPayment(payment.id);
  } catch (e) {
    logger.debug(`Failed to cancel payment with error: ${e.message}`);
  }
  const token = await m2mHelper.getM2MToken();
  const url = `${config.PROJECTS_API_URL}/${projectId}`;
  logger.debug(`helper.cancelProject: PATCH ${url}`);
  try {
    await axios.patch(
      url,
      {
        cancelReason,
        status: "cancelled",
        details: {
          ...project.details,
          paymentProvider: config.DEFAULT_PAYMENT_PROVIDER,
          paymentId: payment.id,
          paymentIntentId: payment.paymentIntentId,
          paymentAmount: payment.amount,
          paymentCurrency: payment.currency,
          paymentStatus: payment.status,
        },
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
    projectHelper.invalidateProjectCache(projectId);
    logger.debug(`helper.cancelProject: PATCH success for project ${projectId}`);
  } catch (err) {
    projectHelper.invalidateProjectCache(projectId);
    logger.debug(
      `helper.cancelProject: error for project ${projectId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Activate project
 * @param {String} projectId the project id
 * @param {Object} currentUser the current user
 */
async function activateProject(projectId, currentUser, name, description) {
  let payment;
  let project;
  try {
    payment = await getProjectPayment(projectId);
    // read-modify-write: always use a fresh project, never the lookup cache
    project = await projectHelper.getProject(projectId, currentUser, { skipCache: true });
    if (payment.status !== "succeeded") {
      payment = await capturePayment(payment.id);
    }
  } catch (e) {
    logger.debug(e);
    logger.debug(`Failed to charge payment ${payment.id} with error: ${e.message}`);
    await cancelProject(
      projectId,
      `Failed to charge payment ${payment.id} with error: ${e.message}`,
      currentUser,
    );
    throw new Error(`Failed to charge payment ${payment.id} with error: ${e.message}`);
  }
  const token = await m2mHelper.getM2MToken();
  const url = `${config.PROJECTS_API_URL}/${projectId}`;
  logger.debug(`helper.activateProject: PATCH ${url}`);
  let res;
  try {
    res = await axios.patch(
      url,
      {
        name,
        description,
        status: "active",
        details: {
          ...project.details,
          paymentProvider: config.DEFAULT_PAYMENT_PROVIDER,
          paymentId: payment.id,
          paymentIntentId: payment.paymentIntentId,
          paymentAmount: payment.amount,
          paymentCurrency: payment.currency,
          paymentStatus: payment.status,
        },
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
  } catch (err) {
    projectHelper.invalidateProjectCache(projectId);
    logger.debug(
      `helper.activateProject: error for project ${projectId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
  projectHelper.invalidateProjectCache(projectId);
  logger.debug(`helper.activateProject: PATCH success for project ${projectId}`);

  if (res.data && res.data.status === "reviewed") {
    // auto activate if the project goes in reviewed state
    await activateProject(projectId, currentUser, name, description);
  }
}

/**
 * Update self service project info
 * @param {*} projectId the project id
 * @param {*} workItemPlannedEndDate the planned end date of the work item
 * @param {*} currentUser the current user
 */
async function updateSelfServiceProjectInfo(projectId, workItemPlannedEndDate, currentUser) {
  // read-modify-write: always use a fresh project, never the lookup cache
  const project = await projectHelper.getProject(projectId, currentUser, { skipCache: true });
  const payment = await getProjectPayment(projectId);
  const token = await m2mHelper.getM2MToken();
  const url = `${config.PROJECTS_API_URL}/${projectId}`;

  logger.debug(`helper.updateSelfServiceProjectInfo: PATCH ${url}`);
  try {
    await axios.patch(
      url,
      {
        details: {
          ...project.details,
          paymentProvider: config.DEFAULT_PAYMENT_PROVIDER,
          paymentId: payment.id,
          paymentIntentId: payment.paymentIntentId,
          paymentAmount: payment.amount,
          paymentCurrency: payment.currency,
          paymentStatus: payment.status,
          workItemPlannedEndDate,
        },
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );
    projectHelper.invalidateProjectCache(projectId);
    logger.debug(`helper.updateSelfServiceProjectInfo: PATCH success for project ${projectId}`);
  } catch (err) {
    projectHelper.invalidateProjectCache(projectId);
    logger.debug(
      `helper.updateSelfServiceProjectInfo: error for project ${projectId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Get resource roles. Successful responses are cached for
 * LOOKUP_CACHE.RESOURCE_ROLES_TTL seconds.
 * @returns {Promise<Array>} the challenge resources
 */
async function getResourceRoles() {
  return resourceRolesCache.getOrLoad("all", async () => {
    const token = await m2mHelper.getM2MToken();
    const res = await axios.get(config.RESOURCE_ROLES_API_URL, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return res.data || [];
  });
}

/**
 * Check if a user has full access on a challenge
 * @param {String} challengeId the challenge UUID
 * @param {String} userId the user ID
 * @param {Array} challengeResources the challenge resources
 */
async function userHasFullAccess(challengeId, userId, challengeResources) {
  const resourceRoles = await getResourceRoles();
  const rolesWithFullAccess = _.map(
    _.filter(resourceRoles, (r) => r.fullWriteAccess),
    "id",
  );
  if (!challengeResources) {
    challengeResources = await getChallengeResources(challengeId);
  }
  return (
    _.filter(
      challengeResources,
      (r) =>
        _.toString(r.memberId) === _.toString(userId) && _.includes(rolesWithFullAccess, r.roleId),
    ).length > 0
  );
}

/**
 * Check if a user has write/full/copilot access to a project.
 * @param {Number|String} projectId the project id
 * @param {Object} currentUser the current user
 * @param {Object} [options]
 * @param {Boolean} [options.refreshOnDeny] re-check a cached "not a member" against a
 * fresh project (see projectHelper.getProject)
 * @returns {Promise<Boolean>} true if user has project access
 */
async function userHasProjectWriteAccess(projectId, currentUser, options: any = {}) {
  if (!projectId || !currentUser || !currentUser.userId) {
    return false;
  }
  if (currentUser.isMachine || hasAdminRole(currentUser)) {
    return true;
  }
  try {
    const project = await projectHelper.getProject(projectId, currentUser, {
      refreshOnDeny: _.get(options, "refreshOnDeny") === true,
    });
    const member = _.find(
      _.get(project, "members", []),
      (m) => _.toString(m.userId) === _.toString(currentUser.userId),
    );
    const role = _.toLower(_.get(member, "role", ""));
    return PROJECT_WRITE_ACCESS_ROLES.has(role);
  } catch (err) {
    const status = _.get(err, "httpStatus") || _.get(err, "response.status");
    if (status === HttpStatus.FORBIDDEN || status === HttpStatus.NOT_FOUND) {
      return false;
    }
    logger.debug(
      `helper.userHasProjectWriteAccess: error for project ${projectId} - status ${
        status || "n/a"
      }: ${err.message}`,
    );
    return false;
  }
}

/**
 * Check if a user is a project manager for a project.
 * @param {Number|String} projectId the project id
 * @param {Object} currentUser the current user
 * @param {Object} [options]
 * @param {Object} [options.project] the project (with members) already returned by
 * projectHelper.getProject(projectId, currentUser); avoids fetching it again
 * @returns {Promise<Boolean>} true if user has project manager access
 */
async function userHasProjectManagerAccess(projectId, currentUser, options: any = {}) {
  if (!projectId || !currentUser || !currentUser.userId) {
    return false;
  }
  if (currentUser.isMachine || hasAdminRole(currentUser)) {
    return true;
  }
  try {
    const project =
      _.get(options, "project") || (await projectHelper.getProject(projectId, currentUser));
    const member = _.find(
      _.get(project, "members", []),
      (m) => _.toString(m.userId) === _.toString(currentUser.userId),
    );
    const role = _.toLower(_.get(member, "role", ""));
    return PROJECT_MANAGER_ACCESS_ROLES.has(role);
  } catch (err) {
    const status = _.get(err, "httpStatus") || _.get(err, "response.status");
    if (status === HttpStatus.FORBIDDEN || status === HttpStatus.NOT_FOUND) {
      return false;
    }
    logger.debug(
      `helper.userHasProjectManagerAccess: error for project ${projectId} - status ${
        status || "n/a"
      }: ${err.message}`,
    );
    return false;
  }
}

/**
 * Check if a user is a project manager or copilot for a project.
 * @param {Number|String} projectId the project id
 * @param {Object} currentUser the current user
 * @returns {Promise<Boolean>} true if user has project task-view access
 */
async function userHasProjectTaskViewAccess(projectId, currentUser) {
  if (!projectId || !currentUser || !currentUser.userId) {
    return false;
  }
  if (currentUser.isMachine || hasAdminRole(currentUser)) {
    return true;
  }
  try {
    const project = await projectHelper.getProject(projectId, currentUser);
    const member = _.find(
      _.get(project, "members", []),
      (m) => _.toString(m.userId) === _.toString(currentUser.userId),
    );
    const role = _.toLower(_.get(member, "role", ""));
    return PROJECT_TASK_VIEW_ACCESS_ROLES.has(role);
  } catch (err) {
    const status = _.get(err, "httpStatus") || _.get(err, "response.status");
    if (status === HttpStatus.FORBIDDEN || status === HttpStatus.NOT_FOUND) {
      return false;
    }
    logger.debug(
      `helper.userHasProjectTaskViewAccess: error for project ${projectId} - status ${
        status || "n/a"
      }: ${err.message}`,
    );
    return false;
  }
}

/**
 * Get all user groups
 * @param {String} userId the user id
 * @returns {Promise<Array>} the user groups
 */
async function getUserGroups(userId) {
  const token = await m2mHelper.getM2MToken();
  let allGroups = [];
  // get search is paginated, we need to get all pages' data
  let page = 1;
  while (true) {
    const result = await axios.get(config.GROUPS_API_URL, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        page,
        perPage: 5000,
        memberId: userId,
        membershipType: "user",
      },
    });
    const groups = result.data || [];
    if (groups.length === 0) {
      break;
    }
    allGroups = allGroups.concat(groups);
    page += 1;
    if (result.headers["x-total-pages"] && page > Number(result.headers["x-total-pages"])) {
      break;
    }
  }
  return allGroups;
}

/**
 * Get all user groups including all parent groups for each child group.
 * Successful responses are cached per userId for LOOKUP_CACHE.MEMBER_GROUPS_TTL seconds.
 * @param {String} userId the user id
 * @returns {Promise<Array>} the user groups
 */
async function getCompleteUserGroupTreeIds(userId) {
  return memberGroupsCache.getOrLoad(_.toString(userId), () =>
    fetchCompleteUserGroupTreeIds(userId),
  );
}

/**
 * Fetch the user's complete group tree ids from the Groups API (uncached).
 * @param {String} userId the user id
 * @returns {Promise<Array<String>>} normalized group ids
 */
async function fetchCompleteUserGroupTreeIds(userId) {
  const token = await m2mHelper.getM2MToken();
  const url = `${config.GROUPS_API_URL}/memberGroups/${userId}`;
  logger.debug(`helper.getCompleteUserGroupTreeIds: GET ${url}`);
  try {
    const result = await axios.get(url, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        uuid: true,
      },
    });

    const normalizedGroupIds = normalizeGroupIdsFromResponse(result.data);
    logger.debug(
      `helper.getCompleteUserGroupTreeIds: response status ${result.status} (groups=${
        normalizedGroupIds.length
      })`,
    );
    return normalizedGroupIds;
  } catch (err) {
    logger.debug(
      `helper.getCompleteUserGroupTreeIds: error for user ${userId} - status ${_.get(
        err,
        "response.status",
        "n/a",
      )}: ${err.message}`,
    );
    throw err;
  }
}

/**
 * Normalize group payload into a flat list of group identifier strings.
 *
 * @param {Array|Object|String|Number} groupPayload raw response from Groups API
 * @returns {Array<String>} normalized group identifiers
 */
function normalizeGroupIdsFromResponse(groupPayload) {
  const ids = new Set();

  const pushId = (value) => {
    if (_.isNil(value)) {
      return;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      ids.add(value.toString());
      return;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) {
        return;
      }
      const lowered = trimmed.toLowerCase();
      if (lowered === "null" || lowered === "undefined") {
        return;
      }
      ids.add(trimmed);
    }
  };

  const visit = (payload, depth = 0) => {
    if (_.isNil(payload) || depth > 6) {
      return;
    }
    if (Array.isArray(payload)) {
      payload.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (_.isPlainObject(payload)) {
      const identifierKeys = ["id", "groupId", "oldId", "legacyId", "uuid"];
      identifierKeys.forEach((key) => {
        if (!_.isNil(payload[key])) {
          pushId(payload[key]);
        }
      });

      const nestedKeys = [
        "path",
        "pathIds",
        "pathGroupIds",
        "parentGroups",
        "ancestors",
        "ancestorGroupIds",
        "subGroups",
        "children",
        "groupIds",
        "membershipGroupIds",
      ];
      nestedKeys.forEach((key) => {
        if (!_.isNil(payload[key])) {
          visit(payload[key], depth + 1);
        }
      });
      return;
    }

    pushId(payload);
  };

  visit(groupPayload);
  return Array.from(ids);
}

/**
 * Get all subgroups for the given group ID
 * @param {String} groupId the group ID
 * @returns {Array<String>} an array with the groups ID and the IDs of all subGroups
 */
async function expandWithSubGroups(groupId) {
  const token = await m2mHelper.getM2MToken();
  const result = await axios.get(`${config.GROUPS_API_URL}/${groupId}`, {
    headers: { Authorization: `Bearer ${token}` },
    params: {
      includeSubGroups: true,
    },
  });
  const groups = result.data || {};
  return [groupId, ..._.map(_.get(groups, "subGroups", []), "id")];
}

/**
 * Get the "up the chain" group tree for the given group ID
 * @param {String} groupId the group ID
 * @returns {Array<String>} an array with the group ID and the IDs of all parent groups up the chain
 */
async function expandWithParentGroups(groupId) {
  const token = await m2mHelper.getM2MToken();
  const result = await axios.get(`${config.GROUPS_API_URL}/${groupId}`, {
    headers: { Authorization: `Bearer ${token}` },
    params: {
      includeParentGroup: true,
      oneLevel: false,
    },
  });

  const ids = [];
  const extractIds = (group) => {
    ids.push(group.id);
    _.each(_.get(group, "parentGroups", []), (parent) => {
      extractIds(parent);
    });
  };

  extractIds(result.data || {});
  return ids;
}

/**
 * Ensures there are no duplicate or null elements in given array.
 * @param {Array} arr the array to check
 * @param {String} name the array name
 */
function ensureNoDuplicateOrNullElements(arr, name) {
  const a = arr || [];
  for (let i = 0; i < a.length; i += 1) {
    if (_.isNil(a[i])) {
      throw new errors.BadRequestError(`There is null element for ${name}.`);
    }
    for (let j = i + 1; j < a.length; j += 1) {
      if (a[i] === a[j]) {
        throw new errors.BadRequestError(`There are duplicate elements (${a[i]}) for ${name}.`);
      }
    }
  }
}

/**
 * Get Bus API Client
 * @return {Object} Bus API Client Instance
 */
function getBusApiClient() {
  // if there is no bus API client instance, then create a new instance
  if (!busApiClient) {
    busApiClient = busApi(
      _.pick(config, [
        "AUTH0_URL",
        "AUTH0_AUDIENCE",
        "TOKEN_CACHE_TIME",
        "AUTH0_CLIENT_ID",
        "AUTH0_CLIENT_SECRET",
        "BUSAPI_URL",
        "KAFKA_ERROR_TOPIC",
        "AUTH0_PROXY_SERVER_URL",
      ]),
    );
  }

  return busApiClient;
}

/**
 * Post bus event.
 * @param {String} topic the event topic
 * @param {Object} payload the event payload
 * @param {Object} options the extra options to the message
 */
async function postBusEvent(topic, payload, options: any = {}) {
  if (DISABLED_TOPICS.has(topic)) {
    logger.debug(`helper.postBusEvent: skipping disabled topic ${topic}`);
    return;
  }
  const client = getBusApiClient();
  const message: any = {
    topic,
    originator: constants.EVENT_ORIGINATOR,
    timestamp: new Date().toISOString(),
    "mime-type": constants.EVENT_MIME_TYPE,
    payload,
  };
  if (options.key) {
    message.key = options.key;
  }
  logger.debug(
    `helper.postBusEvent: publishing topic ${topic}${options.key ? ` key ${options.key}` : ""}`,
  );
  try {
    await client.postEvent(message);
    logger.debug(`helper.postBusEvent: publish complete for topic ${topic}`);
  } catch (err) {
    logger.debug(`helper.postBusEvent: error publishing topic ${topic} - ${err.message}`);
    throw err;
  }
}

/**
 * Calculates challenge end date based on its phases
 * @param {any} challenge
 */
function calculateChallengeEndDate(challenge, data) {
  if (!data) {
    data = challenge;
  }
  const lastPhase = data.phases[data.phases.length - 1];
  return lastPhase.actualEndDate || lastPhase.scheduledEndDate;
  // let phase = data.phases[data.phases.length - 1]
  // if (!phase || (!data.startDate && !challenge.startDate)) {
  //   return data.startDate || challenge.startDate
  // }
  // const phases = (challenge.phases || []).reduce((obj, elem) => {
  //   obj[elem.id] = elem
  //   return obj
  // }, {})
  // let result = moment(data.startDate || challenge.startDate)
  // while (phase) {
  //   result.add(phase.duration || 0, 'seconds')
  //   phase = phase.predecessor ? phases[phase.predecessor] : null
  // }
  // return result.toDate()
}

/**
 * Lists resources that given member has in the given challenge.
 * @param {Number} memberId the member id
 * @param {String} id the challenge id
 * @returns {Promise<Array>} an array of resources.
 */
async function listResourcesByMemberAndChallenge(memberId, challengeId) {
  const token = await m2mHelper.getM2MToken();
  let response: any = {};
  try {
    response = await axios.get(config.RESOURCES_API_URL, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        memberId,
        challengeId,
      },
    });
  } catch (e) {
    logger.debug(
      `Failed to get resources on challenge ${challengeId} that memberId ${memberId} has`,
      e,
    );
  }
  const result = response.data || [];
  return result;
}

/**
 * This functions gets the default terms of use for a given project id
 *
 * @param {Number} projectId The id of the project for which to get the default terms of use
 * @returns {Promise<Array<Number>>} An array containing the ids of the default project terms of use
 */
async function getProjectDefaultTerms(projectId) {
  const token = await m2mHelper.getM2MToken();
  const projectUrl = `${config.PROJECTS_API_URL}/${projectId}`;
  try {
    const res = await axios.get(projectUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return res.data.terms || [];
  } catch (err) {
    if (_.get(err, "response.status") === HttpStatus.NOT_FOUND) {
      throw new errors.BadRequestError(`Project with id: ${projectId} doesn't exist`);
    } else {
      // re-throw other error
      throw err;
    }
  }
}

/**
 * Remove duplicate term entries by "id" and "roleId" combination.
 *
 * @param {Array<Object>} terms list of challenge terms
 * @returns {Array<Object>} unique term definitions
 */
function dedupeChallengeTerms(terms = []) {
  if (!Array.isArray(terms)) {
    return [];
  }

  return _.uniqBy(
    terms.filter((term) => !_.isNil(term)),
    (term) => {
      const idKey = _.toString(term.id).trim();
      const roleKey = _.isNil(term.roleId) ? "" : _.toString(term.roleId).trim();
      return `${idKey}:${roleKey}`;
    },
  );
}

/**
 * This function gets the challenge terms array with the terms data
 * The terms data is retrieved from the terms API using the specified terms ids
 *
 * @param {Array<Object>} terms The array of terms {id, roleId} to retrieve from terms API
 */
async function validateChallengeTerms(terms = []) {
  const uniqueTerms = dedupeChallengeTerms(terms);
  if (uniqueTerms.length === 0) {
    return [];
  }
  const token = await m2mHelper.getM2MToken();
  // Validate all terms concurrently; if several fail, the error for the first term
  // (in payload order) is thrown, as with the former sequential loop.
  return resolveAllInOrder(
    uniqueTerms.map(async (term) => {
      // Get the terms details from the API
      try {
        await axios.get(`${config.TERMS_API_URL}/${term.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return term;
      } catch (e) {
        if (_.get(e, "response.status") === HttpStatus.NOT_FOUND) {
          throw new errors.BadRequestError(
            `Terms of use identified by the id ${term.id} does not exist`,
          );
        } else {
          // re-throw other error
          throw e;
        }
      }
    }),
  );
}

/**
 * Determine whether challenge whitelist checks apply for a request.
 * Interactive users, including admins and anonymous callers, must be evaluated;
 * M2M callers are allowed to bypass this user-facing access control. Public
 * routes may preserve `bypassChallengeWhitelist` for valid machine tokens that
 * are not otherwise attached as full M2M callers.
 *
 * @param {Object} currentUser the user who performs the operation
 * @returns {Boolean} true when whitelist rules should be applied
 */
function shouldApplyChallengeWhitelist(currentUser) {
  return (
    !_.get(currentUser, "isMachine", false) &&
    !_.get(currentUser, "bypassChallengeWhitelist", false)
  );
}

/**
 * Build a Prisma filter that hides restricted challenges from interactive
 * challenge listing queries. Challenges with no whitelist rows stay visible.
 *
 * @param {Object} currentUser the user who performs the operation
 * @returns {Object|null} Prisma where fragment, or null for M2M callers
 */
function getChallengeWhitelistAccessFilter(currentUser) {
  if (!shouldApplyChallengeWhitelist(currentUser)) {
    return null;
  }

  const userId = _.toString(_.get(currentUser, "userId", "")).trim();
  if (!userId) {
    return {
      userWhitelist: {
        none: {},
      },
    };
  }

  return {
    OR: [
      {
        userWhitelist: {
          none: {},
        },
      },
      {
        userWhitelist: {
          some: { userId },
        },
      },
    ],
  };
}

/**
 * Evaluate challenge whitelist access for a single direct challenge request.
 * A challenge is unrestricted when it has no whitelist rows. Evaluation errors
 * fail closed for interactive users.
 *
 * @param {Object} currentUser the user who performs the operation
 * @param {String} challengeId the challenge id to evaluate
 * @returns {Promise<Boolean>} true when the caller may access the challenge
 */
async function canAccessChallengeByWhitelist(currentUser, challengeId) {
  if (!shouldApplyChallengeWhitelist(currentUser)) {
    return true;
  }

  if (!challengeId) {
    return false;
  }

  const userId = _.toString(_.get(currentUser, "userId", "")).trim();

  try {
    const totalRows = await prisma.challengeUserWhitelist.count({
      where: { challengeId },
    });

    if (totalRows === 0) {
      return true;
    }

    if (!userId) {
      return false;
    }

    const matchingRows = await prisma.challengeUserWhitelist.count({
      where: { challengeId, userId },
    });
    return matchingRows > 0;
  } catch (err) {
    logger.warn(
      `helper.canAccessChallengeByWhitelist: failed for challenge ${challengeId}: ${err.message}`,
    );
    return false;
  }
}

/**
 * Ensure an interactive caller is allowed by the challenge whitelist.
 *
 * @param {Object} currentUser the user who performs the operation
 * @param {String} challengeId the challenge id to evaluate
 * @returns {Promise<void>}
 * @throws {ForbiddenError} when the whitelist blocks the caller or evaluation fails
 */
async function ensureChallengeWhitelistAccess(currentUser, challengeId) {
  const allowed = await canAccessChallengeByWhitelist(currentUser, challengeId);
  if (!allowed) {
    throw new errors.ForbiddenError(`You don't have access to view this challenge`);
  }
}

/**
 * Filter challenges by groups access
 * @param {Object} currentUser the user who perform operation
 * @param {Array} challenges the challenges to filter
 * @returns {Array} the challenges that can be accessed by current user
 */
async function _filterChallengesByGroupsAccess(currentUser, challenges) {
  const res = [];
  const needToCheckForGroupAccess = !currentUser
    ? true
    : !currentUser.isMachine && !hasAdminRole(currentUser);
  if (!needToCheckForGroupAccess) return challenges;

  let userGroups;

  for (const challenge of challenges) {
    challenge.groups = _.filter(
      challenge.groups,
      (g) => !_.includes(["null", "undefined"], _.toString(g).toLowerCase()),
    );
    if (
      !challenge.groups ||
      _.get(challenge, "groups.length", 0) === 0 ||
      !needToCheckForGroupAccess
    ) {
      res.push(challenge);
    } else if (currentUser) {
      if (_.isNil(userGroups)) {
        userGroups = await getCompleteUserGroupTreeIds(currentUser.userId);
      }
      // get user groups if not yet
      if (_.find(challenge.groups, (group) => !!_.find(userGroups, (ug) => ug === group))) {
        res.push(challenge);
      }
    }
  }
  return res;
}

/**
 * Ensure the user can access the challenge by groups access
 * @param {Object} currentUser the user who perform operation
 * @param {Object} challenge the challenge to check
 */
async function ensureAccessibleByGroupsAccess(currentUser, challenge) {
  const filtered = await _filterChallengesByGroupsAccess(currentUser, [challenge]);
  if (filtered.length === 0) {
    throw new errors.ForbiddenError(
      "helper ensureAcessibilityToModifiedGroups :: You don't have access to this group!",
    );
  }
}

/**
 * Get task info from either flattened or nested task fields.
 * @param {Object} challenge the challenge to read
 * @returns {Object} task info { isTask, isAssigned, memberId }
 */
function getTaskInfo(challenge) {
  const taskIsTask = _.get(challenge, "task.isTask");
  const taskIsAssigned = _.get(challenge, "task.isAssigned");
  const taskMemberId = _.get(challenge, "task.memberId");
  return {
    isTask: _.isNil(taskIsTask) ? _.get(challenge, "taskIsTask", false) : taskIsTask,
    isAssigned: _.isNil(taskIsAssigned)
      ? _.get(challenge, "taskIsAssigned", false)
      : taskIsAssigned,
    memberId: !_.isNil(taskMemberId) ? taskMemberId : _.get(challenge, "taskMemberId", null),
  };
}

/**
 * Sync task assignment status from submitter resources when task flags are stale.
 * @param {Object} challenge the challenge to update
 * @returns {Promise<Object>} task info { isTask, isAssigned, memberId }
 */
async function syncTaskAssignmentFromResources(challenge) {
  const taskInfo = getTaskInfo(challenge);
  if (!taskInfo.isTask) {
    return taskInfo;
  }
  let isAssigned = taskInfo.isAssigned || !_.isNil(taskInfo.memberId);
  if (!isAssigned) {
    const counts = await getChallengeResourcesCount(challenge.id, config.SUBMITTER_ROLE_ID);
    const submitterCount = _.get(counts, config.SUBMITTER_ROLE_ID, 0);
    if (submitterCount > 0) {
      isAssigned = true;
      if (_.has(challenge, "task")) {
        _.set(challenge, "task.isAssigned", true);
      }
      challenge.taskIsAssigned = true;
    }
  }
  return { ...taskInfo, isAssigned };
}

/**
 * Ensure the user can access a task challenge.
 *
 * @param {Object} currentUser the user who perform operation
 * @param {Object} challenge the challenge to check
 */
async function _ensureAccessibleForTaskChallenge(currentUser, challenge) {
  const taskInfo = await syncTaskAssignmentFromResources(challenge);
  const hasAssignee = taskInfo.isAssigned || !_.isNil(taskInfo.memberId);
  // Check if challenge is task and apply security rules for assigned tasks
  if (taskInfo.isTask && hasAssignee) {
    if (!currentUser) {
      throw new errors.ForbiddenError(`You don't have access to view this challenge`);
    }
    if (currentUser.isMachine || hasAdminRole(currentUser)) {
      return;
    }
    if (
      !_.isNil(taskInfo.memberId) &&
      _.toString(taskInfo.memberId) === _.toString(currentUser.userId)
    ) {
      return;
    }
    const hasProjectTaskViewAccess = await userHasProjectTaskViewAccess(
      challenge.projectId,
      currentUser,
    );
    if (hasProjectTaskViewAccess) {
      return;
    }
    const memberResources = await listResourcesByMemberAndChallenge(
      currentUser.userId,
      challenge.id,
    );
    const copilotRoleIds = _.map([].concat(config.COPILOT_RESOURCE_ROLE_IDS || []), (roleId) =>
      _.toString(roleId),
    );
    const isCopilotResource = _.some(memberResources, (resource) => {
      const roleId = _.toString(resource.roleId);
      const roleName = _.toLower(_.get(resource, "roleName", ""));
      return copilotRoleIds.includes(roleId) || roleName === "copilot";
    });
    if (isCopilotResource) {
      return;
    }
    const isSubmitterResource = _.some(
      memberResources,
      (resource) => resource.roleId === config.SUBMITTER_ROLE_ID,
    );
    if (!isSubmitterResource) {
      throw new errors.ForbiddenError(`You don't have access to view this challenge`);
    }
  }
}

/**
 * Ensure the user can view a challenge.
 *
 * The whitelist, group and task checks are independent, so they run
 * concurrently; when several fail, the error of the earliest check (whitelist,
 * then groups, then task) is thrown, matching the former sequential order.
 *
 * @param {Object} currentUser the user who perform operation
 * @param {Object} challenge the challenge to check
 * @param {Object} [options]
 * @param {Boolean} [options.skipWhitelistCheck] set when the caller has already run
 * ensureChallengeWhitelistAccess for this user and challenge
 */
async function ensureUserCanViewChallenge(currentUser, challenge, options: any = {}) {
  const skipWhitelistCheck = _.get(options, "skipWhitelistCheck", false) === true;
  await resolveAllInOrder([
    skipWhitelistCheck ? undefined : ensureChallengeWhitelistAccess(currentUser, challenge.id),
    // check groups authorization
    ensureAccessibleByGroupsAccess(currentUser, challenge),
    // check if user can access a challenge that is a task
    _ensureAccessibleForTaskChallenge(currentUser, challenge),
  ]);
}

/**
 * Ensure user can perform modification to a challenge
 *
 * @param {Object} currentUser the user who perform operation
 * @param {Object} challenge the challenge to check
 * @param {Array} challengeResources the challenge resources
 * @returns {Promise}
 */
async function ensureUserCanModifyChallenge(currentUser, challenge, challengeResources) {
  const challengeCreator = _.isNil(challenge.createdBy) ? null : _.toString(challenge.createdBy);
  const currentUserId = _.isNil(currentUser.userId) ? null : _.toString(currentUser.userId);
  const currentUserHandle = currentUser.handle ? _.toLower(currentUser.handle) : null;
  const isChallengeCreator =
    (!!challengeCreator && !!currentUserId && challengeCreator === currentUserId) ||
    (!!challengeCreator &&
      !!currentUserHandle &&
      _.toLower(challengeCreator) === currentUserHandle);
  const mayNeedProjectWriteAccess =
    !currentUser.isMachine && !hasAdminRole(currentUser) && !isChallengeCreator;
  // Project write access is only consulted when the user lacks full access; start it
  // alongside the other checks (it never rejects) so it does not add a round trip.
  const projectWriteAccessPromise = mayNeedProjectWriteAccess
    ? startEarly(userHasProjectWriteAccess(challenge.projectId, currentUser))
    : null;
  // whitelist, groups and full-access checks run concurrently; the first failing check
  // in this order determines the error, as with the former sequential checks
  const [, , isUserHasFullAccess] = await resolveAllInOrder([
    ensureChallengeWhitelistAccess(currentUser, challenge.id),
    // check groups authorization
    ensureAccessibleByGroupsAccess(currentUser, challenge),
    // check full access
    userHasFullAccess(challenge.id, currentUser.userId, challengeResources),
  ]);
  if (mayNeedProjectWriteAccess && !isUserHasFullAccess) {
    let hasProjectWriteAccess = await projectWriteAccessPromise;
    if (!hasProjectWriteAccess) {
      // before denying, make sure a cached project did not hide a just-added membership
      hasProjectWriteAccess = await userHasProjectWriteAccess(challenge.projectId, currentUser, {
        refreshOnDeny: true,
      });
    }
    if (!hasProjectWriteAccess) {
      throw new errors.ForbiddenError(
        "Only M2M, admin, challenge's copilot, users with full access, or project members with write/full/copilot access can perform modification.",
      );
    }
  }
}

/**
 * Calculate the sum of prizes.
 *
 * @param {Array} prizes the list of prize
 * @returns {Number} the result prize
 */
function sumOfPrizes(prizes) {
  let sum = 0;
  if (!prizes.length) {
    return sum;
  }
  for (const prize of prizes) {
    sum += prize.value;
  }
  return sum;
}

/**
 * Get group by id, with oldId fallback for backward compatibility.
 * @param {String} groupId the group id or oldId
 * @returns {Promise<Object>} the group
 */
async function getGroupById(groupId) {
  const normalizedGroupId = _.toString(groupId || "").trim();
  if (!normalizedGroupId) {
    return;
  }

  const token = await m2mHelper.getM2MToken();
  const requestHeaders = { Authorization: `Bearer ${token}` };
  try {
    const result = await axios.get(
      `${config.GROUPS_API_URL}/${encodeURIComponent(normalizedGroupId)}`,
      {
        headers: requestHeaders,
      },
    );
    return result.data;
  } catch (err) {
    const status = _.get(err, "response.status");
    if (status !== HttpStatus.NOT_FOUND) {
      throw err;
    }
  }

  try {
    const result = await axios.get(config.GROUPS_API_URL, {
      headers: requestHeaders,
      params: {
        page: 1,
        perPage: 1,
        oldId: normalizedGroupId,
      },
    });
    const groups = _.get(result, "data", []);
    if (groups.length > 0) {
      return groups[0];
    }
  } catch (err) {
    const status = _.get(err, "response.status");
    if (status !== HttpStatus.NOT_FOUND) {
      throw err;
    }
  }
}

/**
 * Get challenge submissions
 * @param {String} challengeId the challenge id
 * @returns {Promise<Array>} the submission
 */
async function getChallengeSubmissions(challengeId) {
  const token = await m2mHelper.getM2MToken();
  console.log(`Token: ${token}`);
  let allSubmissions = [];
  // get search is paginated, we need to get all pages' data
  let page = 1;
  while (true) {
    const result = await axios.get(`${config.SUBMISSIONS_API_URL}?challengeId=${challengeId}`, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        page,
        perPage: 100,
      },
    });
    const ids = result.data.data || [];
    if (ids.length === 0) {
      break;
    }
    allSubmissions = allSubmissions.concat(ids);
    page += 1;
    if (result.data.meta.totalPages && page > result.data.meta.totalPages) {
      break;
    }
  }
  return allSubmissions;
}

/**
 * Get AI review config for challenge.
 * @param {String} challengeId the challenge id
 * @returns {Promise<Object|null>} AI review config or null when not found
 */
async function getAIReviewConfigByChallengeId(challengeId) {
  const token = await m2mHelper.getM2MToken();
  const reviewsApiBaseUrl = _.trimEnd(
    config.REVIEWS_API_URL || "https://api.topcoder-dev.com",
    "/",
  );

  try {
    const result = await axios.get(`${reviewsApiBaseUrl}/v6/ai-review/configs/${challengeId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return result.data || null;
  } catch (err) {
    if (_.get(err, "response.status") === HttpStatus.NOT_FOUND) {
      return null;
    }
    throw err;
  }
}

/**
 * Get review summations for a challenge
 * @param {String} challengeId the challenge ID
 * @returns {Promise<Array>}
 */
async function getReviewSummations(challengeId) {
  const token = await m2mHelper.getM2MToken();
  let allReviewSummations = [];
  let page = 1;
  while (true) {
    const result = await axios.get(
      `${config.REVIEW_SUMMATIONS_API_URL}?challengeId=${challengeId}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        params: {
          page,
          perPage: 500,
        },
      },
    );
    const reviewSummations = result.data.data || [];
    if (reviewSummations.length === 0) {
      break;
    }
    allReviewSummations = allReviewSummations.concat(reviewSummations);
    page += 1;
    if (result.data.meta.totalPages && page > result.data.meta.totalPages) {
      break;
    }
  }
  return allReviewSummations;
}

/**
 * Get a member profile by ID.
 * @param {String} userId the user ID
 * @returns {Promise<Object>} the matching member profile, or an empty object
 * @throws {Error} when authentication or the Members API request fails
 */
async function getMemberById(userId) {
  const token = await m2mHelper.getM2MToken();
  const res = await axios.get(`${config.MEMBERS_API_URL}?userId=${userId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.data.length > 0) return res.data[0];
  return {};
}

/**
 * Get member by handle
 * @param {String} handle the user handle
 * @returns {Object}
 */
async function getMemberByHandle(handle) {
  const token = await m2mHelper.getM2MToken();
  const res = await axios.get(`${config.MEMBERS_API_URL}/${handle}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data || {};
}

/**
 * Get members by handles
 * @param {Array<String>} handles the user handle
 * @returns {Object}
 */
async function getMembersByHandles(handles) {
  const token = await m2mHelper.getM2MToken();
  const res = await axios.get(
    `${config.MEMBERS_API_URL}/?fields=handle&handlesLower=["${_.join(handles, '","')}"]`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  return res.data;
}

/**
 * Get standard skills by ids. Skills returned by the API are cached per skill id
 * for LOOKUP_CACHE.STANDARDIZED_SKILLS_TTL seconds; only ids missing from the
 * cache are requested. Unknown ids are not cached.
 * @param {Array<String>} ids the skills ids
 * @returns {Object}
 */
async function getStandSkills(ids) {
  if (!standardizedSkillsCache.isEnabled() || _.isEmpty(ids)) {
    return fetchStandSkills(ids);
  }
  const cachedSkills = [];
  const missingIds = [];
  _.uniq(ids || []).forEach((id) => {
    const cached = standardizedSkillsCache.get(id);
    if (_.isUndefined(cached)) {
      missingIds.push(id);
    } else {
      cachedSkills.push(cached);
    }
  });
  if (missingIds.length === 0) {
    return cachedSkills;
  }
  const fetchedSkills = await fetchStandSkills(missingIds);
  _.each(fetchedSkills, (skill) => {
    if (skill && !_.isNil(skill.id)) {
      standardizedSkillsCache.set(skill.id, skill);
    }
  });
  return _.concat(cachedSkills, fetchedSkills);
}

/**
 * Fetch standard skills by ids from the standardized-skills API (uncached).
 * @param {Array<String>} ids the skills ids
 * @returns {Promise<Array<Object>>} the skills
 */
async function fetchStandSkills(ids) {
  const queryBatches = [];
  const skillIdArg = "&skillId=";
  let queryString = "disablePagination=true";

  for (const id of ids) {
    const enid = encodeURIComponent(id);
    // When many skill ids, the query string will exceed 2048 limit
    if (queryString.length + skillIdArg.length + enid.length < 2048) {
      queryString += skillIdArg + enid;
    } else {
      queryBatches.push(queryString);
      queryString = "disablePagination=true" + skillIdArg + enid;
    }
  }
  queryBatches.push(queryString);

  const skillDataPromises = [];
  for (const batch of queryBatches) {
    skillDataPromises.push(
      (async () => {
        const requestUrl = `${config.API_BASE_URL}/v5/standardized-skills/skills?${batch}`;
        logger.debug(`helper.getStandSkills: GET ${requestUrl}`);
        try {
          const res = await axios.get(requestUrl);
          logger.debug(
            `helper.getStandSkills: response status ${res.status} (items=${
              _.get(res, "data.length", 0) || 0
            })`,
          );
          return res.data;
        } catch (err) {
          logger.debug(
            `helper.getStandSkills: error fetching skills batch - status ${_.get(
              err,
              "response.status",
              "n/a",
            )}: ${err.message}`,
          );
          throw err;
        }
      })(),
    );
  }

  const data = await Promise.all(skillDataPromises);
  return _.concat(...data);
}

/**
 * Finds standardized skills whose names contain a member-entered search term.
 * The endpoint is public and performs a case-insensitive match, so Challenge
 * API can translate display names into the skill ids stored in ChallengeSkill.
 *
 * @param {String} term skill-name fragment.
 * @param {Number} size maximum number of matching skills to return.
 * @returns {Promise<Array<Object>>} matching standardized skill summaries.
 * @throws Propagates standardized-skills API and network errors.
 */
async function searchStandSkills(term, size = 100) {
  const normalizedTerm = _.toString(term).trim();
  if (!normalizedTerm) {
    return [];
  }

  const boundedSize = Math.max(1, Math.min(Number(size) || 100, 100));
  const requestUrl = `${config.API_BASE_URL}/v5/standardized-skills/skills/fuzzymatch`
    + `?term=${encodeURIComponent(normalizedTerm)}&size=${boundedSize}`;
  logger.debug(`helper.searchStandSkills: GET ${requestUrl}`);
  const res = await axios.get(requestUrl);
  return Array.isArray(res.data) ? res.data : [];
}

/**
 * Send self service notification
 * @param {String} type the notification type
 * @param {Array} recipients the array of recipients in { userId || email || handle } format
 * @param {Object} data the data
 */
async function sendSelfServiceNotification(type, recipients, data) {
  try {
    await postBusEvent(constants.Topics.Notifications, {
      notifications: [
        {
          serviceId: "email",
          type,
          details: {
            from: config.EMAIL_FROM,
            recipients: [...recipients],
            cc: [...constants.SelfServiceNotificationSettings[type].cc],
            data: {
              ...data,
              supportUrl: `${config.SELF_SERVICE_APP_URL}/support`,
            },
            sendgridTemplateId: constants.SelfServiceNotificationSettings[type].sendgridTemplateId,
            version: "v3",
          },
        },
      ],
    });
  } catch (e) {
    logger.debug(`Failed to post notification ${type}: ${e.message}`);
  }
}

/**
 * Resolve a member's IANA timezone from the city and country in their primary address.
 * The first city-timezones match and profile app country/city fallback are used.
 * @param {Object} memberData the member profile returned by the Members API
 * @returns {String} a valid IANA timezone, or UTC when the location cannot be resolved
 */
function getMemberTimezone(memberData) {
  const city = _.get(memberData, "addresses[0].city");
  if (!city) {
    return "UTC";
  }

  try {
    const matches = cityTimezones.lookupViaCity(String(city).trim());
    let timezone = _.get(matches, "[0].timezone");

    if (!timezone) {
      const countryCode = memberData.homeCountryCode || memberData.competitionCountryCode;
      const country = countryCode
        ? _.get(cityTimezones.findFromIsoCode(countryCode), "[0].country")
        : null;
      timezone = country ? `${country}/${String(city).trim()}` : null;
    }

    return timezone && momentTimezone.tz.zone(timezone) ? timezone : "UTC";
  } catch (e) {
    return "UTC";
  }
}

/**
 * Format a phase change timestamp in the member's local timezone.
 * This value is displayed in phase notification emails.
 * @param {String|Date} at the instant when the phase opened or closed
 * @param {Object} memberData the recipient's member profile
 * @returns {String} the localized timestamp in `MMMM DD, YYYY HH:mm z` format
 */
function formatLocalizedPhaseTime(at, memberData) {
  return momentTimezone(at)
    .tz(getMemberTimezone(memberData))
    .format("MMMM DD, YYYY HH:mm z");
}

/**
 * Build payload for a phase change email notification.
 * @param {Object} options phase notification values
 * @param {String} options.challengeId the challenge ID
 * @param {String} options.challengeName the challenge name
 * @param {String} options.phaseName the challenge phase name
 * @param {String} options.operation the phase operation: open, close, or reopen
 * @param {String|Date} options.at the phase change timestamp used when no localization is supplied
 * @param {String} options.localizedTime the phase change timestamp localized for the recipient
 * @returns {Object} template data for the recipient's phase notification email
 */
function buildPhaseChangeEmailData({
  challengeId,
  challengeName,
  phaseName,
  operation,
  at,
  localizedTime,
}) {
  const isOpen = operation === "open" || operation === "reopen";
  const isClose = operation === "close";
  const displayedTime = localizedTime || at;
  const phaseChange = `${phaseName} ${isClose ? "Closed" : "Open"}`;

  return {
    challengeURL: `${config.CHALLENGE_URL}/${challengeId}`,
    challengeName,
    phaseOpen: isOpen ? phaseName : null,
    phaseOpenDate: isOpen ? displayedTime : null,
    phaseClose: isClose ? phaseName : null,
    phaseCloseDate: isClose ? displayedTime : null,
    localized_time: displayedTime,
    phase_change: phaseChange,
    support: config.SUPPORT_APP_URL,
    supportUrl: config.SUPPORT_APP_URL,
  };
}

/**
 * Send phase change notification.
 * Publishes one email event per recipient so member email addresses are never
 * shared in a single To field. A failed publish is logged and does not stop the
 * remaining recipients from being notified.
 * @param {String} type the notification type
 * @param {Array} recipients the array of recipients emails
 * @param {Object} data the data
 */
async function sendPhaseChangeNotification(type, recipients, data) {
  try {
    const settings = constants.PhaseChangeNotificationSettings?.[type];

    if (!settings) {
      logger.debug(`sendPhaseChangeNotification: unknown type ${type}`);
      return;
    }

    if (!settings.sendgridTemplateId) {
      logger.debug(
        `sendPhaseChangeNotification: sendgridTemplateId not configured for type ${type}`,
      );
      return;
    }
    const safeRecipients = Array.isArray(recipients) ? recipients.filter(Boolean) : [];

    if (!safeRecipients.length) {
      logger.debug(`sendPhaseChangeNotification: no recipients for type ${type}`);
      return;
    }

    for (const recipient of safeRecipients) {
      try {
        await postBusEvent("external.action.email", {
          from: config.EMAIL_FROM,
          replyTo: config.EMAIL_FROM,
          recipients: [recipient],
          data: data,
          sendgrid_template_id: settings.sendgridTemplateId,
          version: "v3",
        });
      } catch (e) {
        logger.debug(`Failed to post notification ${type} to a recipient: ${e.message}`);
      }
    }
  } catch (e) {
    logger.debug(`Failed to post notification ${type}: ${e.message}`);
  }
}

/**
 * Submit a request to zendesk
 * @param {Object} request the request
 */
async function submitZendeskRequest(request) {
  try {
    const res = await axios.post(
      `${config.ZENDESK_API_URL}/api/v2/requests`,
      {
        request: {
          ...request,
        },
      },
      {
        auth: {
          username: `${request.requester.email}/token`,
          password: config.ZENDESK_API_TOKEN,
        },
      },
    );
    return res.data || {};
  } catch (e) {
    logger.debug(`Failed to submit request: ${e.message}`);
    throw e;
  }
}

function getFromInternalCache(key) {
  return internalCache.get(key);
}

function setToInternalCache(key, value) {
  internalCache.set(key, value);
}

function flushInternalCache() {
  internalCache.flushAll();
}

// remove null property from ret (recursively)
function removeNullProperties(obj) {
  if (typeof obj !== "object" || obj === null || obj instanceof Date) {
    return obj;
  }

  // Handle arrays (map recursively)
  if (Array.isArray(obj)) {
    return obj.map(removeNullProperties).filter((item) => item !== null);
  }

  // Handle objects (remove null properties recursively)
  const result = {};
  for (const key in obj) {
    if (obj.hasOwnProperty(key)) {
      const value = removeNullProperties(obj[key]);
      if (value !== null) {
        result[key] = value;
      }
    }
  }
  return result;
}

module.exports = {
  wrapExpress,
  autoWrapExpress,
  setResHeaders,
  checkIfExists,
  toString,
  downloadFromFileStack,
  downloadFromS3,
  deleteFromS3,
  getChallengeResources,
  getChallengeResourcesCount,
  createResource,
  getUserGroups,
  ensureNoDuplicateOrNullElements,
  dedupeChallengeTerms,
  postBusEvent,
  calculateChallengeEndDate,
  listResourcesByMemberAndChallenge,
  getProjectDefaultTerms,
  validateChallengeTerms,
  expandWithSubGroups,
  getCompleteUserGroupTreeIds,
  expandWithParentGroups,
  getResourceRoles,
  shouldApplyChallengeWhitelist,
  getChallengeWhitelistAccessFilter,
  canAccessChallengeByWhitelist,
  ensureChallengeWhitelistAccess,
  ensureAccessibleByGroupsAccess,
  getTaskInfo,
  syncTaskAssignmentFromResources,
  ensureUserCanViewChallenge,
  ensureUserCanModifyChallenge,
  userHasFullAccess,
  userHasProjectWriteAccess,
  userHasProjectManagerAccess,
  sumOfPrizes,
  getProjectIdByRoundId,
  getGroupById,
  getChallengeSubmissions,
  getAIReviewConfigByChallengeId,
  getReviewSummations,
  getMemberById,
  createSelfServiceProject,
  activateProject,
  cancelProject,
  getProjectPayment,
  capturePayment,
  cancelPayment,
  generateChallengePayments,
  rerateChallengeSubmitterRatings,
  sendSelfServiceNotification,
  getMemberByHandle,
  getMembersByHandles,
  getStandSkills,
  searchStandSkills,
  submitZendeskRequest,
  updateSelfServiceProjectInfo,
  getFromInternalCache,
  setToInternalCache,
  flushInternalCache,
  flushLookupCaches,
  resolveAllInOrder,
  startEarly,
  removeNullProperties,
  getMemberTimezone,
  formatLocalizedPhaseTime,
  buildPhaseChangeEmailData,
  sendPhaseChangeNotification,
};

logger.buildService(module.exports);
