"""Exercise both installed launchers with local generated titles and no player."""
import hashlib
import json
from pathlib import Path
from runpy import run_path
import subprocess
import sys
import tempfile
import time
import zipfile
from candidate import command, environment, ROOT, Terminal

SEED = """
import {libraryEntry,updateCatalog} from './src/data/library/catalog.mjs'
import {testRom} from './src/diagnostics/test-rom.mjs'
import {checksum} from './src/contracts/records.mjs'
import {join} from 'node:path'
import fs from 'node:fs'
const {HOME,TAMES_HOME}=process.env
const batch=join(HOME,'Add here')
fs.mkdirSync(batch)
const rom=Buffer.from(testRom())
function write(folder,name,n) {
  rom.writeUInt16LE(n,30000)
  const path=join(folder,name+'.gba')
  fs.writeFileSync(path,rom)
  return libraryEntry({system:'gba',digest:checksum(rom)},path,1)
}
await updateCatalog(TAMES_HOME, catalog=>{
  catalog.entries=Array.from({length:1000},(_,i)=>{
    const entry=write(HOME,'Title '+i,i)
    if (i===5) entry.hidden=true
    if (i===7 || i===8) entry.title='Same edition'
    if (i===9) fs.unlinkSync(entry.path)
    return entry
  })
})
write(batch,'First arrival',1000)
write(batch,'Next arrival',1001)
write(batch,'Existing',2)
fs.writeFileSync(join(batch,'Unsupported.gb'),'')
fs.mkdirSync(join(batch,'Ignored folder'))
"""

def check(home,name):
    env=environment(home)
    data=Path(env['TAMES_HOME'])
    with Terminal(env,[],name=name,size=(120,36)) as p:
        p.wait('Select console')
        p.press('enter')
        p.wait('Game Boy Advance')
        p.press('enter')
        p.wait('▸ + Add game')
        p.press('esc')
        p.wait('Select console')
        p.press('esc')
        p.wait('Settings')
        p.key('q')
        p.exit()
    result=subprocess.check_output([command(name),'list','--json'],env=env,cwd=ROOT)
    assert json.loads(result)['games']==[]
    assert not (data/'roms').exists() and not (data/'games').exists()
    print(name,'· First launch has no games or saved sessions',flush=True)
    subprocess.run(['node','--input-type=module','-e',SEED],cwd=ROOT,env=env,check=True)
    batch=home/'Add here'
    def hashes():
        return {p:hashlib.sha256(p.read_bytes()).hexdigest()
                for p in home.glob('**/*.gba') if not p.is_relative_to(data)}
    original=hashes()
    guard=home/'observe.mjs'
    guard.write_text("""
        import fs from 'node:fs'
        import {join} from 'node:path'
        const entry=process.argv[1] ?? ''
        const role=entry.endsWith('/src/app/v1-entry.mjs') ? process.argv[2] :
          entry.endsWith('/src/app/probe.mjs') ? 'probe' :
          entry.endsWith('/src/terminal/view/view.mjs') ? 'view' : null
        if (role) fs.appendFileSync(join(process.env.HOME,'processes'),role+'\\n')
    """)
    env['NODE_OPTIONS']='--import='+guard.as_uri()
    def listing():
        out=subprocess.check_output([command(name),'list','--json'],env=env,cwd=ROOT)
        return json.loads(out)['games']
    def catalog():
        return json.loads((data/'library.json').read_bytes())['record']
    def paste(p,value):
        # Finish the field's first paint before sending the entire paste.
        p.settle(.06)
        p.output.clear()
        p.send(b'\x1b[200~'+str(value).encode()+b'\x1b[201~')
        p.settle(.28)
    before=listing()
    assert len(before)==999 and not any(g['played'] for g in before)
    assert all(g['id']!='gba:'+original[home/'Title 5.gba'][:8] for g in before)
    with Terminal(env,['library'],name=name,size=(120,36)) as p:
        p.wait('999 games')
        p.settle(.65)
        p.press('/',.4)
        p.wait('Clear')
        paste(p,'Same edition')
        p.wait('Same edition')
        p.press('esc',.5)
        p.wait('Search')
        p.press('a',.36)
        p.wait('Add game')
        paste(p,batch)
        p.wait('Add here')
        counts='3 new · 0 duplicate · 1 unsupported · 1 skipped'
        p.press('enter',.36)
        p.wait(counts)
        p.press('esc',.32)
        p.wait('Review path')
        assert listing()==before and hashes()==original
        p.press('enter',.36)
        p.wait(counts)
        p.press('down')
        p.wait('▸ Add 3 games')
        p.press('enter',.48)
        p.wait('Game added')
        upgraded=original[batch/'Existing.gba']
        first=original[batch/'First arrival.gba']
        assert catalog()['views']['library']['selected']=='gba/'+upgraded
        assert (data/'roms'/'gba'/(upgraded+'.gba')).is_file()
        assert (data/'roms'/'gba'/(first+'.gba')).is_file()
        p.press('esc',.36)
        p.wait('Select console')
        p.press('esc',.36)
        p.wait('Settings')
        p.press('q')
        p.exit()
    after=listing()
    assert len(after)==1001 and len({g['id'] for g in after})==1001
    assert catalog()['target'] is None and not any(g['played'] for g in after)
    assert not (data/'games').exists() and hashes()==original
    traces=(home/'processes').read_text().splitlines()
    assert {'controller','probe','view'}.issubset(traces) and 'runner' not in traces, traces
    print(name,'· 1000 titles, one hidden, two added, zero game workers',flush=True)

def picker(home):
    env=environment(home)
    env['TERMGBA_HOME']=env['TAMES_HOME']
    env['NODE_NO_WARNINGS']='1'
    caller=home/'Caller'
    (caller/'Incoming').mkdir(parents=True)
    games=home/'Games'
    (games/'sub').mkdir(parents=True)
    (games/'Unsupported.gb').touch()
    rom=games/'sub'/'plain.gba'
    original=subprocess.check_output(['node','--input-type=module','-e',
        "import {testRom} from './src/diagnostics/test-rom.mjs'; process.stdout.write(testRom())"],cwd=ROOT,env=env)
    rom.write_bytes(original)
    with zipfile.ZipFile(games/'Bundle.zip','w',compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('First.gba',original)
        archive.writestr('__MACOSX/._First.gba',b'metadata')
        archive.writestr('sub/Second.gba',original)
    stamp=rom.stat().st_ctime_ns

    def unchanged():
        assert rom.read_bytes()==original and rom.stat().st_ctime_ns==stamp
        assert not Path(env['TAMES_HOME']).exists(), 'Navigation created library data'

    # Replay incremental cell updates so a stale row cannot satisfy a later check.
    replay=run_path(str(ROOT/'tests/fixtures/settings-pty.py'))
    args=['--experimental-ffi',ROOT/'tests/fixtures/menus.mjs','library']
    with Terminal(env,args,checkout=caller,executable='node',graphics=False,size=(100,30)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        def expect(value,gone=None):
            end=time.monotonic()+8
            while time.monotonic()<end:
                p.read()
                pos=0
                while token:=replay['TTY_PART'].match(p.output,pos):
                    screen.apply(token[0])
                    pos=token.end()
                del p.output[:pos]
                lines=[' '.join(line.split()) for line in screen.lines() if line.strip()]
                visible='\n'.join(lines)
                if not screen.synced and value in visible and (not gone or gone not in visible):
                    p.settle(.08)
                    return lines
                if p.child.poll() is not None:
                    raise AssertionError((value,lines,p.child.stderr.read()[-300:]))
            raise AssertionError((value,gone,lines))

        def press(key,value=None,gone=None):
            p.key(key)
            if value:
                expect(value,gone)
            else:
                p.settle()

        def listing(folder,entry):
            lines=expect(entry)
            header=next((i for i,line in enumerate(lines) if folder in line),None)
            assert header is not None and '.gba' in lines[header] and '.zip' in lines[header], lines
            assert '|' in lines[header+1] and any(entry in line for line in lines[header+2:]), lines
            assert not any('Unsupported.gb' in line for line in lines), lines

        expect('+ Add game')
        press('end','▸ + Add game')
        unchanged()
        p.key('enter')
        listing('/Caller','Incoming/')
        p.send(b'I')
        expect('I|')
        press('esc','|',gone='I|')
        p.send(b'\x1b[200~cd ~/Games\x1b[201~')
        expect('cd ~/Games|')
        p.key('enter')
        listing('/Games','Bundle.zip')
        press('down','▸ ..')
        press('down','▸ sub/')
        press('up','▸ ..')
        press('up')
        p.send(b'\x1b[200~sub/PL\x1b[201~')
        expect('sub/PL|')
        p.send(b'\t')
        expect('sub/plain.gba|')
        unchanged()
        press('esc','|',gone='sub/plain.gba')
        p.send(b'\x1b[200~Bundle.zip\x1b[201~')
        expect('Bundle.zip|')
        press('enter','First.gba')
        press('down','▸ sub/Second.gba')
        press('enter','Ready')
        expect('sub/Second.gba',gone='First.gba')
        unchanged()
        press('esc','Bundle.zip|')
        press('esc','|Path',gone='Bundle.zip|')
        for back in ('/','esc'):
            press('down','▸ ..')
            press(back)
            p.send(b'\x1b[200~ls\x1b[201~')
            expect('ls|')
            press('esc','|',gone='ls|')
        press('esc','+ Add game')
        press('esc','Select console')
        press('esc','Settings')
        p.key('q')
        p.exit()
    unchanged()
    direct=args[:-1]+['archive',games/'Bundle.zip']
    with Terminal(env,direct,checkout=caller,executable='node',graphics=False,size=(100,30)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        expect('First.gba')
        press('down','▸ sub/Second.gba')
        p.key('esc')
        p.exit()
    empty=games/'Empty.zip'
    invalid=games/'Invalid.zip'
    with zipfile.ZipFile(invalid,'w') as archive:
        archive.writestr('Broken.gba',b'invalid')
        archive.writestr('Valid.gba',original)
    with Terminal(env,[*direct[:-1],invalid],checkout=caller,executable='node',graphics=False,size=(100,30)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        expect('Broken.gba')
        press('enter','Skipped')
        p.key('esc')
        p.exit(1)
    with zipfile.ZipFile(empty,'w') as archive:
        archive.writestr('not-a-game.nes',original)
    for path,reason in [(empty,b'.gba'),(games/'Bundle.zip',b'interactive')]:
        result=subprocess.run(['node',*direct[:-1],path],cwd=caller,env=env,
            input=b'',capture_output=True,timeout=10)
        assert result.returncode==1 and reason in result.stderr and not result.stdout, result
    unchanged()
    print('Candidate · Browsing, completion, ZIP selection and redirected CLI left data untouched',flush=True)

    # Use the complete v2 library for the write and the next process.
    data=Path(env['TAMES_HOME'])
    digest=hashlib.sha256(original).hexdigest()
    target=data/'roms'/'gba'/(digest+'.gba')
    for first in (True,False):
        with Terminal(env,args[:-1]+['import'],checkout=caller,executable='node',graphics=False,size=(100,30)) as p:
            screen=replay['Screen'](p.cols,p.rows)
            screen.touched=set()
            screen.clears=screen.switches=0
            if first:
                expect('+ Add game')
                press('enter','Incoming/')
                press('esc','+ Add game')
                unchanged()
                press('enter','Incoming/')
                p.send(b'\x1b[200~~/Games/Bundle.zip\x1b[201~')
                expect('Bundle.zip|')
                press('enter','First.gba')
                press('down','▸ sub/Second.gba')
                press('enter','Add 1 game')
                unchanged()
                press('end','▸ Add 1 game')
                press('enter','Game added')
            expect('Second',gone='Bundle.zip')
            expect('Enter Play · R Remove')
            assert target.read_bytes()==original and rom.read_bytes()==original
            record=(data/'library.json').read_bytes()
            assert record==(data/'library.backup.json').read_bytes()
            catalog=json.loads(record)['record']
            assert catalog['views']['gba']['selectedKey']=='gba/'+digest
            assert catalog['target'] is None and len(catalog['entries'])==1
            assert catalog['entries'][0]['activity'] is None
            press('esc','Select console')
            press('esc','Settings')
            p.key('q')
            p.exit()
    print('Candidate · Confirmed ZIP selection survived restart without launching',flush=True)

    launch=home/'Direct'
    launch.mkdir()
    directEnv=environment(launch)
    directEnv.update(TERMGBA_HOME=directEnv['TAMES_HOME'],NODE_NO_WARNINGS='1')
    with Terminal(directEnv,direct,checkout=caller,executable='node',graphics=False,size=(120,36)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        expect('First.gba')
        press('down','▸ sub/Second.gba')
        p.key('enter')
        p.wait('Detach')
        p.press('ctrl+d')
        p.exit()
    base=Path(directEnv['TAMES_HOME'])
    catalog=json.loads((base/'library.json').read_bytes())['record']
    assert catalog['target']['key']=='gba/'+digest
    row,=catalog['entries']
    assert row['title']=='Second' and row['managedCopy']['path']==row['path']
    assert Path(row['path']).read_bytes()==original
    (games/'Bundle.zip').unlink()
    with Terminal(directEnv,[*direct[:-1],'--resume-paused'],checkout=caller,
                  executable='node',graphics=False,size=(120,36)) as p:
        p.wait('Press a key')
        p.press('ctrl+d')
        p.exit()
    print('Candidate · Picked a ZIP member, detached, removed the ZIP and resumed',flush=True)

    saved=base/'games'/'gba'/digest/'game.json'
    before=saved.read_bytes()
    copy=Path(row['path'])
    with Terminal(directEnv,args[:-1]+['import'],checkout=caller,executable='node',graphics=False,size=(120,36)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        expect('R Remove')
        press('r','Remove Second?')
        press('enter','R Remove')
        assert copy.read_bytes()==original and saved.read_bytes()==before
        press('r','Remove Second?')
        press('down','Enter Remove copy')
        press('enter','+ Add game')
        assert not copy.exists() and saved.read_bytes()==before
        assert json.loads((base/'library.json').read_bytes())['record']['target'] is None
        press('enter','Incoming/')
        p.send(b'\x1b[200~~/../Games/sub/plain.gba\x1b[201~')
        expect('plain.gba|')
        press('enter','Add 1 game')
        press('end','▸ Add 1 game')
        press('enter','Save restored')
        expect('Resume')
        assert copy.read_bytes()==rom.read_bytes()==original and saved.read_bytes()==before
        assert json.loads((base/'library.json').read_bytes())['record']['target'] is None
        press('esc','Select console')
        press('esc','Settings')
        p.key('q')
        p.exit()
    print('Candidate · Cancelled removal, removed the private copy and re-added the saved game',flush=True)

    copy.write_bytes(b'changed')
    with Terminal(directEnv,args[:-1]+['import'],checkout=caller,executable='node',graphics=False,size=(100,30)) as p:
        screen=replay['Screen'](p.cols,p.rows)
        screen.touched=set()
        screen.clears=screen.switches=0
        expect('Enter Locate')
        press('enter','Choose the original .gba file for Second.')
        p.send(b'\x1b[200~~/../Games/sub/plain.gba\x1b[201~')
        expect('plain.gba|')
        press('enter','Game located')
        expect('Resume')
        entry,=json.loads((base/'library.json').read_bytes())['record']['entries']
        assert Path(entry['path']).samefile(rom) and entry['managedCopy'] is None
        assert saved.read_bytes()==before and copy.read_bytes()==b'changed' and rom.stat().st_ctime_ns==stamp
        press('esc','Select console')
        press('esc','Settings')
        p.key('q')
        p.exit()
    print('Candidate · Located the original game without replacing a damaged copy or losing the save',flush=True)

if sys.argv[1:]==['--picker']:
    with tempfile.TemporaryDirectory() as tmp:
        picker(Path(tmp).resolve())
else:
    for name in ('tames','termgba'):
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp),name)
