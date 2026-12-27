/**
 * This service provides operations of support requests.
 */

const _ = require("lodash");
const Joi = require("joi");
const config = require("config");
const helper = require("../common/helper");
const logger = require("../common/logger");

/**
 * Create a request in zendesk
 * @param {Object} currentUser the signed-in member (the route requires a user JWT)
 * @param {Object} request the request
 * @returns {Object} the search result
 */
async function createRequest(currentUser, request) {
  let subject;
  if (request.isSelfService) {
    subject = "Self-Service customer support request";
  } else {
    subject = "General support request";
  }
  if (request.challengeId) {
    subject += ` for Challenge ID: ${request.challengeId}`;
  }
  return helper.submitZendeskRequest({
    requester: {
      name: `${request.firstName} ${request.lastName}`,
      email: request.email,
    },
    subject,
    comment: {
      body: withSubmitter(request.question, currentUser),
    },
    priority: config.ZENDESK_DEFAULT_PRIORITY,
    ...(request.isSelfService && config.ZENDESK_CUSTOM_FIELD_TAG_ID
      ? {
          custom_fields: [
            {
              id: _.toNumber(config.ZENDESK_CUSTOM_FIELD_TAG_ID),
              value: "self_service",
            },
          ],
        }
      : {}),
  });
}

/**
 * Appends the signed-in member's identity so support staff can see who opened the ticket,
 * whatever requester email was entered.
 * @param {String} question the question text
 * @param {Object} currentUser the authenticated user
 * @returns {String} the ticket body
 */
function withSubmitter(question, currentUser) {
  const handle = _.get(currentUser, "handle");
  const userId = _.get(currentUser, "userId");
  if (!handle && !userId) {
    return question;
  }
  return `${question}\n\n---\nSubmitted by Topcoder member ${handle || "(unknown handle)"} (user ID ${userId || "unknown"})`;
}

createRequest.schema = {
  currentUser: Joi.any(),
  request: Joi.object().keys({
    challengeId: Joi.optionalId(),
    email: Joi.string().email().required(),
    firstName: Joi.string().required(),
    lastName: Joi.string().required(),
    isSelfService: Joi.boolean(),
    question: Joi.string().required(),
  }),
};

module.exports = {
  createRequest,
};

logger.buildService(module.exports);
