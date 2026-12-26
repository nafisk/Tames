// ABI 3 fixtures include the original flat checkpoint API. Keep these
// low-level test calls out of the installed launcher and diagnostic tools.
import {probeBuild} from '../../src/systems/mgba/load.mjs'
export {loadSound, mgba, openGame} from '../../src/systems/mgba/load.mjs'
export {restoreCheckpoint} from '../../src/systems/mgba/mgba.mjs'
export const nativeBuild = () => probeBuild('gba').build
