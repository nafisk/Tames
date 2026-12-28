"""Play twice on a private PTY or relay the real terminal's replies unchanged."""
import hashlib
import re
import sys
import tempfile
import tty
from candidate import (ROOT, Player, _payload, environment, json, os, Path, record, offline_audio,
                       select, subprocess, termios, text, time)

SIZES = [(209,56), (80,24), (64,20)]


def game(home, system='gba'):
    path = home/('Marker.'+system)
    env = environment(home)
    subprocess.run(['node','--input-type=module','-e',"""
        import {handheld} from './tests/fixtures/handhelds.mjs'
        import {testRom} from './src/diagnostics/test-rom.mjs'
        import {existsSync, readFileSync, writeFileSync} from 'node:fs'
        const [path,system]=process.argv.slice(1)
        const marker=system==='gba'?Buffer.from(testRom()):
          handheld({model:system==='gb'?'dmg':'cgb',sound:'silent'})
        if (!existsSync(path)) writeFileSync(path,marker,{flag:'wx'})
        else if (!readFileSync(path).equals(marker)) throw Error('Wrong test cartridge')
    """,path,system], env=env, cwd=ROOT, check=True)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    # The core can emit boot audio before the cartridge disables sound.
    return offline_audio(env), path, home/'data'/'games'/system/digest


class Matrix(Player):
    """Keep protocol evidence separate from the bytes consumed by screen replay."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.wire = bytearray()

    def read(self, timeout=.05):
        start = len(self.output)
        super().read(timeout)
        self.wire.extend(self.output[start:])

    def resize(self, cols, rows, notify=True):
        super().resize(cols, rows, notify)
        if notify and (self.screen.cols, len(self.screen.grid)) != (cols, rows):
            self.screen = type(self.screen)(cols, rows)
            self.screen.touched = set()
            self.screen.clears = self.screen.switches = 0


class Slow(Matrix):
    def read(self, timeout=.05):
        time.sleep(.025)
        super().read(timeout)
        for _ in range(8):
            if not select.select([self.master],[],[],0)[0]:
                break
            super().read(0)


class Relay(Matrix):
    """Use the enclosing terminal for negotiation, rendering and keyboard encoding."""
    def __init__(self, env, *args, size, **kwargs):
        assert os.get_terminal_size()==size, (os.get_terminal_size(), size)
        env.update({k:os.environ[k] for k in ('TERM','TERM_PROGRAM','TMUX','COLORTERM') if k in os.environ})
        super().__init__(env,*args,size=size,**kwargs)
        self.saved = termios.tcgetattr(0)
        tty.setraw(0)

    def read(self, timeout=.05):
        for fd in select.select([self.master,0],[],[],timeout)[0]:
            data = os.read(fd,65536)
            if fd==0:
                self.send(data)
            else:
                self.output.extend(data)
                self.wire.extend(data)
                while data:
                    data = data[os.write(1,data):]

    def key(self, key):
        if os.getenv('REX_BLOCK') and os.getenv('MATRIX_REX'):
            subprocess.run([os.environ['MATRIX_REX'],'send-key','-b',os.environ['REX_BLOCK'],
                            {'menu':'f1','esc':'escape','ctrl+d':'ctrl+d'}.get(key,key)],check=True,stdout=subprocess.DEVNULL)
        elif os.getenv('TMUX_PANE') and os.getenv('TMUX'):
            subprocess.run(['tmux','send-keys','-t',os.environ['TMUX_PANE'],
                            {'menu':'F1','esc':'Escape','ctrl+d':'C-d'}.get(key,key)],check=True)
        else:
            super().key(key)

    def __exit__(self,*args):
        termios.tcsetattr(0,termios.TCSANOW,self.saved)
        super().__exit__(*args)


def play(home, size, terminal=Matrix, *, graphics=True, releases=True, previous=False, system='gba'):
    env,path,folder = game(home,system)
    if graphics=='sixel':
        env['TERM_PROGRAM']='xterm'
    def open_game(args, name):
        cell = (4,7) if graphics=='sixel' else (8,16)
        return terminal(env,args,size=size,name=name,graphics=graphics,releases=releases,cell=cell)

    def paused(saved):
        with open_game(['--resume-paused'],'termgba') as p:
            p.expect('Press a key to resume')
            p.press('ctrl+d')
            p.exit()
        after = record(folder)
        for key in ('activeMs','frameNumber'):
            assert after[key]==saved[key]
        assert after['payloads']['frame']['hash']==saved['payloads']['frame']['hash']
    if previous:
        paused(record(folder))

    with open_game([path],'tames') as p:
        p.expect('Detach')
        p.settle(.25)
        first = bytes(p.wire)
        p.key('z')
        p.settle(.32)
        p.step('menu' if releases else '?', 'Resume', 'Saves')
        if graphics is False:
            assert b'a=t,' not in p.wire, 'Kitty upload after the terminal rejected graphics'
        if not releases:
            p.step('end', '▸ Settings', 'Legacy key repeat')
        p.step('esc', 'Resumed')
        p.key('ctrl+d')
        p.exit()
    saved = record(folder)
    assert saved['frameNumber']>0
    expected = (240,160) if system=='gba' else (160,144)
    assert (saved['width'],saved['height'])==expected
    if system!='gba':
        image = folder/'generations'/saved['id']/'frame.bin'
        frame = _payload(image,saved['payloads']['frame'],160*144*4)
        corners = [int.from_bytes(frame[i*4:i*4+4],'little') for i in (0,159,143*160,144*160-1)]
        shades = [0xffadaaad,0xff525152] if system=='gb' else [0xffff0000,0xff0000ff]
        assert corners==[0xfffffbff,*shades,0xff000000], (system,corners)
    paused(saved)
    protocol = 'Kitty' if b'a=t,' in first else 'Sixel' if re.search(rb'\x1bP[0-9;]*q"',first) else 'text'
    if graphics=='sixel' and size==(64,20):
        assert protocol=='Sixel', text(first)[:140]
    return size, protocol, saved['frameNumber'], 'exact resume'


def controls(home, system='gba'):
    env,path,folder = game(home,system)
    config = home/'data'/'config.json'
    # A config in an unmarked directory is an upgrade input. Let the installed
    # player initialize the v2 root before introducing a conflicting key.
    with Player(env, ['--menu']) as p:
        p.expect('Select console')
        p.quit_home()
    assert json.loads((config.parent/'format.json').read_bytes())['version'] == 2
    # Use real launcher startup here. The offline sink imports FFI itself
    # before the controller starts, so disable menu sound via settings.
    config.write_bytes(b'{"version":2,"overrides":{"menuAudio":false}}')
    config.chmod(0o600)
    for name in ('tames', 'termgba'):
        with Matrix(environment(home), ['--menu'], name=name, shared_stderr=True) as p:
            p.expect('Select console')
            p.quit_home()
            assert b'ExperimentalWarning: FFI' not in p.wire
    conflict = json.dumps({'version':2,'overrides':{'systems':{system:{'bindings':{'a':'x'}}}}},
                          separators=(',',':')).encode()
    config.write_bytes(conflict)
    config.chmod(0o600)
    with Player(env, [path]) as p:
        p.expect('Use safe defaults', 'bindings.a')
        p.choose('Use safe defaults', 'Temporary settings')
        p.press('m',.3)
        p.key('ctrl+d')
        p.exit()
    assert config.read_bytes()==conflict and not (folder/'settings.json').exists()
    before = record(folder)
    with Player(env, ['--resume-paused']) as p:
        p.choose('Back up and reset All games', 'Keep all game saves', '▸ Cancel')
        p.choose('Back up and reset', 'Press a key to resume')
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']==before['frameNumber']
    assert [f.read_bytes() for f in config.parent.glob('settings-backup-*/settings.json')]==[conflict]
    assert json.loads(config.read_bytes()) == {'version':2, 'overrides':{}}
    # Keep the full binding list visible so navigation follows the labels.
    with Player(env, [path], size=(80,36)) as p:
        p.expect('Detach')
        p.step('esc', 'Saves', 'Restart…', 'Settings')
        p.choose('Settings', 'Apply to', 'This game', 'Menu audio', 'Controls')
        p.step('end', '▸ Controls')
        p.step('enter', '▸ Test controls')
        p.step('enter', 'Press a button')
        shoulders = ('L (a)','R (s)') if system=='gba' else ('Unassigned (a)','Unassigned (s)')
        p.send(b'\x1b[122;1:1u\x1b[97;1:1u\x1b[115;1:1u')
        p.expect('A (z)', *shoulders, gone='Press a button')
        p.send(b'\x1b[122;1:3u\x1b[97;1:3u\x1b[115;1:3u')
        released = p.expect('Press a button', gone=shoulders[0])
        assert not any('A (z)' in line for line in released)
        p.step('esc', '▸ Test controls')
        p.choose('A Z', 'Bind A')
        p.step('x', 'Swap controls', 'A will use x. B will use z.')
        p.step('esc', 'Test controls', 'A Z', 'B X')
        p.choose('A Z', 'Bind A')
        p.step('v', '▸ A V')
        assert json.loads((folder/'settings.json').read_bytes())['overrides']['bindings']['a']=='v'
        p.step('esc', 'Apply to', 'Controls')
        p.step('esc', 'Saves')
        p.step('esc', 'Resumed')
        p.press('h')
        p.key('ctrl+d')
        p.exit()
    assert not json.loads((folder/'settings.json').read_bytes())['overrides']['statusRow']
    print('Bindings, temporary changes, reset, pad chord, conflict and hidden row OK',flush=True)


def interruptions(home, system='gba'):
    env,path,folder = game(home,system)
    with Matrix(env,[path],graphics=False) as p:
        p.expect('Detach')
        p.settle(.2)
        p.send(b'\x1b[122;1:1u\x1b[32;1:1u')
        p.expect('4×')
        p.send(b'\x1b[O\x1b[O')
        p.settle(.45)
        frame=record(folder)['frameNumber']
        p.resize(11,4)
        p.settle(.45)
        p.send(b'\x1b[I\x1b[I')
        p.expect('Enlarge')
        p.resize(80,24)
        p.expect('Press a key to resume')
        # Neither a held repeat nor its release may wake the game.
        p.send(b'\x1b[122;1:2u\x1b[32;1:2u\x1b[122;1:3u\x1b[32;1:3u')
        p.settle(.2)
        p.expect('Press a key to resume')
        p.step('j', 'Resumed', gone='Press a key')
        p.step('esc', 'Saves')
        p.choose('Saves', 'Autosaves', 'Manual slots')
        p.step('right', 'Automatic progress', '▸ Slot 1 Empty')
        p.resize(11,4)
        p.expect('Enlarge')
        p.send(b'\x1b[O')
        p.settle(.25)
        p.resize(80,24)
        p.settle(.8)
        p.key('enter')
        p.settle(.15)
        p.send(b'\x1b[I')
        p.expect('Automatic progress', '▸ Slot 1 Empty', gone='Name slot')
        p.step('esc', '▸ Resume', gone='Automatic progress')
        p.step('esc', 'Press a key to resume')
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>frame
    assert json.loads((folder/'game.json').read_bytes())['record']['slots']==[None]*4
    print('Overlapping tiny pane, focus and Pause require a fresh wake key',flush=True)


class Echo(Matrix):
    echo_focus=True


def reattach(home, system='gba'):
    env,path,folder=game(home,system)
    with Echo(env,[path]) as p:
        p.expect('Detach')
        p.settle(.45)
        p.graphics=False
        p.wire.clear()
        p.send(b'\x1b[I')
        p.settle(.45)
        assert b'\x1b[14t' not in p.wire
        # A focus echo alone is inert. Change the reported pixels at the
        # same cell count to force a new measurement and renderer.
        p.cw, p.ch = 16, 32
        p.wire.clear()
        p.resize(p.cols, p.rows)
        p.expect('retry G')
        p.settle(.5)
        assert b'\x1b[14t' in p.wire and b'\x1b[<u' in p.wire and b'\x1b[>11u' in p.wire
        p.wire.clear()
        p.send(b'\x1b[I')
        p.settle(.45)
        assert b'\x1b[14t' not in p.wire
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Focus echoes ignored and changed pixels triggered a graphics recheck',flush=True)


class Background(Matrix):
    reported=False

    def read(self, timeout=.05):
        super().read(timeout)
        if not self.reported and b'\x1b[?1004h' in self.wire:
            self.reported=True
            self.send(b'\x1b[O\x1b[O')


def blurred(home, system='gba'):
    env,path,folder=game(home,system)
    with Background(env,[path],graphics=False) as p:
        p.expect('Waiting for focus')
        p.send(b'\x03')
        p.exit()
    assert not folder.exists()
    with Background(env,[path],graphics=False) as p:
        p.expect('Waiting for focus')
        assert p.reported
        p.key('j')
        p.settle(.25)
        assert not folder.exists()
        assert 'retryG' not in text(p.wire)
        p.send(b'\x1b[I\x1b[I')
        p.expect('Press a key to resume', 'retry G')
        p.step('j', 'Resumed', gone='Press a key')
        p.wire.clear()
        p.step('g', 'Retry video', 'retry G')
        assert b'\x1b[14t' in p.wire
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Started blurred, fresh wake and graphics retry OK',flush=True)


def tiny_start(home, system='gba'):
    env,path,folder=game(home,system)
    with Matrix(env,[path],size=(11,4),graphics=False) as p:
        p.expect('Enlarge')
        assert not folder.exists()
        p.resize(80,24)
        p.expect('Press a key to resume')
        p.step('j', 'Resumed', gone='Press a key')
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber']>0
    print('Tiny startup waited for a usable pane and a fresh key',flush=True)


def candidate_focus(home, terminal, mode, graphics, system='gba'):
    env,path,folder = game(home,system)
    env['TERMGBA_HOME'] = env['TAMES_HOME']
    args = (['--video','blocks'] if mode=='blocks' else []) + [path]
    query = b'\x1b[14t'
    rebuild = (b'\x1b[2J',b'\x1b[?1049l',b'\x1b[?1049h',b'\x1b[<u',b'\x1b[>11u')

    def retained(data):
        for seq in rebuild:
            assert seq not in data, (mode,graphics,seq)

    def repeated(paused=False):
        p.wire.clear()
        p.send(b'\x1b[I\x1b[I')
        p.settle(.45)
        retained(p.wire)
        assert query not in p.wire, (mode,graphics,'duplicate focus queried pixels')
        if paused:
            assert b'\x1b_G' not in p.wire, 'Changed a paused Kitty picture'

    with terminal(env,args,graphics=graphics) as p:
        initial = ' '.join(p.expect('Detach'))
        p.settle(.4)
        assert (b'a=t,' in p.wire) == (graphics and mode=='auto')
        assert ('retry G' in initial) == (not graphics)
        if mode=='blocks':
            assert 'Blocks' in initial
        repeated()
        p.wire.clear()
        p.send(b'\x1b[O')
        p.settle(.2)
        p.send(b'\x1b[I')
        p.expect('Press a key to resume')
        p.settle(.4)
        retained(p.wire)
        assert query not in p.wire
        repeated(paused=True)
        paused_frame = record(folder)['frameNumber']
        p.step('j', 'Resumed', gone='Press a key')
        p.settle(.4)
        if not graphics:
            p.graphics = True
            p.wire.clear()
            p.step('g', 'Esc Pause', gone='retry G')
            p.settle(.4)
            assert query in p.wire and b'a=t,' in p.wire
        repeated()
        p.key('ctrl+d')
        p.exit()
    assert record(folder)['frameNumber'] > paused_frame


def main():
    args = sys.argv[1:]
    system = args.pop() if args and args[-1] in ('gba','gb','gbc') else 'gba'
    if args==['--candidate-focus']:
        for terminal,mode,graphics in [(Echo,'auto',True),(Matrix,'blocks',True),(Echo,'auto',False)]:
            with tempfile.TemporaryDirectory() as tmp:
                candidate_focus(Path(tmp),terminal,mode,graphics,system)
        print('Candidate focus, forced Blocks and Kitty retry OK',flush=True)
        return
    if args==['--live']:
        size = tuple(os.get_terminal_size())
        if size not in SIZES:
            raise SystemExit('Use a 209 × 56, 80 × 24 or 64 × 20 test terminal.')
        with tempfile.TemporaryDirectory() as tmp:
            print(play(Path(tmp),size,Relay,system=system))
        return
    if args:
        raise SystemExit('Usage: python3 tests/fixtures/matrix-pty.py [--live | --candidate-focus] [gba|gb|gbc]')
    for check in (controls,interruptions,blurred,tiny_start,reattach):
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp),system)
    for size in SIZES:
        for cls, protocol, releases in [(Slow,'sixel',True),(Matrix,False,False)]:
            with tempfile.TemporaryDirectory() as tmp:
                print(cls.__name__,play(Path(tmp),size,cls,graphics=protocol,releases=releases,system=system),flush=True)


if __name__=='__main__':
    main()
