/**
 * The full inventory of operator routes the gateway supports, as part of the contract. A given deployment may not
 * serve all of them: the optional routes (dispatch and push among them) are mounted only when their dependencies are
 * configured.
 *
 * A route that exists must be listed here, so the contract cannot silently lag the surface (the dispatch route was
 * served for several releases before the contract named it). `routes.test.ts` pins this list to the gateway's own
 * route inventory (`EXPECTED_OPERATOR_ROUTES` in `web/operator-route-smoke.ts`), which `web/server.test.ts` pins to
 * the routes `buildOperatorApp` registers. Adding a route means adding it here, bumping the contract version and
 * giving it wire types.
 *
 * `path` is the Hono route pattern, so `:name` segments are path parameters.
 */

export interface OperatorContractRoute {
  readonly method: 'GET' | 'POST'
  readonly path: string
}

export const OPERATOR_CONTRACT_ROUTES = [
  {method: 'GET', path: '/operator/health'},
  {method: 'GET', path: '/operator/auth/github/start'},
  {method: 'GET', path: '/operator/auth/github/callback'},
  {method: 'POST', path: '/operator/auth/logout'},
  {method: 'GET', path: '/operator/session/csrf'},
  {method: 'GET', path: '/operator/session'},
  {method: 'GET', path: '/operator/repos'},
  {method: 'GET', path: '/operator/repos/:owner/:repo/threads'},
  {method: 'GET', path: '/operator/repos/:owner/:repo/threads/:threadId/messages'},
  {method: 'GET', path: '/operator/runs'},
  {method: 'POST', path: '/operator/runs'},
  {method: 'POST', path: '/operator/dispatch'},
  {method: 'GET', path: '/operator/runs/:runId/stream'},
  {method: 'POST', path: '/operator/runs/:runId/approvals/:requestId/decision'},
  {method: 'GET', path: '/operator/runs/:runId/approvals'},
  {method: 'POST', path: '/operator/runs/:runId/questions/:requestId/decision'},
  {method: 'GET', path: '/operator/runs/:runId/questions'},
  {method: 'POST', path: '/operator/runs/:runId/cancel'},
  {method: 'GET', path: '/operator/push/vapid-key'},
  {method: 'POST', path: '/operator/push/subscriptions'},
  {method: 'POST', path: '/operator/push/subscriptions/unsubscribe'},
  {method: 'GET', path: '/operator/push/subscriptions'},
] as const satisfies readonly OperatorContractRoute[]
