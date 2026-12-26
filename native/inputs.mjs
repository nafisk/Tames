import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

export function verifyInputs(root) {
  const read=path=>readFileSync(join(root,path),'utf8')
  const node=read('.node-version').trim()
  const pkg=JSON.parse(read('package.json'))
  const {packages}=JSON.parse(read('package-lock.json'))
  if (process.platform!=='darwin' || process.arch!=='arm64')
    throw Error('Use an Apple silicon Mac and arm64 Node.')
  if (process.versions.node!==node || pkg.engines.node!==node || packages[''].engines.node!==node)
    throw Error('Use the pinned Node version '+node+'.')
  const version=pkg.dependencies['@opentui/core']
  for (const name of ['@opentui/core','@opentui/core-darwin-arm64']) {
    const dir='node_modules/'+name
    const installed=JSON.parse(read(dir+'/package.json'))
    if (!/^\d+\.\d+\.\d+$/.test(version) || packages[''].dependencies['@opentui/core']!==version ||
        packages[dir]?.version!==version || !packages[dir]?.integrity || installed.version!==version ||
        installed.name!==name) throw Error('Run npm ci --ignore-scripts in a fresh source folder.')
  }
}

if (import.meta.main) {
  verifyInputs(fileURLToPath(new URL('../',import.meta.url)))
  // Exercise the actual platform library before replacing a working bridge.
  const {measureEditText}=await import('@opentui/core')
  if (measureEditText('Tames',{widthMethod:'unicode'})!==5) throw Error('OpenTUI failed its startup check.')
}
