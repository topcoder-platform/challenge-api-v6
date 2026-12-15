/**
 * The application entry point for mock API
 */

const express = require('express')
const cors = require('cors')
const config = require('config')
const winston = require('winston')
const _ = require('lodash')
const { v4: uuid } = require('uuid');
const crypto = require('crypto')
const jwt = require('jsonwebtoken')

let prisma

/**
 * Returns the compiled Challenge API Prisma client for DB-backed mock routes.
 *
 * Static mock endpoints do not need database configuration, so the client is
 * initialized only when the member-challenge lookup route is called.
 *
 * @returns {import('@prisma/client').PrismaClient} the shared Prisma client
 * @throws {Error} when the existing DATABASE_URL setting is unavailable or
 * Prisma cannot initialize its PostgreSQL adapter
 */
function getPrismaClient() {
  if (!prisma) {
    prisma = require('../dist/src/common/prisma').getClient()
  }
  return prisma
}

const app = express()
app.set('port', config.PORT)

app.use(cors())

const groups = {
  '33ba038e-48da-487b-96e8-8d3b99b6d181': {
    id: '33ba038e-48da-487b-96e8-8d3b99b6d181',
    name: 'group1',
    description: 'desc1',
    privateGroup: false,
    selfRegister: true,
    domain: 'domain1'
  },
  '33ba038e-48da-487b-96e8-8d3b99b6d182': {
    id: '33ba038e-48da-487b-96e8-8d3b99b6d182',
    name: 'group2',
    description: 'desc2',
    privateGroup: true,
    selfRegister: false,
    domain: 'domain2'
  }
}

// create resources
app.post('/v5/resources', (req, res) => {
  // let's directly return 200 now.
  winston.debug(`creating challenge resources`)
  res.json({})
})

// get resource roles. Return roles with full write access
app.get('/v5/resource-roles', (req, res) => {
  res.json([{
    id: '10ba038e-48da-487b-96e8-8d3b99b6d18a',
    fullWriteAccess: true
  }, {
    id: '10ba038e-48da-487b-96e8-8d3b99b6d18a',
    fullWriteAccess: true
  }])
})

// get challenge resources
app.get('/v5/resources', (req, res) => {
  winston.debug(`query: ${JSON.stringify(req.query, null, 2)}`)
  if (Number(req.query.page) > 1) {
    res.json([])
    return
  }
  const challengeId = req.query.challengeId
  winston.info(`Get resources of challenge id ${challengeId}`)

  const memberId = req.query.memberId

  const resources = [{
    id: '22ba038e-48da-487b-96e8-8d3b99b6d181',
    challengeId,
    memberId: '251280',
    memberHandle: 'denis', // normal user
    roleId: '10ba038e-48da-487b-96e8-8d3b99b6d18a'
  }, {
    id: '22ba038e-48da-487b-96e8-8d3b99b6d182',
    challengeId,
    memberId: '151743',
    memberHandle: 'Ghostar', // copilot
    roleId: '10ba038e-48da-487b-96e8-8d3b99b6d18b'
  }, {
    // submitter & winner
    id: '22ba038e-48da-487b-96e8-8d3b99b6d183',
    challengeId,
    memberId: '12345678',
    memberHandle: 'thomaskranitsas',
    roleId: '732339e7-8e30-49d7-9198-cccf9451e221'
  }, {
    // additional submitter resource
    id: '22ba038e-48da-487b-96e8-8d3b99b6d184',
    challengeId,
    memberId: '9876543',
    memberHandle: 'tonyj',
    roleId: '732339e7-8e30-49d7-9198-cccf9451e221'
  }, {
    id: '22ba038e-48da-487b-96e8-8d3b99b6d185',
    challengeId,
    memberId: '3456789',
    memberHandle: 'nathanael',
    roleId: '732339e7-8e30-49d7-9198-cccf9451e221'
  }]

  let ret
  if (memberId) {
    // filter with memberId
    ret = _.filter(resources, r => r.memberId === memberId)
  } else {
    ret = resources
  }

  winston.info(`Challenge resources: ${JSON.stringify(resources, null, 4)}`)
  res.json(ret)
})

// get challenges member can access to
app.get('/v5/resources/:memberId/challenges', (req, res) => {
  const memberId = req.params.memberId
  if (memberId === '40309246' || memberId === '151743') {
    Promise.resolve()
      .then(() => getPrismaClient().challenge.findMany())
      .then(result => {
        const ret = []
        for (const element of result) {
          if (memberId === '151743') {
            if (element.createdBy === 'Ghostar') {
              ret.push(element.id)
            }
          } else {
            ret.push(element.id)
          }
        }
        res.json(ret)
      })
      .catch(e => {
        winston.error(e)
        res.json([])
      })
  } else {
    res.json([])
  }
})

let projectIdSeed = 3456;
// create project
app.post('/v5/projects', (req, res) => {
  // directly return result with id
  projectIdSeed += 1
  res.json({ id: projectIdSeed })
})

// get project by id
app.get('/v5/projects/:projectId', (req, res) => {
  const projectId = req.params.projectId
  if (projectId === '200') {
    res.status(403).send({
      id: '6e97fe68-f89c-4c45-b25b-d17933a3c4b9',
      result: {
        success: false,
        status: 403,
        content: { message: 'You do not have permissions to perform this action' }
      }
    })
  } else {
    // Return a valid response for any project ID (except the forbidden one)
    res.json({
      projectId,
      directProjectId: parseInt(projectId) + 1,
      terms: ['0fcb41d1-ec7c-44bb-8f3b-f017a61cd708', 'be0652ae-8b28-4e91-9b42-8ad00b31e9cb']
    })
  }
})

// get project billing info
app.get('/v5/projects/:projectId/billingAccount', (req, res) => {
  // let's return same billing info for now
  res.json({
    markup: 1,
    tcBillingAccountId: 'test-billing-account'
  })
})

// search groups
app.get('/v5/groups', (req, res) => {
  const page = Number(req.query.page || 1)
  const memberId = req.query.memberId || ''
  winston.info(`Search groups, page: ${page}, memberId: ${memberId}`)

  // only member id '151743' has groups
  let result
  if (page > 1 || memberId !== '151743') {
    result = []
  } else {
    result = [{
      id: '33ba038e-48da-487b-96e8-8d3b99b6d181',
      name: 'group1',
      description: 'desc1',
      privateGroup: false,
      selfRegister: true,
      domain: 'domain1'
    }, {
      id: '33ba038e-48da-487b-96e8-8d3b99b6d182',
      name: 'group2',
      description: 'desc2',
      privateGroup: true,
      selfRegister: false,
      domain: 'domain2'
    }]
  }

  winston.info(`Result: ${JSON.stringify(result, null, 4)}`)
  res.json(result)
})

// get group by id
app.get('/v5/groups/:groupId', (req, res) => {
  winston.info(`Find group, groupId: ${req.params.groupId}`)
  if (!groups[req.params.groupId]) {
    res.status(404).send({ message: `group ${req.params.groupId} not found` })
  }
  const result = groups[req.params.groupId]
  winston.info(`Result: ${JSON.stringify(result, null, 4)}`)
  res.json(result)
})

// terms API
app.get('/v5/terms/:termId', (req, res) => {
  const termId = req.params.termId
  winston.info(`Get terms of use details, termsId = ${termId}`)

  const terms = {
    '0fcb41d1-ec7c-44bb-8f3b-f017a61cd708': {
      id: '0fcb41d1-ec7c-44bb-8f3b-f017a61cd708',
      title: 'Competition Non-Disclosure Agreement',
      url: '',
      text: 'docusign NDA',
      docusignTemplateId: '0c5b7081-1fff-4484-a20f-824c97a03b9b',
      agreeabilityType: 'DocuSignable'
    },
    '8a0207fc-ac9b-47e7-af1b-81d1ccaf0afc': {
      id: '8a0207fc-ac9b-47e7-af1b-81d1ccaf0afc',
      title: 'Non-Agreeable Terms Test',
      url: 'www.example.com',
      text: 'You will need to request access to join these challenges.  Please email support@topcoder.com to request access.',
      agreeabilityType: 'Non-electronically-agreeable'
    },
    '453c7c5c-c872-4672-9e78-5162d70903d3': {
      id: '453c7c5c-c872-4672-9e78-5162d70903d3',
      title: 'test 1',
      url: '',
      text: 'sf sfsfsdfsd sdf',
      agreeabilityType: 'Electronically-agreeable'
    },
    '28841de8-2f42-486f-beac-21d46a832ab6': {
      id: '28841de8-2f42-486f-beac-21d46a832ab6',
      title: '2008 TCO Marathon Match Competition Official Rules',
      url: 'http://topcoder.com/mm-terms',
      text: 'Marathon Competition Official Rules and Regulations',
      agreeabilityType: 'Electronically-agreeable'
    },
    'fb7e4a66-03d3-4918-b328-b1f277b0590b': {
      id: 'fb7e4a66-03d3-4918-b328-b1f277b0590b',
      title: '2008 TCO Studio Competition Rules',
      url: 'http://topcoder.com/studio-terms',
      text: 'Studio Design Official Rules and Regulations',
      agreeabilityType: 'Electronically-agreeable'
    },
    '13bbb3cb-6779-4dc8-9787-26411dfb7925': {
      id: '13bbb3cb-6779-4dc8-9787-26411dfb7925',
      title: 'Open AIM Developer Challenge Rules',
      url: 'http://topcoder.com/open-aim-terms',
      text: 'OPEN AIM DEVELOPER CHALLENGE, POWERED BY TOPCODER - Powered by Topcoder',
      agreeabilityType: 'Electronically-agreeable'
    },
    'be0652ae-8b28-4e91-9b42-8ad00b31e9cb': {
      id: 'be0652ae-8b28-4e91-9b42-8ad00b31e9cb',
      title: 'Subcontractor Services Agreement 2009-09-02',
      url: 'http://www.topcoder.com/i/terms/Subcontractor+Services+Agreement+2009-09-02.pdf',
      text: 'Subcontractor Services Agreement 2009-09-02. This agreement is unavailable in text format.  Please download the PDF to read its contents',
      agreeabilityType: 'Non-electronically-agreeable'
    }
  }

  if (!_.isUndefined(terms[termId])) {
    winston.info(`Terms details : ${JSON.stringify(terms[termId])}`)
    res.json(terms[termId])
  } else {
    res.status(404).end()
  }
})

// Event Bus API
app.post('/v5/bus/events', (req, res) => {
  winston.info('Received bus events')
  res.status(200).json({})
})

app.get('/v6/reviewSummations', (req, res) => {
  const { challengeId } = req.query
  const page = Number(req.query.page || 1)
  const perPage = Number(req.query.perPage || 100)

  if (!challengeId) {
    res.status(400).json({ message: 'challengeId query parameter is required' })
    return
  }

  if (page > 1) {
    res.json({
      data: [],
      meta: {
        page,
        perPage,
        totalPages: 1
      }
    })
    return
  }

  const data = [
    {
      id: uuid(),
      challengeId,
      submitterId: '12345678',
      submitterHandle: 'thomaskranitsas',
      aggregateScore: 95.5,
      isFinal: true,
      createdAt: '2024-02-01T10:00:00.000Z'
    },
    {
      id: uuid(),
      challengeId,
      submitterId: '9876543',
      submitterHandle: 'tonyj',
      aggregateScore: 92.1,
      isFinal: true,
      createdAt: '2024-02-01T11:00:00.000Z'
    },
    {
      id: uuid(),
      challengeId,
      submitterId: '3456789',
      submitterHandle: 'nathanael',
      aggregateScore: 87.3,
      isFinal: true,
      createdAt: '2024-02-01T12:00:00.000Z'
    },
    {
      id: uuid(),
      challengeId,
      submitterId: '5555555',
      submitterHandle: 'spectator',
      aggregateScore: 90.0,
      isFinal: false,
      createdAt: '2024-02-01T13:00:00.000Z'
    }
  ]

  res.json({
    data,
    meta: {
      page,
      perPage,
      totalPages: 1
    }
  })
})

/**
 * Builds the M2M access token returned by the mock Auth0 endpoint.
 *
 * The token is signed at runtime so no credential is stored in source. It is
 * signed with AUTH_SECRET when the API under test shares that secret with the
 * mock; otherwise a per-process random secret is used.
 *
 * @returns {string} an HS256 client-credentials JWT with full challenge scopes
 */
function buildMockM2MToken() {
  const secret = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex')
  return jwt.sign({
    isMachine: true,
    scope: [
      'all:challenges',
      'all:challenge_types',
      'all:challenge_settings',
      'read:challenge_audit_logs',
      'all:challenge_phases',
      'all:timeline_templates',
      'all:challenge_attachments',
      'all:challenge_type_timeline_templates'
    ].join(' '),
    gty: 'client-credentials'
  }, secret, {
    algorithm: 'HS256',
    issuer: 'https://topcoder-dev.auth0.com/',
    audience: 'https://m2m.topcoder-dev.com/',
    subject: 'mock-api@clients',
    expiresIn: '24h'
  })
}

app.post('/v5/auth0', (req, res) => {
  winston.info('Received Auth0 request')
  res.status(200).json({ access_token: buildMockM2MToken() })
})

app.use((req, res) => {
  res.status(404).json({ error: 'route not found' })
})

app.use((err, req, res, next) => {
  winston.error(err)
  res.status(500).json({
    error: err.message
  })
})

app.listen(app.get('port'), () => {
  winston.info(`Express server listening on port ${app.get('port')}`)
})
