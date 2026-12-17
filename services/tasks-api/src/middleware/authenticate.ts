// tasks-api — this service's binding to the shared authenticator.
//
// The AUTHENTICATION LOGIC lives once, in @sindustries/service-auth. This
// file is only the TASKS-API CONFIG: the machine-credential store, the Clerk
// issuer, the subject allow-list, the authorized parties, and the wording
// this service uses when a valid person is not allowed in.
//
// The values are unchanged by the extraction. tasks-api still reads
// TASKS_API_APPROVAL_SERVICE_CREDENTIALS, TASKS_API_CLERK_ISSUER,
// TASKS_API_CLERK_AUTHORIZED_USERS, TASKS_API_CLERK_AUTHORIZED_PARTIES,
// CLERK_JWT_KEY and CLERK_SECRET_KEY, and the request principal shape
// (`req.user`) is the same one the routes already read.
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md
// Task: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d

import { createAuthenticator } from '@sindustries/service-auth';
import { config } from '../config/index.ts';

const authenticator = createAuthenticator({
  serviceCredentials: config.TASKS_API_APPROVAL_SERVICE_CREDENTIALS,
  serviceCredentialsName: 'TASKS_API_APPROVAL_SERVICE_CREDENTIALS',
  clerk: {
    issuer: config.TASKS_API_CLERK_ISSUER,
    authorizedUsers: config.TASKS_API_CLERK_AUTHORIZED_USERS,
    authorizedParties: config.TASKS_API_CLERK_AUTHORIZED_PARTIES,
    jwtKey: config.CLERK_JWT_KEY,
    secretKey: config.CLERK_SECRET_KEY
  },
  forbiddenMessage: 'This account is not authorized for Tasks'
});

export const { resolvePrincipal, authenticateRequest } = authenticator;

export { AuthenticationFailure } from '@sindustries/service-auth';
export type { AuthPrincipal } from '@sindustries/service-auth';
