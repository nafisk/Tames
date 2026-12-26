"""Drive the real menu queue while a snapshot-free switch owns two locks."""
from candidate import Terminal, environment, ROOT
from pathlib import Path
import subprocess
import tempfile

# Only this fixture supplies the initial destination. Subsequent requests
# use the normal picker, reservation, supervisor and launch code.
entry="""
import {runApplication} from './host/application.mjs'
import {resolveLaunch} from './host/launch.mjs'
import {resolveSettings} from './settings.mjs'
import {simulated} from './fixtures/console.mjs'
const resolve=(request,options)=>request.kind!=='fixture'?resolveLaunch(request,options):{
  screen:'ready',root:options.root,system:simulated.id,rom:simulated.probe('fixture.sim').rom,
  settings:resolveSettings({flags:{video:'blocks'}},{},simulated)}
const result=await runApplication({kind:'fixture'},{resolve,scripted:true,audioSink:'silent'})
if (!result.clean || result.failed) process.exitCode=1
"""

def check(home):
    env=environment(home)
    path=Path(home)/"Bridge.gba"
    subprocess.run(["node","--input-type=module","-e",
        "import {testRom} from './test-rom.mjs';import fs from 'node:fs';fs.writeFileSync(process.argv[1],testRom())",
        path],env=env,cwd=ROOT,check=True)
    with Terminal(env,[path]) as p:
        p.wait("Detach")
        p.press("ctrl+d")
        p.exit()

    def session():
        return Terminal(env,["--experimental-ffi","--input-type=module","-e",entry],
                        executable="node",graphics=False,size=(120,36))

    with session() as p:
        p.wait("Leave")
        p.press("ctrl+d")
        p.wait("Leave without saving?")
        p.press("enter")
        p.wait("checkpoints")
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("esc")
        p.wait("checkpoints")
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.wait("Select console")
        p.press("enter")
        p.wait("Game Boy Advance")
        p.press("enter")
        p.wait("Resume")
        p.press("enter")
        p.wait("Detach")
        p.press("ctrl+d")
        p.exit()
    with session() as p:
        p.wait("Leave")
        p.press("esc")
        p.wait("checkpoints")
        missing=path.with_suffix(".moved")
        path.rename(missing)
        p.press("down")
        p.press("enter")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.wait("Select console")
        p.press("enter")
        p.wait("Game Boy Advance")
        p.press("enter")
        p.wait("Bridge")
        p.settle(.4)
        p.press("enter")
        p.wait("Choose the original file")
        p.press("esc")
        p.wait("Bridge")
        p.press("esc")
        p.wait("Select console")
        p.press("esc")
        p.wait("Settings")
        p.press("q")
        p.exit()
        missing.rename(path)
    with session() as p:
        p.wait("Leave")
        p.press("ctrl+d")
        p.wait("Leave without saving?")
        p.press("down")
        p.press("enter")
        p.exit()
    print("OpenTUI · cancel, confirmed return-home, GBA resume, missing Locate, confirmed exit")

if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="tames-host-") as tmp:
        check(tmp)
