import fs from 'node:fs'
import {join, resolve} from 'node:path'
import {inspectSource, inspectTree} from '../inspect-content.mjs'
import {run, root, scratch, sha256} from './bundle.mjs'

// Package the same build inputs for a Homebrew source install and its bottle.
export function sourceArchive(version, directory) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !directory)
    throw Error('Supply a version such as 1.0.0 and a new output directory.')
  if (run('git',['status','--porcelain'])) throw Error('Commit changes before preparing source.')
  run(process.execPath,['scripts/verify-layout.mjs'])
  inspectSource(root)
  const revision = run('git',['rev-parse','HEAD'])
  const name = 'tames-' + version
  const file = name + '.tar.gz'
  const out = resolve(directory)
  fs.mkdirSync(out,{mode:0o700})
  const path = join(out,file)
  run('git',['archive','--format=tar.gz','--prefix='+name+'/','--output='+path,revision,'--',
    '.node-version','package.json','package-lock.json','build-core.sh','terminal.mjs','src','native',
    'scripts/build.mjs','scripts/inputs.mjs','scripts/history.mjs','scripts/verify-layout.mjs',
    'scripts/distribution/bundle.mjs','docs/DISTRIBUTION.md'])
  scratch(tmp => {
    run('tar',['xzf',path,'-C',tmp])
    inspectTree(join(tmp,name),'archive')
  })
  const digest = sha256(path)
  fs.writeFileSync(join(out,'SHA256SUMS'),digest + '  ' + file + '\n')
  return {revision,version,file,digest,out}
}

if (import.meta.main) console.log(sourceArchive(...process.argv.slice(2)))
