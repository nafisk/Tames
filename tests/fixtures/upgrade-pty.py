"""Move an archived v1 writer's position forward, then roll back on a copy."""
from candidate import Terminal, ROOT, environment, record
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile

def node(env,js,*args):
    return subprocess.check_output(['node','--experimental-ffi','--input-type=module','-e',js,*args],
                                   env=env,cwd=ROOT,text=True).strip()

def check(home,offline):
    setup=dict(os.environ,TMPDIR=str(home))
    info=json.loads(node(setup,"""
        import {createV1} from './tests/fixtures/v1.mjs'
        const f=await createV1({after(){}},3)
        console.log(JSON.stringify({path:f.path,dir:f.dir,id:f.id,frames:f.saved.frames}))
    """))
    source=Path(info['dir'])
    assert source.resolve().is_relative_to(home.resolve())
    digest=info['id']
    old=[source/(digest+suffix) for suffix in ('.json','.srm')]
    if offline:
        marker=source/(digest+'.json.pid')
        marker.write_bytes(b'2147483647')
        marker.chmod(0o600)
        old.append(marker)
    originals=[file.read_bytes() for file in old]

    def stage():
        if not offline:
            return source
        return Path(node(setup,"""
            import {stageOffline} from './src/data/upgrade/convert.mjs'
            const [digest,source,destination]=process.argv.slice(1)
            console.log(stageOffline({system:'gba',digest},source,destination))
        """,digest,source,home/'new store'))

    data=stage()
    env=environment(home)
    env.update(TAMES_HOME=str(data),TERMGBA_HOME=str(data))
    folder=data/'games'/'gba'/digest
    def index():
        return json.loads((folder/'game.json').read_bytes())['record']
    def checkpoint():
        manifest=record(folder)
        return (manifest['frameNumber'],manifest['activeMs'],
                *(manifest['payloads'][k]['hash'] for k in ('frame','battery')))
    def restore(name):
        with Terminal(env,['--resume-paused'],name=name) as p:
            p.wait('Press a key')
            p.press('ctrl+d')
            p.exit()
        return checkpoint()

    with Terminal(env,['library']) as p:
        p.wait('Original fixture')
        p.settle(.5)
        p.press('esc',.48)
        p.wait('Select console')
        p.press('esc',.48)
        p.wait('Settings')
        p.press('q')
        p.exit()
    initial=checkpoint()
    assert initial[0]==info['frames'] and index()['migration']['phase']=='converted'
    assert restore('termgba')==initial
    with Terminal(env,['--resume-paused']) as p:
        p.wait('Press a key')
        p.press('j',.5)
        p.press('ctrl+d')
        p.exit()
    current=checkpoint()
    assert current[0]>initial[0] and current[3]!=initial[3]
    assert restore('termgba')==current
    assert index()['migration']['phase']=='verified'

    # Run the old executable code on a new, writable copy only.
    backup=home/'old copy'
    shutil.copytree(folder/'v1',backup)
    node(setup,"""
        import assert from 'node:assert/strict'
        import fs from 'node:fs'
        import {join} from 'node:path'
        import {pathToFileURL} from 'node:url'
        import {frameClock} from './tests/fixtures/v1.mjs'
        const [path,dir,digest,frames]=process.argv.slice(1)
        const archive='.native/v1-93782b61f4d8bbf9ed053a74699d96744f434d23'
        const {attach}=await import(pathToFileURL(join(archive,'player.mjs')))
        const clock=frameClock()
        const old=attach(path,{dir,now:clock.now})
        try {
          assert.equal(old.clock.frames,Number(frames))
          assert.deepEqual(old.game.ram(),fs.readFileSync(join(dir,digest+'.srm')))
          clock.step(old,true)
          old.save()
          assert.equal(old.clock.frames,Number(frames)+1)
        } finally { old.close() }
    """,info['path'],backup,digest,str(info['frames']))
    for name in ('tames','termgba'):
        assert stage().resolve()==data.resolve()
        assert restore(name)==current
    assert originals==[file.read_bytes() for file in old]
    assert originals[:2]==[(folder/'v1'/file.name).read_bytes() for file in old[:2]]
    print('Stale PID copy' if offline else 'In place',initial[0],current[0],
          '· fresh SRAM, rollback and both retries passed',flush=True)

for offline in (False,True):
    with tempfile.TemporaryDirectory(prefix='tames-upgrade-') as tmp:
        check(Path(tmp),offline)
