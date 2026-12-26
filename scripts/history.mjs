// Test fixtures must use the source that produced each save format. Never
// substitute today's player or a branch name when an archive is missing.
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'

export const flatRevision = '93782b61f4d8bbf9ed053a74699d96744f434d23'
const flatTree = 'e329b95aed138c4f7f3c52cafa8aa0e0e57abe3e'
const threeSlotRevision = 'e75ec539aab16c718b8a94acbe549ba86bb66b87'
const threeSlotTree = '3546655f2e5198bff3f2ddf497139325b78a85e3'

export function writerHistory(root = join(import.meta.dirname, '..')) {
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1'}
  function git(args, output = 'pipe') {
    return execFileSync('git', args, {cwd: root, env, encoding: 'utf8',
      stdio: ['ignore', output, 'ignore'], maxBuffer: 16 << 20})
  }
  try {
    if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false')
      throw Error('Shallow checkout')
    // Walk HEAD only. A dangling commit or an unrelated local branch is
    // insufficient. A squash can change the commit ID but never the tree.
    const history = git(['rev-list', '--no-commit-header', '--format=%H %T', 'HEAD'])
      .trim().split('\n').map(line => line.split(' '))
    const flat = history.find(([id, tree]) => id === flatRevision && tree === flatTree)
    const slots = history.find(([id, tree]) => id === threeSlotRevision && tree === threeSlotTree)
      ?? history.find(([, tree]) => tree === threeSlotTree)
    if (!flat || !slots) throw Error('Missing writer')
    git(['merge-base', '--is-ancestor', flat[0], slots[0]])
    // A tree ID alone does not prove all blobs are present in a partial clone.
    for (const [revision] of [flat, slots]) git(['archive', '--format=tar', revision], 'ignore')
    return {
      flat: {revision: flat[0], tree: flatTree},
      threeSlot: {revision: slots[0], tree: threeSlotTree}
    }
  } catch (cause) {
    throw Error('Cannot read both historical Tames writers. Use a complete clone with the original history.', {cause})
  }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(writerHistory())) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
