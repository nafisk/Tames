import {inventory} from './release-plan.mjs'
import {expectedSystems, verifySystems} from './verify-release.mjs'

if (import.meta.main) {
  verifySystems()
  console.log(JSON.stringify(inventory(undefined, expectedSystems),null,2))
}
