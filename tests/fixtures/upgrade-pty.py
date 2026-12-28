"""Move an archived v1 writer's position forward, then roll back on a copy."""
from candidate import CONSOLES, Player, Terminal, ROOT, environment, expected_systems, generation, record, _digest, _record
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile

def node(env,js,*args):
    return subprocess.check_output(['node','--experimental-ffi','--input-type=module','-e',js,*args],
                                   env=env,cwd=ROOT,text=True).strip()

def legacy_fixture(home,offline):
    setup=dict(os.environ,TMPDIR=str(home),TAMES_HOME=str(home/'data'),TERMGBA_HOME=str(home/'data'))
    info=json.loads(node(setup,"""
        import {createV1} from './tests/fixtures/v1.mjs'
        import {checksum} from './src/contracts/records.mjs'
        const f=await createV1({after(){}},3)
        const frame=Buffer.from(f.saved.pixels.buffer,f.saved.pixels.byteOffset,f.saved.pixels.byteLength)
        for (let i=3;i<frame.length;i+=4) frame[i]=255
        console.log(JSON.stringify({path:f.path,dir:f.dir,id:f.id,frames:f.saved.frames,frame:checksum(frame)}))
    """))
    source=Path(info['dir'])
    assert source.resolve().is_relative_to(home.resolve())
    # The archived fixture writes its generated cartridge inside the store.
    Path(info['path']).chmod(0o600)
    digest=info['id']
    old=[source/(digest+suffix) for suffix in ('.json','.srm')]
    if offline:
        marker=source/(digest+'.json.pid')
        marker.write_bytes(b'2147483647')
        marker.chmod(0o600)
        old.append(marker)
    return setup,info,source,old

def check(home,systems,offline,name,other):
    setup,info,source,old=legacy_fixture(home,offline)
    digest=info['id']
    data=home/'Recovery copy' if offline else source
    env=environment(home)
    env.update(TAMES_HOME=str(data),TERMGBA_HOME=str(data))
    folder=data/'games'/'gba'/digest

    files=[f for f in source.iterdir() if f.is_file()]
    def originals():
        return [(f.stat().st_ino,f.stat().st_ctime_ns,f.read_bytes()) for f in files]
    before=originals()
    def recover(alias):
        original_env=dict(env,TAMES_HOME=str(source),TERMGBA_HOME=str(source))
        with Terminal(original_env,['recover',info['path'],data],name=alias) as p:
            p.wait('Recovery copy verified.',timeout=20)
            p.exit()
        assert originals()==before and not (source/'format.json').exists()
        assert (data/'rollback'/'original.pid').read_bytes()==old[-1].read_bytes()

    def guards():
        locks=[(data/(key+'.lock')).stat() for key in ('migration','settings','catalog')]
        assert all(s.st_mode & 0o777==0o400 for s in locks)
        return [s.st_ino for s in locks]

    def index():
        saved=_record(folder/'game.json','index')
        assert saved['version']==2 and len(saved['slots'])==4
        return saved

    def checkpoint(saved):
        assert saved['build']['abi']==4
        return (saved['frameNumber'],saved['activeMs'],
                *(saved['payloads'][k]['hash'] for k in ('frame','battery')))

    def restore(alias):
        with Terminal(env,['--resume-paused'],name=alias) as p:
            p.wait('Press a key',timeout=15)
            p.press('ctrl+d')
            p.exit()
        return checkpoint(record(folder))

    if offline:
        recover(name)
    else:
        restore(name)
    assert json.loads((data/'format.json').read_bytes())['version']==2
    pin=index()['migration']['ref']
    initial=checkpoint(generation(folder,pin))
    assert initial[0]==info['frames'] and initial[2]==info['frame']
    assert initial[3]==_digest(old[1].read_bytes())
    assert index()['migration']['phase']=='converted' and checkpoint(record(folder))==initial
    protected=guards()
    if offline:
        # A recovery copy preserves the pointer as evidence without auto-launching it.
        assert index()['automatic']['ref']==pin
        assert json.loads((data/'library.json').read_bytes())['record']['target'] is None
        assert restore(other)==initial
        with Terminal(env,[info['path']],name=other) as p:
            p.wait(b'a=t,')
            p.settle(.5)
            p.press('ctrl+d')
            p.exit()
    else:
        assert restore(other)==initial
        with Terminal(env,['--resume-paused'],name=name) as p:
            p.wait('Press a key')
            p.press('j',.5)
            p.press('ctrl+d')
            p.exit()
    current=checkpoint(record(folder))
    assert current[0]>initial[0] and current[3]!=initial[3]
    with Player(env,['library'],name=other,size=(90,36)) as p:
        p.expect('▸ Original fixture Resume', 'Enter Resume')
        p.step('right', 'Automatic Resume', 'Start fresh Review')
        p.step('left', 'Enter Resume', gone='Start fresh Review')
        p.step('esc', '▸ Game Boy Advance 1 game', 'NES Coming soon',
               *(CONSOLES[system]+' 0 games' for system in systems if system!='gba'))
        p.step('esc', '▸ Select console')
        p.quit_home()
    assert checkpoint(record(folder))==current
    catalog=json.loads((data/'library.json').read_bytes())['record']
    assert catalog['version']==2 and catalog['target']['key']=='gba/'+digest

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
    for alias in (other,name):
        active=index()['automatic']['ref']
        if offline:
            recover(alias)
        assert index()['automatic']['ref']==active and guards()==protected
        assert restore(alias)==current
        assert index()['migration']['ref']==pin and index()['migration']['phase']=='verified'
    assert originals()==before and checkpoint(generation(folder,pin))==initial
    for file in old[:2]:
        assert (folder/'v1'/file.name).read_bytes()==file.read_bytes()
    print(name,'·','Stale PID copy' if offline else 'In place',initial[0],current[0],
          '· fresh SRAM, rollback and both retries passed',flush=True)

def empty_home(home):
    env=environment(home)
    data=home/'data'
    assert not data.exists()
    for name in ('tames','termgba'):
        with Terminal(env,name=name,size=(120,36)) as p:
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
    print('Installed · empty v2 Home initialized and reopened',flush=True)

if __name__=='__main__':
    systems=expected_systems()
    with tempfile.TemporaryDirectory(prefix='tames upgrade ') as tmp:
        empty_home(Path(tmp).resolve())
    for offline in (False,True):
        for pair in (('tames','termgba'),('termgba','tames')):
            with tempfile.TemporaryDirectory(prefix='tames upgrade ') as tmp:
                check(Path(tmp).resolve(),systems,offline,*pair)
