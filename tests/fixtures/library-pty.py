"""Exercise both installed launchers with local generated titles and no player."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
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
        p.wait('1001 games')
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

for name in ('tames','termgba'):
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp),name)
