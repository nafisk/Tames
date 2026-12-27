"""Move an archived v1 writer's position forward, then roll back on a copy."""
from candidate import Terminal, ROOT, environment, record
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile

def node(env,js,*args):
    return subprocess.check_output(['node','--experimental-ffi','--input-type=module','-e',js,*args],
                                   env=env,cwd=ROOT,text=True).strip()

def legacy_fixture(home,offline):
    setup=dict(os.environ,TMPDIR=str(home),TAMES_HOME=str(home/'data'),TERMGBA_HOME=str(home/'data'))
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
    return setup,info,source,old

def check(home,offline):
    setup,info,source,old=legacy_fixture(home,offline)
    digest=info['id']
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

def candidate_terminal(home):
    env=environment(home)
    env['TERMGBA_HOME']=env['TAMES_HOME']
    # Pass the actual command name to the private controller, as terminal.mjs does.
    entry=ROOT/'tests/fixtures/candidate-launch.mjs'
    def launch(name,*args):
        return Terminal(env,['--experimental-ffi',entry,home/name,*args],checkout=home,
                        executable='node',size=(120,36))
    return launch

def empty_home(home):
    launch=candidate_terminal(home)
    data=home/'data'
    assert not data.exists()
    for name in ('tames','termgba'):
        with launch(name) as p:
            p.wait('Select console')
            marker=json.loads((data/'format.json').read_bytes())
            assert marker['version']==2 and marker['snapshot'] is None
            assert not (data/'rollback'/'v1').exists() and not (data/'upgrade.json').exists()
            assert (data/'catalog.lock').read_bytes()==b'1'
            primary=(data/'library.json').read_bytes()
            assert primary==(data/'library.backup.json').read_bytes()
            catalog=json.loads(primary)['record']
            assert catalog['version']==2 and catalog['entries']==[] and catalog['target'] is None
            p.press('q')
            p.exit()
    print('Candidate · empty v2 Home initialized and reopened',flush=True)

def offline_candidate(home):
    launch=candidate_terminal(home)
    _,info,source,old=legacy_fixture(home,True)
    digest=info['id']
    data=home/'data'
    folder=data/'games'/'gba'/digest
    env=environment(home)
    env.update(TAMES_HOME=str(source),TERMGBA_HOME=str(source))
    files=[f for f in source.iterdir() if f.is_file()]
    def original(f):
        status=f.lstat()
        return status.st_ino,status.st_ctime_ns,f.read_bytes()
    def originals():
        return [original(f) for f in files]
    before=originals()
    def copy():
        result=json.loads(node(env,"""
            import {offlineController} from './tests/fixtures/runner.mjs'
            const [digest,path,destination]=process.argv.slice(1)
            const menu=offlineController(process.env,{system:'gba',digest},path,{candidate:true})
            console.log(JSON.stringify(await menu.choose('copy',destination)))
        """,digest,info['path'],data))
        assert result['status']=='copied' and Path(result['root'])==data
        assert originals()==before and not (source/'format.json').exists()
        return result['current']
    def index():
        saved=json.loads((folder/'game.json').read_bytes())['record']
        assert saved['version']==2
        return saved
    def guards():
        locks=[(data/(name+'.lock')).stat() for name in ('migration','settings','catalog')]
        assert all(s.st_mode & 0o777==0o400 for s in locks)
        return [s.st_ino for s in locks]

    pin=copy()
    initial=record(folder)
    assert index()['automatic']['ref']==pin and initial['frameNumber']==info['frames']
    protected=guards()
    with launch('tames',info['path']) as p:
        p.wait(b'a=t,')
        p.settle(.5)
        p.press('ctrl+d')
        p.exit()
    current=record(folder)
    assert current['build']['abi']==4 and current['frameNumber']>initial['frameNumber']
    assert current['payloads']['battery']['hash']!=initial['payloads']['battery']['hash']
    for name in ('termgba','tames'):
        active=index()['automatic']['ref']
        retry=copy()
        after=index()
        assert retry==active==after['automatic']['ref'] and guards()==protected
        assert after['migration']['ref']==pin and after['migration']['phase']=='verified'
        with launch(name,'--resume-paused') as p:
            p.wait('Press a key')
            p.press('ctrl+d')
            p.exit()
        saved=record(folder)
        assert saved['build']['abi']==4 and saved['frameNumber']==current['frameNumber']
        for part in ('frame','battery'):
            assert saved['payloads'][part]['hash']==current['payloads'][part]['hash']
    assert originals()==before
    for f in old[:2]:
        assert (folder/'v1'/f.name).read_bytes()==f.read_bytes()
    assert (data/'rollback'/'original.pid').read_bytes()==old[-1].read_bytes()
    print('Candidate · stale PID copy, later ABI 4 save and both retries passed',flush=True)

if sys.argv[1:]==['--candidate']:
    for case in (empty_home,offline_candidate):
        with tempfile.TemporaryDirectory(prefix='tames-upgrade-') as tmp:
            case(Path(tmp).resolve())
elif not sys.argv[1:]:
    for offline in (False,True):
        with tempfile.TemporaryDirectory(prefix='tames-upgrade-') as tmp:
            check(Path(tmp),offline)
else:
    raise SystemExit('usage: upgrade-pty.py [--candidate]')
