import {describe, expect, it} from 'vitest'
import {EXPECTED_OPERATOR_ROUTES} from '../web/operator-route-smoke.js'
import {OPERATOR_CONTRACT_ROUTES} from './index.js'

function keys(routes: readonly {readonly method: string; readonly path: string}[]): string[] {
  return routes.map(route => `${route.method} ${route.path}`).toSorted()
}

describe('OPERATOR_CONTRACT_ROUTES', () => {
  it('lists exactly the routes the gateway serves', () => {
    // #given the contract's route list and the gateway's route inventory (the smoke list, which server.test.ts pins
    // to the routes buildOperatorApp registers)
    const contract = keys(OPERATOR_CONTRACT_ROUTES)
    const served = keys(EXPECTED_OPERATOR_ROUTES)

    // #when the two are compared
    const servedButNotInContract = served.filter(key => contract.includes(key) === false)
    const inContractButNotServed = contract.filter(key => served.includes(key) === false)

    // #then neither side has a route the other lacks
    expect(servedButNotInContract).toEqual([])
    expect(inContractButNotServed).toEqual([])
  })

  it('has no duplicate entries', () => {
    // #given the contract's route list
    const contract = keys(OPERATOR_CONTRACT_ROUTES)

    // #when deduplicated
    // #then nothing is lost
    expect(new Set(contract).size).toBe(contract.length)
  })

  it('names POST /operator/dispatch', () => {
    // #given the contract's route list
    // #when searched for the dispatch route
    // #then it is present (the route the list was added for)
    expect(keys(OPERATOR_CONTRACT_ROUTES)).toContain('POST /operator/dispatch')
  })
})
