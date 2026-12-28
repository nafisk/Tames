import fs from 'node:fs'
import {join} from 'node:path'
import {run, scratch, sha256} from './bundle.mjs'
import {formula} from './formula.mjs'
import {sourceArchive} from './source.mjs'

// Always regenerate from the local commit. A manifest alongside a download
// cannot establish that it is the archive reviewed for this tag.
function prepare(version, directory, dryRun) {
  const source = sourceArchive(version, directory)
  fs.mkdirSync(join(source.out,'Formula'))
  fs.writeFileSync(join(source.out,'Formula/tames.rb'),formula(source))
  fs.writeFileSync(join(source.out,'revision.txt'),source.revision + '\n' +
    (dryRun ? 'Local rehearsal only' : 'v' + version) + '\n')
  run('ruby',['-c',join(source.out,'Formula/tames.rb')])
  return source
}

function main([mode, version, directory, ...extra]) {
  if (!['--dry-run','--tag','--check'].includes(mode) || !/^\d+\.\d+\.\d+$/.test(version) ||
      !directory || extra.length) throw Error('Expected --dry-run, --tag or --check followed by VERSION DIRECTORY.')
  if (mode !== '--dry-run') {
    const tag = run('git',['rev-parse','--verify','refs/tags/v'+version+'^{commit}'])
    if (tag !== run('git',['rev-parse','HEAD'])) throw Error('Check out the exact reviewed version tag.')
  }
  if (mode === '--check') {
    scratch(tmp => {
      const source = prepare(version,join(tmp,'fresh'),false)
      for (const file of [source.file,'SHA256SUMS','Formula/tames.rb','revision.txt'])
        if (sha256(join(source.out,file)) !== sha256(join(directory,file)))
          throw Error('Release file differs from the tag: ' + file)
    })
    console.log('Checked the archive, checksum and formula against v' + version)
  } else {
    const source = prepare(version,directory,mode === '--dry-run')
    console.log(source.file,source.digest,'\nPrepared in',source.out)
  }
  console.log('Local only. Release approval and a clean Mac check are separate.')
}

try { main(process.argv.slice(2)) }
catch (error) { console.error(error.message); process.exitCode = 1 }
