// Build the complete historical player outside the live checkout. Its modules,
// install and native output disappear with the test that owns this directory.
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {writerHistory} from '../../scripts/history.mjs'

const coreRevision = '0756cfb071bf1031b60777cfa02efa360a015c32'
const fingerprint = '8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d'

const root = join(import.meta.dirname, '../..')

function buildArchive(t, {revision, tree}) {
  const scratch = mkdtempSync(join(tmpdir(), 'tames-archive-'))
  t.after(() => rmSync(scratch, {recursive:true, force:true}))
  const source = join(scratch, 'source')
  const home = join(scratch, 'home')
  const core = join(homedir(), 'Developer', 'termgba-mgba')
  const env = {
    PATH:process.env.PATH, HOME:home, TMPDIR:scratch,
    TAMES_HOME:join(home, 'data'), TERMGBA_HOME:join(home, 'data'),
    GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    GIT_ALLOW_PROTOCOL:'file', GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1',
    npm_config_cache:process.env.npm_config_cache || join(homedir(), '.npm'),
    npm_config_update_notifier:'false', npm_config_offline:'true'
  }
  mkdirSync(source, {mode:0o700})
  mkdirSync(join(home, 'Developer'), {recursive:true, mode:0o700})
  function run(file, args, options = {}) {
    return execFileSync(file, args, {cwd:source, env, maxBuffer:32 << 20,
      stdio:'pipe', timeout:600000, ...options})
  }
  if (run('git', ['-C', core, 'rev-parse', 'HEAD']).toString().trim() !== coreRevision)
    throw Error('The archived player requires its pinned local mGBA source.')
  symlinkSync(core, join(home, 'Developer', 'termgba-mgba'))
  env.SDKROOT = run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).toString().trim()
  run('git', ['merge-base', '--is-ancestor', revision, 'HEAD'], {cwd:root})
  if (run('git', ['rev-parse', revision+'^{tree}'], {cwd:root}).toString().trim() !== tree)
    throw Error('Archived player source changed.')
  const archive = run('git', ['archive', '--format=tar', revision], {cwd:root})
  run('tar', ['-xf', '-'], {input:archive})
  run('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'])
  run('npm', ['run', 'core'])

  // Only pinned modules belong here. In particular, a future storage codec
  // must never create the data used to test its own migration.
  const load = path => import(pathToFileURL(join(source, path)))
  return {source, env, load}
}

export function archivedPhase0(t) {
  return buildArchive(t, {
    revision:'4f35c835a421abab2d5be01b2295d24c16537c30',
    tree:'28e3d2efc7250130d7114701961408376e5add10'
  })
}

export async function archivedPlayer(t) {
  const {threeSlot} = writerHistory(root)
  const {source, env, load} = buildArchive(t, threeSlot)
  const {mgba, nativeBuild} = await load('mgba.mjs')
  const schema = await load('storage/schema.mjs')
  const build = nativeBuild()
  if (build.revision !== coreRevision || schema.fingerprintId(build) !== fingerprint)
    throw Error('Archived writer has the wrong native identity.')
  return {
    source, env, threeSlot, build, mgba, schema,
    index:await load('storage/index.mjs'), slots:await load('storage/slots.mjs'),
    writer:await load('storage/writer.mjs'),
    generations:await load('storage/generation.mjs'), locks:await load('storage/lock.mjs'),
    migration:await load('storage/migrate.mjs'), snapshot:await load('host/snapshot.mjs'),
    launch:await load('storage/launch.mjs'), imports:await load('library/import.mjs'),
    settings:await load('settings.mjs'), catalog:await load('library/catalog.mjs'),
    activity:await load('library/activity.mjs'), cartridges:await load('fixtures/cartridges.mjs'),
    starters:await load('starters/registry.mjs'), testRom:(await load('test-rom.mjs')).testRom
  }
}
