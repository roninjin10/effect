import subprocess as sp,sys,time,os,json,re,pathlib,hashlib,collections
P=pathlib.Path
root=P.cwd()
project,offset=sys.argv[1],int(sys.argv[2])
results=root/'results';results.mkdir(exist_ok=True)
out=results/'measurements.jsonl'
effect=project=='effect'
fork,tip,version=('roninjin10/effect','ae6ddf87a138ea4f7fb241964c9bbdabee1bd7a9','11.20.0') if effect else ('smithersai/t3code','0148ab9733477985b67779859449aea978fddc49','12.26.0')
pin='65d06c178a6aaba1f9120eb1a06b925fbc04b9cc'
setup='pnpm --package=https://codeload.github.com/smithersai/smithers/tar.gz/65d06c178a6aaba1f9120eb1a06b925fbc04b9cc dlx smithers init --write --pin=65d06c178a6aaba1f9120eb1a06b925fbc04b9cc'.split()
sp.run(['git','clone','-q','--single-branch','--no-tags','--depth=40','-b','upstream-'+tip[:8],'https://github.com/'+fork+'.git','source'],check=True)
base=root/'source'
sp.run(['npm','install','--no-audit','--no-fund','--prefix',str(root/'tools'),'pnpm@'+version],check=True)
os.environ.update(PATH=str(root/'tools/node_modules/.bin')+':'+os.environ['PATH'],CI='true',GIT_AUTHOR_NAME='Local benchmark',GIT_AUTHOR_EMAIL='local@example.org',GIT_COMMITTER_NAME='Local benchmark',GIT_COMMITTER_EMAIL='local@example.org')
os.chdir(base)
def git(*args):
 return sp.check_output(['git',*args],text=True).strip()
assert git('rev-parse','HEAD')==tip
revs=[git('rev-parse',tip+'~'+str(j)) for j in range(offset+3,offset-1,-1)]
assert not git('diff','--name-only',revs[0],revs[-1],'--','package.json','pnpm-lock.yaml','pnpm-workspace.yaml','vitest.config.ts','apps/web/vite.config.ts')
git('switch','-q','--detach',revs[0])
sp.run(['pnpm',*([] if effect else ['--filter','@t3tools/web...','--filter','@t3tools/monorepo']),'install','--frozen-lockfile','--ignore-scripts','--reporter=append-only'],check=True)
sp.run(setup,check=True)
assert git('diff','--name-only')=='package.json'
git('add','package.json')
previous=git('commit-tree',git('write-tree'),'-p',revs[0],'-m','Local setup only')
git('restore','--staged','package.json')
assert git('diff','--name-only',previous,'--')==''
cwd=base if effect else base/'apps/web'
original=[str(base/'node_modules/.bin/vitest'),'run','--project','effect','--project','effect-isolated'] if effect else [str(base/'node_modules/.bin/vp'),'test','run','--project','unit']
def measure(cmd,folder,log):
 with open(log,'w') as f:
  start=time.monotonic()
  result=sp.run(cmd,cwd=folder,stdout=f,stderr=sp.STDOUT,timeout=900)
  seconds=round(time.monotonic()-start,3)
 if result.returncode: print('Failed',log,log.read_text()[-1200:])
 return seconds,result.returncode
def inventory(path):
 if not path.exists():return {}
 report=json.loads(path.read_text())
 rows={}
 for f in report['testResults']:
  key=os.path.relpath(f['name'],base)
  cases=sorted((a['fullName'],a['status']) for a in f['assertionResults'])
  for a in f['assertionResults']:
   if a['status']=='failed':
    err=dict(report=path.name,file=key,test=a['fullName'],error=str(a.get('failureMessages',''))[:700])
    print(json.dumps(err),flush=True)
    with (results/'failures.json').open('a') as log:log.write(json.dumps(err)+'\n')
  if key in rows:raise ValueError('duplicate '+key)
  rows[key]=[f['status'],len(cases),hashlib.sha256(json.dumps(cases).encode()).hexdigest()]
 return rows
def full(key):
 path=root/(key+'.json')
 secs,code=measure(original+['--reporter=json','--outputFile='+str(path)],cwd,results/(key+'.log'))
 return secs,code,inventory(path)
def run(key,rev):
 path=root/(key+'-affected.json');log=results/(key+'-affected.log')
 secs,code=measure(['pnpm','smithers','affected','--explain','--base',rev,'--report',str(path)],base,log)
 info=next((json.loads(line) for line in log.read_text().splitlines() if line.startswith('{"project":')),None)
 if not info:raise ValueError(log.read_text()[-1500:])
 return secs,code,inventory(path),info
_,code,prior=full('parent')
print('Warmup',revs[0],code,len(prior))
assert len(prior)>(500 if effect else 300)
# Prepare syntax on the actual parent. Only syntax, never outcomes, is cached by this adapter.
sp.run(['pnpm','smithers','affected','--base',revs[0]+'^','--dry-run'],stdout=sp.DEVNULL,check=True)
failed=False
for i,sha in enumerate(revs[1:]):
 key=sha[:10]
 git('switch','-q','--detach',sha)
 assert git('diff','--name-only')=='package.json'
 assert git('rev-parse','HEAD^')==revs[i]
 print('Trial',project,sha,flush=True)
 if (offset+i)%2==0:
  a,ac,affected,plan=run(key,previous)
  b,bc,current=full(key)
 else:
  b,bc,current=full(key)
  a,ac,affected,plan=run(key,previous)
 merged={**prior,**affected}
 different=sorted(k for k in current.keys()|merged.keys() if current.get(k)!=merged.get(k))
 missing=sorted(set(plan['selected'])-affected.keys())
 pr=int(re.findall(r'#(\d+)',git('show','-s','--format=%s',sha))[-1])
 row=dict(project=project,pr=pr,head=sha,parent=revs[i],first='affected' if (offset+i)%2==0 else 'full',full=b,affected=a,fullExit=bc,affectedExit=ac,parentExit=code,files=len(current),tests=sum(x[1] for x in current.values()),selected=len(plan['selected']),ran=len(affected),reason=plan['reason'],missing=missing,different=different)
 print(json.dumps(row)[:1000])
 with open(out,'a') as f:f.write(json.dumps(row)+'\n')
 (results/(key+'-evidence.json')).write_text(json.dumps(dict(full=current,prior=prior,affected=affected,plan=plan)))
 failed |= bool(code or ac or bc or different or missing or len(current)<300)
 prior=current;code=bc
 git('add','package.json')
 previous=git('commit-tree',git('write-tree'),'-p',sha,'-m','Local setup only')
 git('restore','--staged','package.json')
sys.exit(int(failed))
