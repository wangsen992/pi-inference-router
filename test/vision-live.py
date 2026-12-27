"""Exercise a real Pi direct attachment and a separate Pi read-tool turn."""
import json, os, random, struct, subprocess, sys, tempfile, zlib
from pathlib import Path
if len(sys.argv) != 3:
    sys.exit('usage: python3 test/vision-live.py CLIENT_DIR PROVIDER/MODEL')
C = Path(sys.argv[1]).resolve()
MODEL = 'pi-router/' + sys.argv[2]
palette = {'red':(255,0,0),'blue':(0,0,255),'green':(0,160,0),'yellow':(255,255,0),'black':(0,0,0),'white':(255,255,255)}
def chunk(kind,b):return struct.pack('>I',len(b))+kind+b+struct.pack('>I',zlib.crc32(kind+b))
def image(path):
    order=random.SystemRandom().sample(list(palette),5)
    row=b'\0'+b''.join(bytes(palette[c])*64 for c in order)
    path.write_bytes(b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>2I5B',320,100,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(row*100))+chunk(b'IEND',b''));return order
for tool in (False,True):
    with tempfile.TemporaryDirectory() as d:
        path=Path(d)/'sample.png';expected=image(path)
        prompt=('Call read on sample.png. ' if tool else '')+'Name the five solid vertical bands from left to right. Reply only with five lowercase color names separated by spaces.'
        args=['pi','--no-session','--model',MODEL,'--thinking','low','--mode','json']+(['--tools','read'] if tool else ['--no-tools','@sample.png'])+['-p',prompt]
        run=subprocess.run(args,cwd=d,env={**os.environ,'PI_OFFLINE':'1','PI_CODING_AGENT_DIR':str(C)},capture_output=True,text=True,timeout=90,check=True)
        events=[json.loads(s) for s in run.stdout.splitlines() if s.startswith('{')];reads=[e for e in events if e.get('type')=='tool_execution_start' and e.get('toolName')=='read'];answers=[p['text'] for e in events if e.get('type')=='message_end' and e['message']['role']=='assistant' for p in e['message']['content'] if p['type']=='text']; answer=answers[-1].strip() if answers else '(no answer)';print('tool' if tool else 'direct',expected,answer,'read events:',len(reads),flush=True);assert answer.lower().rstrip('.').split()==expected and bool(reads)==tool
