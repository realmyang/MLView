'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateWorkflow, validateWorkflowStructure, quoteMatches, readSourceBytes, SourceReadError } = require('./harness').api;

const fixtures = [];
test.afterEach(() => {
  for (const root of fixtures.splice(0)) {
    fs.rmSync(root, {recursive:true, force:true});
  }
});

function fixture(prefix) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  fixtures.push(root);
  return root;
}

function document(file='pipeline.py') {
  return {workflowVersion:'1.0',title:'Training',producer:{kind:'host-llm',host:'codex'},revision:{id:'r1'},request:{question:'How?',scope:'training'},phases:[{id:'train',label:'Train'}],nodes:[{id:'n1',label:'Fit',phase:'train',basis:'observed',evidence:['e1']}],edges:[],findings:[],evidence:[{id:'e1',file,line:1,endLine:1,quote:'fit()'}],coverage:{status:'scoped',summary:'entrypoint',inspectedFiles:[file],limitations:[]}};
}

test('workflow validator enforces references and a parent forest', () => {
  const value=document();
  value.nodes.push({id:'n2',label:'Loop',phase:'missing',parent:'n2',basis:'observed',evidence:['nope']});
  const result=validateWorkflowStructure(value);
  assert.equal(result.document, undefined);
  assert.match(result.issues.map(x=>x.message).join('\n'), /unknown phase|forest/);
  assert.match(result.issues.map(x=>x.path).join('\n'), /evidence/);
});

test('workflow parent validation handles a maximum-depth chain and cycle iteratively', () => {
  const valid=document();
  valid.nodes=Array.from({length:2000},(_,i)=>({id:`n${i}`,label:`Node ${i}`,phase:'train',...(i?{parent:`n${i-1}`}:{}),basis:'inferred',evidence:[]}));
  valid.nodes.at(-1).basis='unresolved';
  assert.doesNotThrow(()=>validateWorkflowStructure(valid));
  assert.ok(validateWorkflowStructure(valid).document);
  valid.nodes[0].parent='n1999';
  const cyclic=validateWorkflowStructure(valid);
  assert.equal(cyclic.document,undefined);
  assert.match(cyclic.issues.map(x=>x.message).join('\n'),/forest/);
});

test('claims without evidence require unresolved basis except conceptual parent nodes', () => {
  const value=document();
  value.nodes=[
    {id:'parent',label:'Conceptual group',phase:'train',basis:'inferred',evidence:[]},
    {id:'child',label:'Leaf',phase:'train',parent:'parent',basis:'observed',evidence:[]},
    {id:'unknown',label:'Unknown leaf',phase:'train',basis:'unresolved',evidence:[]}
  ];
  value.edges=[
    {id:'unsupported-edge',source:'child',target:'unknown',label:'flows',basis:'inferred',evidence:[]},
    {id:'unknown-edge',source:'unknown',target:'child',label:'may flow',basis:'unresolved',evidence:[]}
  ];
  value.findings=[
    {id:'unsupported-finding',title:'Claim',message:'Unsupported',severity:'low',nodeIds:['child'],basis:'observed',evidence:[]},
    {id:'unknown-finding',title:'Unknown',message:'Unresolved',severity:'low',nodeIds:['unknown'],basis:'unresolved',evidence:[]}
  ];
  value.evidence=[];
  const result=validateWorkflowStructure(value);
  assert.equal(result.document,undefined);
  assert.deepEqual(result.issues.filter(issue=>issue.message.startsWith('empty evidence')).map(issue=>issue.path),[
    '$.nodes[1].evidence',
    '$.edges[0].evidence',
    '$.findings[0].evidence'
  ]);
});

test('workflow validator checks exact source quotes and workspace containment', async () => {
  const root=fixture('mlview-workflow-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  const valid=await validateWorkflow(document(),root);
  assert.equal(valid.issues.length,0);
  assert.deepEqual(valid.value.files,[await fs.promises.realpath(path.join(root,'pipeline.py'))]);
  const bad=document('../outside.py');
  bad.evidence[0].quote='wrong';
  const invalid=await validateWorkflow(bad,root);
  assert.equal(invalid.value,undefined);
  assert.match(invalid.issues.map(x=>x.message).join('\n'), /does not exist|escapes|workspace-relative/);
});

test('workflow validator resolves zero-based notebook cells', async () => {
  const root=fixture('mlview-notebook-');
  fs.writeFileSync(path.join(root,'flow.ipynb'),JSON.stringify({cells:[{source:['x = 1\n','fit(x)\n']}]}));
  const value=document('flow.ipynb'); value.evidence[0]={id:'e1',file:'flow.ipynb',cell:0,line:2,endLine:2,quote:'fit(x)'};
  const result=await validateWorkflow(value,root);
  assert.equal(result.issues.length,0);
});

test('workflow validator decides notebook evidence from the cell on disk', async () => {
  const root=fixture('mlview-notebook-open-');
  fs.writeFileSync(path.join(root,'flow.ipynb'),JSON.stringify({cells:[{source:['old()\n']}]}));
  const value=document('flow.ipynb'); value.evidence[0]={id:'e1',file:'flow.ipynb',cell:0,line:1,endLine:1,quote:'old()'};
  const result=await validateWorkflow(value,root);
  assert.equal(result.issues.length,0);
  assert.ok(result.value);
  value.evidence[0].cell=3;
  const missing=await validateWorkflow(value,root);
  assert.deepEqual(missing.issues.map(x=>x.path),['$.evidence[0].cell']);
});

test('published historical source changes are stale, while a forged current quote is invalid', async () => {
  const root=fixture('mlview-historical-');
  const source=path.join(root,'pipeline.py');
  fs.writeFileSync(source,'fit()\n');
  const value=document();
  value.verification={files:{'pipeline.py':crypto.createHash('sha256').update('fit()\n').digest('hex')},publishedAt:'2026-09-16T12:00:00Z'};
  fs.writeFileSync(source,'changed()\n');
  const historical=await validateWorkflow(value,root);
  assert.equal(historical.issues.length,0);
  assert.deepEqual(historical.value.staleFiles,[await fs.promises.realpath(source)]);

  value.verification.files['pipeline.py']=crypto.createHash('sha256').update('changed()\n').digest('hex');
  const forged=await validateWorkflow(value,root);
  assert.equal(forged.value,undefined);
  assert.match(forged.issues.map(x=>x.message).join('\n'),/does not exactly match/);
});

test('a deleted file from a published snapshot remains stale and contained', async () => {
  const root=fixture('mlview-deleted-');
  const value=document();
  value.verification={files:{'pipeline.py':crypto.createHash('sha256').update('fit()\n').digest('hex')},publishedAt:'2026-09-16T12:00:00Z'};
  const result=await validateWorkflow(value,root);
  assert.equal(result.issues.length,0);
  assert.deepEqual(result.value.staleFiles,[path.join(await fs.promises.realpath(root),'pipeline.py')]);
});

test('workflow validator watches inspected files beyond direct evidence', async () => {
  const root=fixture('mlview-inspected-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  fs.writeFileSync(path.join(root,'config.yaml'),'epochs: 3\n');
  const value=document(); value.coverage.inspectedFiles.push('config.yaml');
  const result=await validateWorkflow(value,root);
  assert.equal(result.issues.length,0);
  assert.ok(result.value.files.includes(await fs.promises.realpath(path.join(root,'config.yaml'))));
});

test('workflow validator reads a multiply-cited source once', async () => {
  const root=fixture('mlview-workflow-cache-');
  const source=path.join(root,'pipeline.py');
  fs.writeFileSync(source,'fit()\n');
  const value=document();
  value.evidence.push({id:'e2',file:'pipeline.py',line:1,endLine:1,quote:'fit()'});
  value.nodes[0].evidence.push('e2');
  value.verification={files:{'pipeline.py':crypto.createHash('sha256').update('fit()\n').digest('hex')},publishedAt:'2026-09-16T12:00:00Z'};
  let reads=0;
  const result=await validateWorkflow(value,root,{readBytes:async (file,limit)=>{reads++;assert.equal(limit,8*1024*1024);return fs.promises.readFile(file);}});
  assert.equal(result.issues.length,0);
  assert.equal(reads,1);
});

const sha=(bytes)=>crypto.createHash('sha256').update(bytes).digest('hex');
const published=(value,files)=>{value.verification={files:Object.fromEntries(Object.entries(files).map(([rel,bytes])=>[rel,sha(bytes)])),publishedAt:'2026-09-25T00:00:00Z'};return value;};

test('sources are hashed as raw bytes: CRLF, BOM and Latin-1 files match the helper digest', async () => {
  const root=fixture('mlview-raw-hash-');
  const crlf=Buffer.from('fit()\r\nstep()\r\n');
  const bom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('import torch\n')]);
  const latin1=Buffer.from([0x6e,0x61,0x6d,0x65,0x3d,0x63,0x61,0x66,0xe9,0x0a]);
  fs.writeFileSync(path.join(root,'pipeline.py'),crlf);
  fs.writeFileSync(path.join(root,'bom.py'),bom);
  fs.writeFileSync(path.join(root,'config.cfg'),latin1);
  const value=document();
  value.evidence.push({id:'e2',file:'bom.py',line:1,endLine:1,quote:'import torch'});
  value.nodes[0].evidence.push('e2');
  value.coverage.inspectedFiles.push('bom.py','config.cfg');
  published(value,{'pipeline.py':crlf,'bom.py':bom,'config.cfg':latin1});
  const result=await validateWorkflow(value,root);
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.value.stale,[]);
  assert.deepEqual(result.value.fingerprints,{'bom.py':sha(bom),'config.cfg':sha(latin1),'pipeline.py':sha(crlf)});
  // Unverified, the Latin-1 inspected file is fingerprinted without being decoded.
  delete value.verification;
  const draft=await validateWorkflow(value,root);
  assert.deepEqual(draft.issues,[]);
  assert.equal(draft.value.fingerprints['config.cfg'],sha(latin1));
});

test('a line-1 quote may include or omit the byte-order mark', async () => {
  const root=fixture('mlview-bom-');
  fs.writeFileSync(path.join(root,'bom.py'),Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('import torch\nfit()\n')]));
  for (const quote of ['import torch',String.fromCharCode(0xfeff)+'import torch']) {
    const value=document('bom.py');value.evidence[0].quote=quote;
    assert.deepEqual((await validateWorkflow(value,root)).issues,[],JSON.stringify(quote));
  }
  const second=document('bom.py');second.evidence[0]={id:'e1',file:'bom.py',line:2,endLine:2,quote:'fit()'};
  assert.deepEqual((await validateWorkflow(second,root)).issues,[]);
  const bad=document('bom.py');bad.evidence[0].quote='import  torch';
  assert.deepEqual((await validateWorkflow(bad,root)).issues.map(x=>x.path),['$.evidence[0].quote']);
});

test('a cited file that is not UTF-8 is an issue without a fingerprint and stale with one', async () => {
  const root=fixture('mlview-not-utf8-');
  const bytes=Buffer.from([0x66,0x69,0x74,0x28,0x29,0xff,0x0a]);
  fs.writeFileSync(path.join(root,'pipeline.py'),bytes);
  const draft=await validateWorkflow(document(),root);
  assert.deepEqual(draft.issues,[{path:'$.evidence[0].file',message:'cannot be decoded as UTF-8'}]);
  const verified=await validateWorkflow(published(document(),{'pipeline.py':bytes}),root);
  assert.deepEqual(verified.issues,[]);
  assert.deepEqual(verified.value.stale.map(x=>[x.rel,x.reason]),[['pipeline.py','unreadable']]);
});

test('isOwnedPath matches MLView artifacts, drafts and installed skills, case-insensitively', () => {
  const { isOwnedPath }=require('./harness').api;
  for (const rel of ['workflow.mlview.json','sub/Run.MLVIEW.JSON','.mlview/llm/run/draft.json','.MLView/notes.txt','a/b.draft.json','.agents/skills/mlview/SKILL.md','.Claude/Skills/MLView/references/x.md','.github/skills/mlview/scripts/artifact.py'])
    assert.equal(isOwnedPath(rel),true,rel);
  // U+017F (long s) and U+212A (Kelvin sign) fold to s and k, as APFS resolves them.
  for (const rel of ['.claude/\u017fkills/mlview/SKILL.md','.agents/s\u212aills/mlview/SKILL.md','.github/\u017fKILLS/mlview/x','other.mlview.j\u017fon','notes.draft.j\u017fon','.mlview/\u212a.md'])
    assert.equal(isOwnedPath(rel),true,rel);
  for (const rel of ['skills/mlview/SKILL.md','train.py','x.mlview.json.bak','.agents/skills/mlviewer/SKILL.md','a/.mlview/x','.mlv'+String.fromCharCode(0x130)+'ew/x','draft.json','.claude/\u0161kills/mlview/SKILL.md','\u212aeras.mlview.jsonl'])
    assert.equal(isOwnedPath(rel),false,rel);
});

test('trackedFiles lists cited files and non-owned inspected files once', () => {
  const { trackedFiles }=require('./harness').api;
  const value=document();
  value.coverage.inspectedFiles.push('config.yaml','workflow.mlview.json','.agents/skills/mlview/SKILL.md','config.yaml');
  assert.deepEqual(trackedFiles(value),['pipeline.py','config.yaml']);
});

test('evidence on MLView-owned files is a structural issue', () => {
  for (const file of ['workflow.mlview.json','.mlview/llm/run/draft.json','.agents/skills/mlview/SKILL.md']) {
    const value=document(file);
    const result=validateWorkflowStructure(value);
    assert.equal(result.document,undefined);
    assert.deepEqual(result.issues,[{path:'$.evidence[0].file',message:'evidence must cite project files, not an MLView artifact, draft or installed MLView skill file'}]);
  }
});

test('drive-qualified paths are rejected everywhere a workspace path is accepted', () => {
  const cases=[
    [(d)=>{d.evidence[0].file='C:/repo/pipeline.py';d.coverage.inspectedFiles=['pipeline.py'];},'$.evidence[0].file'],
    [(d)=>{d.request.entrypoints=['c:train.py'];},'$.request.entrypoints[0]'],
    [(d)=>{d.coverage.inspectedFiles.push('D:/data.csv');},'$.coverage.inspectedFiles[1]'],
    [(d)=>{d.verification={files:{'Z:/x.py':'0'.repeat(64)},publishedAt:'2026-09-25T00:00:00Z'};},'$.verification.files.Z:/x.py']
  ];
  for (const [mutate,at] of cases) {
    const value=document();mutate(value);
    const result=validateWorkflowStructure(value);
    assert.equal(result.document,undefined,at);
    assert.ok(result.issues.some(x=>x.path===at),`${at}: ${JSON.stringify(result.issues)}`);
  }
});

test('owned inspected entries are never touched and fingerprints outside tracked files are ignored', async () => {
  const root=fixture('mlview-owned-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  fs.writeFileSync(path.join(root,'notes.md'),'changed\n');
  const value=document();
  value.coverage.inspectedFiles.push('workflow.mlview.json','.agents/skills/mlview/SKILL.md');
  published(value,{'pipeline.py':Buffer.from('fit()\n'),'workflow.mlview.json':Buffer.from('older artifact'),'.agents/skills/mlview/SKILL.md':Buffer.from('original\n'),'notes.md':Buffer.from('original\n')});
  const result=await validateWorkflow(value,root);
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.value.stale,[]);
  assert.deepEqual(result.value.staleFiles,[]);
  assert.deepEqual(result.value.files,[path.join(await fs.promises.realpath(root),'pipeline.py')]);
  assert.deepEqual(Object.keys(result.value.fingerprints),['pipeline.py']);
});

test('inspected-only files: verified documents check keyed files, drafts require regular files', async () => {
  const root=fixture('mlview-inspected-rules-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  fs.mkdirSync(path.join(root,'data'));
  fs.writeFileSync(path.join(root,'data','sample.csv'),'a,b\n');
  const directory=document();directory.coverage.inspectedFiles.push('data');
  assert.deepEqual((await validateWorkflow(directory,root)).issues,[{path:'$.coverage.inspectedFiles[1]',message:'data must identify a regular file'}]);
  const missing=document();missing.coverage.inspectedFiles.push('gone.yaml');
  assert.deepEqual((await validateWorkflow(missing,root)).issues,[{path:'$.coverage.inspectedFiles[1]',message:'gone.yaml does not exist'}]);
  // A published revision checks only the files it fingerprinted.
  published(missing,{'pipeline.py':Buffer.from('fit()\n')});
  const verified=await validateWorkflow(missing,root);
  assert.deepEqual(verified.issues,[]);
  assert.deepEqual(verified.value.stale,[]);
  published(missing,{'pipeline.py':Buffer.from('fit()\n'),'gone.yaml':Buffer.from('epochs: 3\n')});
  const keyed=await validateWorkflow(missing,root);
  assert.deepEqual(keyed.issues,[]);
  assert.deepEqual(keyed.value.stale,[{rel:'gone.yaml',reason:'missing'}]);
  assert.deepEqual(keyed.value.staleFiles,[path.join(await fs.promises.realpath(root),'gone.yaml')]);
});

test('inspected files over 8 MiB are listed without a fingerprint, and stale if they had one', async () => {
  const root=fixture('mlview-oversize-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  fs.writeFileSync(path.join(root,'weights.bin'),Buffer.alloc(8*1024*1024+1,0x61));
  const value=document();value.coverage.inspectedFiles.push('weights.bin');
  const draft=await validateWorkflow(value,root);
  assert.deepEqual(draft.issues,[]);
  assert.deepEqual(Object.keys(draft.value.fingerprints),['pipeline.py']);
  published(value,{'pipeline.py':Buffer.from('fit()\n'),'weights.bin':Buffer.from('small at publish\n')});
  const verified=await validateWorkflow(value,root);
  assert.deepEqual(verified.value.stale.map(x=>[x.rel,x.reason]),[['weights.bin','too-large']]);
});

test('an unverified revision revalidated with its baseline turns a source edit into staleness', async () => {
  const root=fixture('mlview-baseline-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  const first=await validateWorkflow(document(),root);
  assert.deepEqual(first.value.fingerprints,{'pipeline.py':sha(Buffer.from('fit()\n'))});
  fs.writeFileSync(path.join(root,'pipeline.py'),'changed()\n');
  const withoutBaseline=await validateWorkflow(document(),root);
  assert.deepEqual(withoutBaseline.issues.map(x=>x.path),['$.evidence[0].quote']);
  const withBaseline=await validateWorkflow(document(),root,{baseline:first.value.fingerprints});
  assert.deepEqual(withBaseline.issues,[]);
  assert.deepEqual(withBaseline.value.stale.map(x=>[x.rel,x.reason]),[['pipeline.py','changed']]);
  // A baseline never applies to a published revision: its own fingerprints decide.
  const verified=published(document(),{'pipeline.py':Buffer.from('fit()\n')});
  const checked=await validateWorkflow(verified,root,{baseline:{'pipeline.py':sha(Buffer.from('changed()\n'))}});
  assert.deepEqual(checked.issues,[]);
  assert.deepEqual(checked.value.stale.map(x=>[x.rel,x.reason]),[['pipeline.py','changed']]);
});

test('malformed optional and nested values are rejected without throwing', () => {
  const mutations=[
    (d)=>{d.verification=[];},
    (d)=>{d.producer=null;},
    (d)=>{d.request.extra=true;},
    (d)=>{d.nodes[0].parent=[];},
    (d)=>{d.nodes[0].basis={};},
    (d)=>{d.nodes[0].evidence={};},
    (d)=>{d.findings=[{id:'f',title:'F',message:'M',severity:'low',nodeIds:{},basis:'observed',evidence:[]}];},
    (d)=>{d.coverage.inspectedFiles=[{}];},
    (d)=>{d.coverage.limitations=[''];},
    (d)=>{d.evidence[0].file='../escape.py';},
    (d)=>{d.request.entrypoints=['bad\\path.py'];},
    (d)=>{d.request.entrypoints=['./pipeline.py'];},
    (d)=>{d.coverage.inspectedFiles=['src//pipeline.py'];},
    (d)=>{d.verification={files:{'pipeline.py':'0'.repeat(64)},publishedAt:'2024-02-31T12:00:00Z'};},
    (d)=>{d.nodes[0].mystery='x';}
  ];
  for(const mutate of mutations){
    const value=document();mutate(value);
    assert.doesNotThrow(()=>validateWorkflowStructure(value));
    assert.equal(validateWorkflowStructure(value).document,undefined);
  }
});

test('a changed inspected-only file with a fingerprint is stale', async () => {
  const root=fixture('mlview-inspected-changed-');
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  fs.writeFileSync(path.join(root,'config.cfg'),'name=cafe\n');
  const value=document();value.coverage.inspectedFiles.push('config.cfg');
  published(value,{'pipeline.py':Buffer.from('fit()\n'),'config.cfg':Buffer.from('name=cafe\n')});
  const fresh=await validateWorkflow(value,root);
  assert.deepEqual(fresh.value.stale,[]);
  fs.writeFileSync(path.join(root,'config.cfg'),'name=changed\n');
  const changed=await validateWorkflow(value,root);
  assert.deepEqual(changed.issues,[]);
  assert.deepEqual(changed.value.stale.map(x=>[x.rel,x.reason]),[['config.cfg','changed']]);
  assert.deepEqual(changed.value.staleFiles,[path.join(await fs.promises.realpath(root),'config.cfg')]);
  assert.equal(changed.value.fingerprints['config.cfg'],sha(Buffer.from('name=changed\n')));
});

test('more than 2000 distinct tracked files is a structural issue, mirroring the helper', () => {
  const value=document();
  value.coverage.inspectedFiles=Array.from({length:2000},(_,i)=>`ctx/f${i}.txt`);
  const message='at most 2000 distinct tracked files (cited evidence files plus inspected project files) can be fingerprinted; list fewer files';
  assert.deepEqual(validateWorkflowStructure(value).issues,[{path:'$.coverage.inspectedFiles',message}]);
  value.coverage.inspectedFiles[1999]='pipeline.py';
  assert.deepEqual(validateWorkflowStructure(value).issues,[]);
  value.coverage.inspectedFiles[1999]='.mlview/notes.md';
  assert.deepEqual(validateWorkflowStructure(value).issues,[]);
});

test('links and aliases of MLView files are never cited or fingerprinted', async (t) => {
  const root=fs.realpathSync(fixture('mlview-owned-alias-'));
  fs.writeFileSync(path.join(root,'pipeline.py'),'fit()\n');
  const artifact=path.join(root,'workflow.mlview.json');
  fs.writeFileSync(artifact,'{"old":"artifact"}\n');
  const links=[];
  try { fs.symlinkSync('workflow.mlview.json',path.join(root,'notes.json')); links.push('notes.json'); } catch {}
  try { fs.linkSync(artifact,path.join(root,'copy.json')); links.push('copy.json'); } catch {}
  if (!links.length) { t.skip('links are unavailable here'); return; }
  const value=document();value.coverage.inspectedFiles.push(...links);
  // The published block holds a fingerprint of each alias, taken before the artifact is rewritten.
  published(value,Object.fromEntries([['pipeline.py',Buffer.from('fit()\n')],...links.map(rel=>[rel,Buffer.from('{"old":"artifact"}\n')])]));
  fs.writeFileSync(artifact,'{"new":"artifact"}\n'); // in place, so the hard link stays shared
  const result=await validateWorkflow(value,root,{ownedFiles:[artifact]});
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.value.stale,[]);
  assert.deepEqual(Object.keys(result.value.fingerprints),['pipeline.py']);
  if (links.includes('notes.json')) {
    const cited=document('notes.json');
    assert.deepEqual((await validateWorkflow(cited,root)).issues,[{path:'$.evidence[0].file',message:'evidence must cite project files, not an MLView artifact, draft or installed MLView skill file'}]);
  }
});

test('a JSON object with a non-function toString member is an issue, never a throw', () => {
  const hostile = () => JSON.parse('{"toString":1}');
  const cases = [
    [v => { v.producer.host = hostile(); }, '$.producer.host'],
    [v => { v.producer.host = [hostile()]; }, '$.producer.host'],
    [v => { v.phases[0].id = hostile(); }, '$.phases[0].id'],
    [v => { v.nodes[0].id = hostile(); }, '$.nodes[0].id'],
    [v => { v.nodes[0].basis = hostile(); }, '$.nodes[0].basis'],
    [v => { v.nodes[0].phase = hostile(); }, '$.nodes[0].phase'],
    [v => { v.edges = [{ id: 'e', source: hostile(), target: 'n1', label: 'x', basis: hostile(), evidence: ['e1'] }]; }, '$.edges[0].source'],
    [v => { v.evidence[0].line = hostile(); }, '$.evidence[0].line'],
    [v => { v.evidence[0].endLine = hostile(); }, '$.evidence[0].endLine'],
    [v => { v.evidence[0].cell = hostile(); }, '$.evidence[0].cell'],
    [v => { v.findings = [{ id: hostile(), title: 't', message: 'm', severity: hostile(), nodeIds: ['n1'], basis: 'observed', evidence: ['e1'] }]; }, '$.findings[0].severity'],
    [v => { v.nodes.push({ id: hostile(), label: 'Child', phase: 'train', parent: 'n1', basis: 'unresolved', evidence: [] }); }, '$.nodes[1].id']
  ];
  for (const [mutate, expected] of cases) {
    const value = document();
    mutate(value);
    let result;
    assert.doesNotThrow(() => { result = validateWorkflowStructure(value); }, expected);
    assert.equal(result.document, undefined, expected);
    assert.ok(result.issues.some(issue => issue.path === expected), `${expected}: ${JSON.stringify(result.issues)}`);
  }
});

test('workflow validator contains files when the workspace root is a filesystem root', async () => {
  const dir = await fs.promises.realpath(fixture('mlview-fsroot-'));
  const file = path.join(dir, 'pipeline.py');
  fs.writeFileSync(file, 'fit()\n');
  const fsRoot = path.parse(file).root;
  const rel = path.relative(fsRoot, file).split(path.sep).join('/');
  const result = await validateWorkflow(document(rel), fsRoot);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.value.files, [await fs.promises.realpath(file)]);
});

test('workflow validator caps cited notebook JSON nesting depth at 500 levels', async () => {
  const root = fixture('mlview-nb-depth-');
  const makeNotebook = (extraDepth) =>
    '{"cells":[{"source":["fit()\\n"]}],"extra":' + '['.repeat(extraDepth) + ']'.repeat(extraDepth) + '}';
  const value = document('flow.ipynb');
  value.evidence[0] = { id: 'e1', file: 'flow.ipynb', cell: 0, line: 1, endLine: 1, quote: 'fit()' };

  // Root object (1) plus 499 nested arrays = depth 500: accepted.
  fs.writeFileSync(path.join(root, 'flow.ipynb'), makeNotebook(499));
  const atLimit = await validateWorkflow(value, root);
  assert.deepEqual(atLimit.issues, []);

  // Root object (1) plus 500 nested arrays = depth 501: rejected without recursing.
  fs.writeFileSync(path.join(root, 'flow.ipynb'), makeNotebook(500));
  const overLimit = await validateWorkflow(value, root);
  assert.equal(overLimit.value, undefined);
  assert.deepEqual(overLimit.issues, [{ path: '$.evidence[0].cell', message: 'does not resolve to a notebook cell' }]);
});

test('fingerprints preserve an own "__proto__" key for verified and baseline-tracked documents', async () => {
  const root = fixture('mlview-proto-file-');
  const protoPath = path.join(root, '__proto__');
  fs.writeFileSync(protoPath, 'fit()\n');
  const unverified = document('__proto__');
  const first = await validateWorkflow(unverified, root);
  assert.deepEqual(first.issues, []);
  assert.equal(Object.prototype.hasOwnProperty.call(first.value.fingerprints, '__proto__'), true);
  const initialHash = sha(Buffer.from('fit()\n'));
  assert.equal(first.value.fingerprints['__proto__'], initialHash);

  const verified = JSON.parse(JSON.stringify(unverified));
  verified.verification = JSON.parse(`{"files":{"__proto__":${JSON.stringify(initialHash)}},"publishedAt":"2026-09-25T00:00:00Z"}`);
  const checked = await validateWorkflow(verified, root);
  assert.deepEqual(checked.issues, []);
  assert.equal(Object.prototype.hasOwnProperty.call(checked.value.fingerprints, '__proto__'), true);
  assert.deepStrictEqual(checked.value.fingerprints, verified.verification.files);

  // Editing __proto__ marks the unverified document stale against its baseline rather than invalid.
  fs.writeFileSync(protoPath, 'changed()\n');
  const afterEdit = await validateWorkflow(unverified, root, { baseline: first.value.fingerprints });
  assert.deepEqual(afterEdit.issues, []);
  assert.deepEqual(afterEdit.value.stale.map(s => [s.rel, s.reason]), [['__proto__', 'changed']]);
  assert.equal(afterEdit.value.fingerprints['__proto__'], sha(Buffer.from('changed()\n')));
});

test('a symlinked artifact targeting a single-link non-owned filename is still recognized as owned', async (t) => {
  const root = await fs.promises.realpath(fixture('mlview-owned-symlink-'));
  fs.writeFileSync(path.join(root, 'pipeline.py'), 'fit()\n');
  const target = path.join(root, 'plain.json');
  fs.writeFileSync(target, '{"artifact":true}\n');
  const artifactLink = path.join(root, 'workflow.mlview.json');
  try {
    fs.symlinkSync('plain.json', artifactLink);
  } catch {
    t.skip('symlinks are unavailable here');
    return;
  }
  const cited = document('plain.json');
  cited.evidence[0].quote = '{"artifact":true}';
  const citedResult = await validateWorkflow(cited, root, { ownedFiles: [artifactLink] });
  assert.deepEqual(citedResult.issues, [{ path: '$.evidence[0].file', message: 'evidence must cite project files, not an MLView artifact, draft or installed MLView skill file' }]);

  const listed = document();
  listed.coverage.inspectedFiles.push('plain.json');
  const listedResult = await validateWorkflow(listed, root, { ownedFiles: [artifactLink] });
  assert.deepEqual(listedResult.issues, []);
  assert.deepEqual(Object.keys(listedResult.value.fingerprints), ['pipeline.py']);
});

test('quoteMatches handles line-1 BOM and rejects wide-range mismatches without joining the full slice', () => {
  assert.equal(quoteMatches('\ufefffit()', ['fit()', 'eval()'], 1, 1), true);
  assert.equal(quoteMatches('fit()', ['\ufefffit()', 'eval()'], 1, 1), true);
  assert.equal(quoteMatches('\ufeffeval()', ['fit()', 'eval()'], 2, 2), false);
  assert.equal(quoteMatches('fit()\neval()', ['fit()', 'eval()'], 1, 2), true);
  const many = Array.from({ length: 400000 }, () => 'a');
  const started = Date.now();
  for (let i = 0; i < 500; i++) {
    assert.equal(quoteMatches('mismatch', many, 1, many.length), false);
  }
  assert.ok(Date.now() - started < 1000, 'wide-range quoteMatches rejected in O(1)');
});

test('validateWorkflow deduplicates multi-citation and inspected alias reads and readSourceBytes enforces bounded handle reads', async (t) => {
  const root = await fs.promises.realpath(fixture('mlview-cache-bound-'));
  const py = path.join(root, 'pipeline.py');
  const nb = path.join(root, 'notes.ipynb');
  const bin = path.join(root, 'weights.bin');
  fs.writeFileSync(py, 'fit()\neval()\n');
  fs.writeFileSync(nb, JSON.stringify({ cells: [{ source: ['a()\n'] }, { source: ['b()\n'] }] }));
  fs.writeFileSync(bin, Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x02]));
  const pyAlias = path.join(root, 'alias.py');
  const binAlias = path.join(root, 'weights_alias.bin');
  try {
    fs.symlinkSync('pipeline.py', pyAlias);
    fs.symlinkSync('weights.bin', binAlias);
  } catch {
    t.skip('symlinks are unavailable here');
    return;
  }

  const doc = document('pipeline.py');
  doc.evidence = [
    { id: 'e1', file: 'pipeline.py', line: 1, endLine: 1, quote: 'fit()' },
    { id: 'e2', file: 'pipeline.py', line: 2, endLine: 2, quote: 'eval()' },
    { id: 'e3', file: 'notes.ipynb', cell: 0, line: 1, endLine: 1, quote: 'a()' },
    { id: 'e4', file: 'notes.ipynb', cell: 1, line: 1, endLine: 1, quote: 'b()' }
  ];
  doc.nodes[0].evidence = ['e1', 'e2', 'e3', 'e4'];
  doc.coverage.inspectedFiles = ['pipeline.py', 'alias.py', 'notes.ipynb', 'weights.bin', 'weights_alias.bin'];

  const counts = new Map();
  const trackingRead = async (absPath, limit) => {
    const real = await fs.promises.realpath(absPath);
    counts.set(real, (counts.get(real) || 0) + 1);
    return readSourceBytes(absPath, limit);
  };
  const res = await validateWorkflow(doc, root, { readBytes: trackingRead });
  assert.deepEqual(res.issues, []);
  assert.equal(counts.get(py), 1, 'multiply-cited source and its inspected alias read once');
  assert.equal(counts.get(nb), 1, 'multiply-cited notebook read once');
  assert.equal(counts.get(bin), 1, 'binary inspected file and its symlink alias read once');
  assert.equal(res.value.fingerprints['pipeline.py'], sha(fs.readFileSync(py)));
  assert.equal(res.value.fingerprints['alias.py'], sha(fs.readFileSync(py)));
  assert.equal(res.value.fingerprints['weights.bin'], sha(fs.readFileSync(bin)));
  assert.equal(res.value.fingerprints['weights_alias.bin'], sha(fs.readFileSync(bin)));
  assert.equal(res.value.fingerprints['notes.ipynb'], sha(fs.readFileSync(nb)));

  // Bounded handle reader rejects files larger than limit and directories.
  await assert.rejects(() => readSourceBytes(py, 4), (err) => err instanceof SourceReadError && err.reason === 'too-large');
  await assert.rejects(() => readSourceBytes(root, 1024), (err) => err instanceof SourceReadError && err.reason === 'not-regular');
  const raw = await readSourceBytes(py, 1024);
  assert.equal(Buffer.from(raw).toString('utf8'), 'fit()\neval()\n');
});

test('validateWorkflow maps non-ENOENT realpath errors to unreadable instead of missing', async () => {
  const root = await fs.promises.realpath(fixture('mlview-realpath-err-'));
  fs.writeFileSync(path.join(root, 'ok.py'), 'fit()\n');
  const origRealpath = fs.promises.realpath;
  const errWith = (code) => Object.assign(new Error(code), { code });
  fs.promises.realpath = async (target, ...rest) => {
    const base = path.basename(String(target));
    if (base === 'locked.py') throw errWith('EACCES');
    if (base === 'loop.py') throw errWith('ELOOP');
    return origRealpath.call(fs.promises, target, ...rest);
  };
  try {
    // 1. Draft (unverified): EACCES / ELOOP report 'cannot be read'; ENOENT reports 'does not exist'.
    const draft = document('locked.py');
    draft.evidence.push({ id: 'e2', file: 'gone.py', line: 1, endLine: 1, quote: 'x' });
    draft.nodes[0].evidence = ['e1', 'e2'];
    draft.coverage.inspectedFiles = ['loop.py', 'missing_insp.py'];
    const draftRes = await validateWorkflow(draft, root);
    assert.deepEqual(draftRes.issues, [
      { path: '$.evidence[0].file', message: 'cannot be read' },
      { path: '$.evidence[1].file', message: 'does not exist' },
      { path: '$.coverage.inspectedFiles[0]', message: 'loop.py cannot be read' },
      { path: '$.coverage.inspectedFiles[1]', message: 'missing_insp.py does not exist' }
    ]);

    // 2. Verified: EACCES / ELOOP mark stale as 'unreadable'; ENOENT marks 'missing'.
    const verified = document('locked.py');
    verified.evidence.push({ id: 'e2', file: 'gone.py', line: 1, endLine: 1, quote: 'x' });
    verified.nodes[0].evidence = ['e1', 'e2'];
    verified.coverage.inspectedFiles = ['loop.py', 'missing_insp.py'];
    const h0 = sha(Buffer.from('fit()\n'));
    verified.verification = {
      files: { 'locked.py': h0, 'gone.py': h0, 'loop.py': h0, 'missing_insp.py': h0 },
      publishedAt: '2026-09-25T00:00:00Z'
    };
    const verRes = await validateWorkflow(verified, root);
    assert.deepEqual(verRes.issues, []);
    assert.deepEqual(verRes.value.stale.map((s) => [s.rel, s.reason]), [
      ['gone.py', 'missing'],
      ['locked.py', 'unreadable'],
      ['loop.py', 'unreadable'],
      ['missing_insp.py', 'missing']
    ]);
  } finally {
    fs.promises.realpath = origRealpath;
  }
});

test('readSourceBytes and validateWorkflow reject a POSIX FIFO without blocking', { skip: process.platform === 'win32' }, async () => {
  const { execFileSync } = require('node:child_process');
  const root = await fs.promises.realpath(fixture('mlview-fifo-src-'));
  const fifo = path.join(root, 'pipe.py');
  execFileSync('mkfifo', [fifo]);
  fs.writeFileSync(path.join(root, 'ok.py'), 'fit()\n');

  await assert.rejects(
    () => readSourceBytes(fifo, 1024),
    (err) => err instanceof SourceReadError && err.reason === 'not-regular'
  );

  const cited = document('pipe.py');
  const citedRes = await validateWorkflow(cited, root);
  assert.deepEqual(citedRes.issues, [{ path: '$.evidence[0].file', message: 'must identify a regular file' }]);

  const inspected = document('ok.py');
  inspected.coverage.inspectedFiles = ['ok.py', 'pipe.py'];
  const inspectedRes = await validateWorkflow(inspected, root);
  assert.deepEqual(inspectedRes.issues, [{ path: '$.coverage.inspectedFiles[1]', message: 'pipe.py must identify a regular file' }]);
});
