"""Check OpenTUI transport bytes independently of the host's reported geometry."""
import base64
import re
import tempfile
import zlib
from .candidate import Terminal, environment

def capture(mode):
    with tempfile.TemporaryDirectory() as tmp:
        env=environment(tmp)
        grid=(120,34) if mode=='integer' else (113,34)
        cell=(10,21)
        sixel=mode=='sixel'
        if sixel:
            env['TERM_PROGRAM']='xterm'
            grid,cell=(64,20),(4,7)
        with Terminal(env,['--experimental-ffi','tests/fixtures/raster.mjs',mode],
                      executable='node',size=grid,cell=cell,graphics='sixel' if sixel else True) as p:
            p.exit()
            return bytes(p.output)

def kitty(raw):
    parts=[]
    for m in re.finditer(rb'\x1b_G([^\x1b]+)\x1b\\',raw):
        header,_,data=m[1].partition(b';')
        fields=dict(x.split('=',1) for x in header.decode().split(','))
        action=fields.get('a')
        if action=='t':
            upload=fields
            parts=[data]
        elif action is None and parts:
            parts.append(data)
        elif action=='p' and parts and fields['i']==upload['i']:
            assert upload['f']=='24' and upload.get('o') in (None,'z')
            w,h=int(upload['s']),int(upload['v'])
            assert tuple(int(fields[k]) for k in 'xywh')==(0,0,w,h)
            placement=tuple(int(fields[k]) for k in 'cr')
            rgb=base64.b64decode(b''.join(parts),validate=True)
            if upload.get('o')=='z':
                rgb=zlib.decompress(rgb)
            assert len(rgb)==w*h*3
            return (w,h),placement,rgb,raw[max(0,m.start()-12):m.start()]
    raise AssertionError('No placed Kitty transfer')

def nearest(source,w,h):
    xs=[((2*x+1)*len(source[0]))//(2*w) for x in range(w)]
    return b''.join(b''.join(row[x] for x in xs) for y in range(h)
                    for row in [source[((2*y+1)*len(source))//(2*h)]])

def decode_sixel(raw):
    match=re.search(rb'\x1bP[0-9;]*q"1;1;(\d+);(\d+)([^\x1b]+)\x1b\\',raw)
    assert match,'expected Sixel DCS'
    w,h=map(int,match.group(1,2))
    assert (w,h)==(256,133)
    data=match[3]
    palette={}
    out=[None]*(w*h)
    pos=x=y=0
    while pos<len(data):
        token=re.match(rb'#(\d+)(?:;2;(\d+);(\d+);(\d+))?|([$-])|(?:!(\d+))?([?-~])',data[pos:])
        assert token,data[pos:pos+24]
        pos+=token.end()
        if token[1]:
            index=int(token[1])
            if token[2]:
                palette[index]=tuple(map(int,token.group(2,3,4)))
        elif token[5]:
            x=0
            if token[5]==b'-': y+=6
        else:
            count=int(token[6] or b'1')
            assert x+count<=w
            for bit in range(6):
                if (token[7][0]-63)&(1<<bit):
                    assert y+bit<h
                    offset=(y+bit)*w+x
                    out[offset:offset+count]=[palette[index]]*count
            x+=count
    assert len(palette)==4
    colors=[(239,55,42),(13,236,114),(21,36,234),(239,170,5)]
    for i,value in enumerate(out):
        source=((2*(i%w)+1)*240)//(2*w)
        # Sixel uses integer percentages per palette channel.
        assert value==tuple(round(c*100/255) for c in colors[source//64]),(i,value)

def check_rasters():
    source=[[((i*7919)&0xffffff).to_bytes(3,'big') for i in range(240*y,240*y+240)] for y in range(160)]
    dims,box,rgb,cursor=kitty(capture('integer'))
    assert dims==(960,651) and box==(96,31) and cursor.endswith(b'\x1b[2;13H')
    pad=bytes.fromhex('0e171e')*960
    squares=b''.join(b''.join(c*4 for c in row)*4 for row in source)
    assert rgb==pad*5+squares+pad*6
    dims,box,rgb,_=kitty(capture('fractional'))
    assert dims==(1130,693) and box==(113,33) and rgb==nearest(source,*dims)
    dims,box,rgb,_=kitty(capture('fast'))
    assert dims==(240,160) and box==(113,33) and rgb==b''.join(map(b''.join,source))
    dims,box,rgb,_=kitty(capture('smooth'))
    assert dims==(1130,693) and box==(113,33)
    # For a one-pixel diagonal, Scale2x extends exactly the neighboring
    # quarter pixel on each side of the diagonal. The edges clamp.
    blue,pink=bytes.fromhex('03a0e5'),bytes.fromhex('fbaca0')
    diagonal=[[blue if x<=y else pink for x in range(240)] for y in range(160)]
    expanded=[]
    for y in range(320):
        row=[]
        for x in range(480):
            a,b=x//2,y//2
            color=diagonal[b][a]
            if a==b and a>0 and x%2 and not y%2: color=pink
            if a==b+1 and b<159 and not x%2 and y%2: color=blue
            row.append(color)
        expanded.append(row)
    assert rgb==nearest(expanded,*dims) and rgb!=nearest(diagonal,*dims)
    decode_sixel(capture('sixel'))
    print('Decoded padded 4x, fractional Sharp, Fast, Scale2x and four-color Sixel.')
