"""Exercise both installed launchers with generated titles, folder imports and ZIP files."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile
from candidate import cartridge, command, environment, expected_systems, record, ROOT, Player

SEED = """
import {withCatalogWriter} from './src/app/reconcile.mjs'
import {editCatalogV2} from './src/data/library/catalog.mjs'
import {libraryEntryV2} from './src/data/library/catalog-records.mjs'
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
  return libraryEntryV2({system:'gba',digest:checksum(rom)},path,1,{ordinal:n+1})
}
await withCatalogWriter(TAMES_HOME, lease=>editCatalogV2(lease, catalog=>{
  catalog.entries=Array.from({length:1000},(_,i)=>{
    const entry=write(HOME,'Title '+i,i)
    if (i===5) entry.hidden=true
    if (i===7 || i===8) entry.title='Same edition'
    if (i===9) fs.unlinkSync(entry.path)
    return entry
  })
}))
write(batch,'First arrival',1000)
write(batch,'Next arrival',1001)
write(batch,'Existing',2)
write(batch,'Repeated',1000)
fs.writeFileSync(join(batch,'Invalid.zip'),'invalid')
fs.writeFileSync(join(batch,'Unsupported.gb'),'')
fs.mkdirSync(join(batch,'Ignored folder'))
"""

def check(home,name):
    env=environment(home)
    data=Path(env['TAMES_HOME'])
    with Player(env,name=name,size=(90,36)) as p:
        p.choose('Select console','1 / 1','▸ Game Boy Advance','Ready · 0 games')
        p.step('enter','▸ + Add game','Choose a .gba file.')
        p.step('esc','1 / 1','▸ Game Boy Advance','Ready · 0 games')
        p.step('esc','▸ Select console','Settings')
        p.key('q')
        p.exit()
    result=subprocess.check_output([command(name),'list','--json'],env=env,cwd=home)
    assert json.loads(result)['games']==[]
    assert json.loads((data/'format.json').read_bytes())['version']==3
    assert all(not any((data/part/'gba').iterdir()) for part in ('games','roms'))
    assert all(not any((data/part/system).glob('*')) for part in ('games','roms') for system in ('gb','gbc'))
    print(name,'· First launch has no games or saved sessions',flush=True)
    subprocess.run(['node','--experimental-ffi','--input-type=module','-e',SEED],cwd=ROOT,env=env,check=True)
    batch=home/'Add here'
    with zipfile.ZipFile(batch/'Unsupported.zip','w') as archive:
        archive.writestr('Unsupported.gb',b'')
    def hashes():
        return {p:hashlib.sha256(p.read_bytes()).hexdigest()
                for p in home.glob('**/*.gba') if not p.is_relative_to(data)}
    original=hashes()
    guard=home/'observe.mjs'
    guard.write_text("""
        import fs from 'node:fs'
        import {join} from 'node:path'
        const entry=process.argv[1] ?? ''
        const role=entry.endsWith('/src/app/app.mjs') ? 'controller' :
          entry.endsWith('/src/runtime/runner-entry.mjs') ? 'runner' :
          entry.endsWith('/src/app/probe.mjs') ? 'probe' :
          entry.endsWith('/src/terminal/view/view.mjs') ? 'view' : null
        if (role) fs.appendFileSync(join(process.env.HOME,'processes'),role+'\\n')
    """)
    env['NODE_OPTIONS']='--import='+guard.as_uri()
    def listing():
        out=subprocess.check_output([command(name),'list','--json'],env=env,cwd=home)
        return json.loads(out)['games']
    def catalog():
        return json.loads((data/'library.json').read_bytes())['record']
    before=listing()
    assert len(before)==999 and not any(g['played'] for g in before)
    assert all(g['id']!='gba:'+original[home/'Title 5.gba'][:8] for g in before)
    with Player(env,['--menu'] if name=='tames' else ['library'],name=name,size=(90,36)) as p:
        if name=='tames':
            p.expect('Select console','Settings')
            # One write forces the paste to arrive before the library is drawn.
            p.send(b'\x1b[47;1:1u\x1b[47;1:3u\x1b[200~Same edition\x1b[201~')
            p.expect('Clear search','Same edition|',gone='Title 0')
        else:
            p.expect('Game Boy Advance', 'Enter Play')
            p.step('/', 'Clear search')
            p.paste('Same edition')
        p.expect(*('Same edition · gba:'+original[home/f'Title {i}.gba'][:8] for i in (7,8)))
        p.step('esc','Search',gone='Clear search')
        p.step('a','Paste or drop a .gba or .zip','↵',gone='Title 0.gba')
        p.step('\t','Find games','Review folder')
        p.choose('Review folder','Places','▸ Downloads')
        p.step('/','Tab Complete','|Path')
        p.paste('cd ~/Add here')
        p.step('enter','~/Add here','First arrival.gba',gone='Unsupported.gb')
        counts='3 new · 1 duplicate · 1 unsupported · 1 skipped'
        for attempt in range(2):
            if not attempt: p.step('down','I Review folder')
            p.step('i','Preview folder',counts,'Existing.gba Ready','Repeated.gba Duplicate')
            if not attempt:
                p.step('esc','I Review folder')
                assert listing()==before and hashes()==original
        p.step('end','▸ Add 3 games')
        p.step('enter','3 games added','▸ Existing Play')
        upgraded=original[batch/'Existing.gba']
        assert catalog()['views']['gba']['selectedKey']=='gba/'+upgraded
        for title in ('Existing','First arrival','Next arrival'):
            source=batch/(title+'.gba')
            digest=original[source]
            managed=data/'roms'/'gba'/(digest+'.gba')
            assert managed.read_bytes()==source.read_bytes()
            entry,=(row for row in catalog()['entries'] if row['game']['digest']==digest)
            assert entry['path']==entry['managedCopy']['path']==str(managed)
        p.step('esc','1 / 1','▸ Game Boy Advance','Ready · 1001 games')
        p.step('esc','Select console')
        p.quit_home()
    after=listing()
    assert len(after)==1001 and len({g['id'] for g in after})==1001
    assert catalog()['target'] is None and not any(g['played'] for g in after)
    assert not list((data/'games').rglob('game.json')) and hashes()==original
    assert catalog()['version']==2 and (data/'library.json').read_bytes()==(data/'library.backup.json').read_bytes()
    traces=(home/'processes').read_text().splitlines()
    assert {'controller','probe','view'}.issubset(traces) and 'runner' not in traces, traces
    print(name,'· 1000 titles, one hidden, two added, zero game workers',flush=True)

def first_game(home):
    env = environment(home)
    downloads = home / 'Downloads'
    downloads.mkdir()
    game = downloads / 'Brook.gba'
    rom = cartridge(env, 'gba')
    game.write_bytes(rom)
    with Player(env, ['library'], graphics=False) as p:
        p.expect('▸ + Add game')
        p.step('enter', 'Add game', 'Game Boy Advance', 'Paste or drop a .gba or .zip', '↵', gone='Brook.gba')
        p.step('\t', '▸ Find games · Downloads')
        p.step('enter', '▸ Brook.gba', 'Enter Check')
        p.step('enter', 'Brook.gba', 'Enter Add game', 'Esc Back')
        p.step('enter', 'Game added', '▸ Brook Play')
        p.step('a', 'Paste or drop a .gba or .zip', gone='Brook.gba')
        p.paste('~/Downloads/Brook.gba')
        p.step('enter', 'Already in your library', 'Show game')
        p.step('enter', '▸ Brook Play')
        p.step('esc', 'Select console')
        p.step('esc', 'Settings')
        p.quit_home()
    copies = list((home / 'data' / 'roms' / 'gba').glob('*.gba'))
    assert len(copies) == 1 and copies[0].read_bytes() == game.read_bytes() == rom
    print('Installed · Find games adds one file, Show game reuses it', flush=True)


def picker(home,systems):
    env=environment(home)
    caller=home/'Caller'
    (caller/'Incoming').mkdir(parents=True)
    games=home/'Games'
    (games/'sub').mkdir(parents=True)
    (games/'Unsupported.gb').touch()
    rom=games/'sub'/'plain.gba'
    original=cartridge(env,'gba')
    rom.write_bytes(original)
    downloads=home/'Downloads'
    (downloads/'Game Boy').mkdir(parents=True)
    (downloads/'Parent.gba').write_bytes(original)
    (downloads/'Game Boy'/'First.gba').write_bytes(original)
    with zipfile.ZipFile(games/'Bundle.zip','w',compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('First.gba',original)
        archive.writestr('__MACOSX/._First.gba',b'metadata')
        archive.writestr('sub/Second.gba',original)
    stamp=rom.stat().st_ctime_ns

    data=Path(env['TAMES_HOME'])
    def snapshot():
        return {f:f.read_bytes() for f in data.rglob('*') if f.is_file()}
    def unchanged():
        assert rom.read_bytes()==original and rom.stat().st_ctime_ns==stamp
        assert snapshot()==before, 'Navigation changed library data'

    def launch(env,name,*args,size=(100,30)):
        return Player(env,args,cwd=caller,name=name,graphics=False,size=size)

    with launch(env,'tames','library') as p:
        def listing(folder,entry):
            lines=[line for line in p.expect(entry) if line]
            header=next((i for i,line in enumerate(lines) if folder in line),None)
            assert header is not None and '.gba' in lines[header] and '.zip' in lines[header], lines
            assert '|' in lines[header+1] and any(entry in line for line in lines[header+2:]), lines
            assert not any('Unsupported.gb' in line for line in lines), lines

        p.expect('+ Add game')
        before=snapshot()
        assert json.loads(before[data/'library.json'])['record']['entries']==[]
        p.expect('▸ + Add game')
        unchanged()
        p.key('enter')
        p.expect('Paste or drop a .gba or .zip','↵',gone='Parent.gba')
        p.paste('~/Downloads')
        p.step('enter','Choose one regular game file','~/Downloads|',gone='Parent.gba')
        p.paste('"~/Downloads/Game Boy/First.gba"')
        p.step('enter','First.gba','Enter Add game','Esc Back')
        unchanged()
        p.step('esc','First.gba"|','↵')
        p.step('\t','▸ Find games · Downloads','Review folder')
        p.step('enter','▸ Parent.gba',gone='Game Boy/')
        p.step('esc','↵','First.gba"|')
        p.step('\t','Review folder')
        p.choose('Review folder','~/Downloads','P Places','▸ Parent.gba')
        p.step('p','Places','▸ Downloads','Launch folder')
        p.step('enter','~/Downloads','▸ Parent.gba','Game Boy/')
        p.step('down','▸ Game Boy/')
        p.step('i','Preview folder','Game Boy','First.gba Ready',gone='Parent.gba')
        unchanged()
        p.step('esc','~/Downloads','▸ Game Boy/')
        p.step('/','|Path')
        p.send(b'I')
        p.expect('I|')
        p.step('esc','|',gone='I|')
        p.send(b'\x1b[200~cd ~/Games\x1b[201~')
        p.expect('cd ~/Games|')
        p.key('enter')
        listing('/Games','Bundle.zip')
        p.step('down','▸ ..')
        p.step('down','▸ Bundle.zip')
        p.step('down','▸ sub/')
        p.step('up','▸ Bundle.zip')
        p.step('up','▸ ..')
        p.step('up','▸ sub/')
        p.step('/','|Path')
        p.send(b'\x1b[200~sub/PL\x1b[201~')
        p.expect('sub/PL|')
        p.key('\t')
        p.expect('sub/plain.gba|')
        unchanged()
        p.step('esc','|',gone='sub/plain.gba')
        p.send(b'\x1b[200~Bundle.zip\x1b[201~')
        p.expect('Bundle.zip|')
        p.step('enter','First.gba')
        p.step('down','▸ sub/Second.gba')
        p.step('enter','Enter Add game','Esc Back',gone='Ready')
        p.expect('sub/Second.gba',gone='First.gba')
        unchanged()
        p.step('esc','Bundle.zip|')
        p.step('esc','|Path',gone='Bundle.zip|')
        for back in ('/','\t'):
            p.step('down','▸ sub/')
            p.step(back,'|Path')
            p.send(b'\x1b[200~ls\x1b[201~')
            p.expect('ls|')
            p.step('esc','|',gone='ls|')
        p.step('esc','+ Add game')
        p.step('esc','Select console')
        p.step('esc','Settings')
        p.key('q')
        p.exit()
    unchanged()
    direct=games/'Bundle.zip'
    with launch(env,'termgba',direct) as p:
        p.expect('First.gba')
        p.step('down','▸ sub/Second.gba')
        p.key('esc')
        p.exit()
    invalid=games/'Invalid.zip'
    with zipfile.ZipFile(invalid,'w') as archive:
        # A plausible size reaches member choice before header validation.
        archive.writestr('Broken.gba',bytes(len(original)))
        archive.writestr('Valid.gba',original)
    with launch(env,'tames',invalid) as p:
        p.expect('Broken.gba')
        p.step('enter','Skipped')
        p.key('esc')
        p.exit(1)
    for system in ('gbc','gb','nes'):
        if system in systems:
            continue
        game=games/('Disabled.'+system)
        game.write_bytes(cartridge(env,system) if system!='nes' else b'NES\x1a'+bytes(12))
        packed=game.with_suffix('.zip')
        with zipfile.ZipFile(packed,'w') as archive:
            archive.writestr(game.name,game.read_bytes())
        for name in ('tames','termgba'):
            for path,reason in ((game,b'Choose one game file'),(packed,b'No supported game found')):
                result=subprocess.run([command(name),path],cwd=caller,env=env,
                    input=b'',capture_output=True,timeout=10)
                hint = reason if path == game else b'interactive terminal'
                assert result.returncode==1 and hint in result.stderr and not result.stdout, result
                with launch(env,name,path) as p:
                    p.exit(1)
                    assert reason in p.child.stderr.read()+p.output, (path,name,p.output[-200:])
                unchanged()
    result=subprocess.run([command('termgba'),direct],cwd=caller,env=env,
        input=b'',capture_output=True,timeout=10)
    assert result.returncode==1 and b'interactive' in result.stderr and not result.stdout, result
    unchanged()
    print('Installed · Browsing, completion, ZIP selection and redirected CLI left data untouched',flush=True)

    digest=hashlib.sha256(original).hexdigest()
    target=data/'roms'/'gba'/(digest+'.gba')
    for name in ('tames','termgba'):
        with launch(env,name,'library') as p:
            if name=='tames':
                p.expect('+ Add game')
                p.step('enter','Paste or drop a .gba or .zip',gone='Incoming/')
                p.step('esc','+ Add game')
                unchanged()
                p.step('enter','Paste or drop a .gba or .zip',gone='Incoming/')
                p.send(b'\x1b[200~~/Games/Bundle.zip\x1b[201~')
                p.expect('Bundle.zip|')
                p.step('enter','First.gba')
                p.step('down','▸ sub/Second.gba')
                p.step('enter','Bundle.zip','sub/Second.gba','Enter Add game','Esc Back')
                unchanged()
                p.step('enter','Game added')
            p.expect('Second',gone='Bundle.zip')
            p.expect('Enter Play', 'Tab Actions', '/ Search')
            p.step('\t','▸ Add game','Search','Remove')
            p.step('esc','▸ Second Play','Tab Actions')
            assert target.read_bytes()==original and rom.read_bytes()==original
            primary=(data/'library.json').read_bytes()
            assert primary==(data/'library.backup.json').read_bytes()
            catalog=json.loads(primary)['record']
            assert catalog['version']==2
            assert catalog['views']['gba']['selectedKey']=='gba/'+digest
            assert catalog['target'] is None and len(catalog['entries'])==1
            assert catalog['entries'][0]['activity'] is None
            p.step('esc','Select console')
            p.step('esc','Settings')
            p.key('q')
            p.exit()
    print('Installed · Confirmed ZIP selection survived restart without launching',flush=True)

    direct_home=home/'Direct'
    (direct_home/'Downloads').mkdir(parents=True)
    directEnv=environment(direct_home)
    with launch(directEnv,'termgba',direct,size=(120,36)) as p:
        p.expect('First.gba')
        p.step('down','▸ sub/Second.gba')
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
    folder=base/'games'/'gba'/digest
    detached=record(folder)
    with launch(directEnv,'tames','--resume-paused',size=(120,36)) as p:
        p.wait('Press a key')
        p.press('ctrl+d')
        p.exit()
    resumed=record(folder)
    assert resumed['frameNumber']==detached['frameNumber'] and resumed['build']['abi']==4
    assert resumed['payloads']['frame']['hash']==detached['payloads']['frame']['hash']
    print('Installed · Picked a ZIP member, detached, removed the ZIP and resumed',flush=True)

    saved=base/'games'/'gba'/digest/'game.json'
    before=saved.read_bytes()
    copy=Path(row['path'])
    with launch(directEnv,'termgba','library',size=(120,36)) as p:
        p.expect('▸ Second Resume','Tab Actions')
        p.step('r','Remove Second?')
        p.step('enter','▸ Second Resume','Tab Actions')
        assert copy.read_bytes()==original and saved.read_bytes()==before
        p.step('r','Remove Second?')
        p.step('down','Enter Remove copy')
        p.step('enter','+ Add game')
        assert not copy.exists() and saved.read_bytes()==before
        assert json.loads((base/'library.json').read_bytes())['record']['target'] is None
        p.step('enter','Paste or drop a .gba or .zip',gone='Incoming/')
        p.send(b'\x1b[200~~/../Games/sub/plain.gba\x1b[201~')
        p.expect('plain.gba|')
        p.step('enter','plain.gba','Enter Add game','Esc Back')
        p.step('enter','Save restored')
        p.expect('Resume')
        assert copy.read_bytes()==rom.read_bytes()==original and saved.read_bytes()==before
        assert json.loads((base/'library.json').read_bytes())['record']['target'] is None
        p.step('esc','Select console')
        p.step('esc','Settings')
        p.key('q')
        p.exit()
    print('Installed · Cancelled removal, removed the private copy and re-added the saved game',flush=True)

    copy.write_bytes(b'changed')
    with launch(directEnv,'tames','library') as p:
        p.expect('Enter Locate')
        p.step('enter','Locate game','Second','Paste or drop a .gba or .zip','↵')
        p.send(b'\x1b[200~' + str(rom).encode() + b'\x1b[201~')
        p.expect('plain.gba|')
        p.step('enter','Game located')
        p.expect('Resume')
        entry,=json.loads((base/'library.json').read_bytes())['record']['entries']
        assert Path(entry['path']).samefile(rom) and entry['managedCopy'] is None
        assert saved.read_bytes()==before and copy.read_bytes()==b'changed' and rom.stat().st_ctime_ns==stamp
        p.step('esc','Select console')
        p.step('esc','Settings')
        p.key('q')
        p.exit()
    print('Installed · Located the original game without replacing a damaged copy or losing the save',flush=True)

if __name__=='__main__':
    systems=expected_systems()
    assert systems==['gba']
    with tempfile.TemporaryDirectory(prefix='tames first ') as tmp:
        first_game(Path(tmp).resolve())
    for name in ('tames','termgba'):
        with tempfile.TemporaryDirectory(prefix='tames library ') as tmp:
            check(Path(tmp).resolve(),name)
    with tempfile.TemporaryDirectory(prefix='tames picker ') as tmp:
        picker(Path(tmp).resolve(),systems)
