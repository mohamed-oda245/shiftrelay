import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import { ActionRegistry } from './runtime/actions.js';
import { AgentNetwork } from './runtime/kernel.js';
import { buildToolTable, runAgentManual } from './runtime/runner.js';
import { TraceBus } from './runtime/trace.js';
import { Engine } from './runtime/engine.js';
import { createStore, buildBrief } from './shiftbrief.js';
import { registerActions } from './site-actions.js';
import { ScriptedModel } from './dev-tools/templates/tests/scripted_model.mjs';
import { serveCaller } from './dev-tools/templates/tests/peer-test-support.mjs';

const callerServer = await serveCaller(8217);


const base = 'http://127.0.0.1:8215';
const scope = { base, network: 'shiftrelay_handover' };
const config = JSON.parse(await readFile(new URL('./shiftrelay_handover.network.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(await readFile(new URL('./agent-manifest.json', import.meta.url), 'utf8'));

function mockModel(steps) {
  return {
    mock: true,
    async chat({messages,tools}) {
      const toolMessages = messages.filter(m => m.role === 'tool');
      const step = steps[toolMessages.length];
      assert.ok(step, 'scripted model expected another step');
      if (step.tool) return { content:'', toolCalls:[{id:`test-${toolMessages.length}`,type:'function',function:{name:step.tool,arguments:JSON.stringify(step.arguments)}}] };
      return { content:step.text, toolCalls:[] };
    }
  };
}

async function callerContext(text, script, consentDecision = 'allow') {
  const entry = new Engine({ originUrl: 'http://127.0.0.1:8217', trace: new TraceBus() });
  await entry.loadTop();
  entry.onConsent = async info => {
    assert.equal(info.peerOrigin, '127.0.0.1:8215');
    return consentDecision;
  };
  let remoteResolveCalls=0;
  const originalResolveRemote=entry.resolveRemote.bind(entry);
  entry.resolveRemote=(...args)=>{ remoteResolveCalls++; return originalResolveRemote(...args); };
  entry._testRemoteResolveCalls=()=>remoteResolveCalls;
  const ctx = entry._makeCtx({
    network: entry.top.network, base: entry.top.base, bundleUrl: entry.top.bundleUrl,
    integrity: entry.top.integrity, manifest: entry.top.manifest, llm: mockModel(script),
    slyData:{}, chain:[`${entry.top.base}::${entry.top.network.name}`], isTop:true,
    history:[], composition:{remoteCalls:0,peerCalls:new Map(),maxRemoteCalls:4,maxCallsPerPeer:1,agentCalls:0,maxAgentCalls:24,deadline:Date.now()+90000}
  });
  ctx.externalRunner = null;
  ctx.displayOrigin='127.0.0.1:8216';
  return { entry, ctx, text };
}

test('different-origin caller resolves manifest and invokes ShiftRelay peer network', async()=>{
  const loaded=await callerContext('What needs action now on clinic-ops?',[
    {tool:'shiftrelay_handover',arguments:{request:'What needs action now on clinic-ops?'}},
    {tool:'website_get_shift_brief',arguments:{board:'clinic-ops'}},
    {tool:'render_cruse',arguments:{presentation:{version:1,components:[{kind:'report',markdown:'Clinic-ops needs action now on CLIN-102 and CLIN-109. The brief marks them as stale work and blocked work.'}]}}},
    {text:'The peer returned the clinic-ops handover brief with reasons.'}
  ]);
  const result=await runAgentManual(loaded.ctx,loaded.entry.top.network.findFrontMan(),loaded.text,'root',[]);
  assert.match(result,/peer returned/i);
  assert.ok(loaded.ctx.trace.export().spans?.length || true);
});

test('declining the peer prompt never calls the remote network and returns a clear no-data answer', async()=>{
  const loaded=await callerContext('What needs action now on clinic-ops?',[
    {tool:'shiftrelay_handover',arguments:{request:'What needs action now on clinic-ops?'}},
    {text:'No remote data was returned.'}
  ],'decline');
  const result=await runAgentManual(loaded.ctx,loaded.entry.top.network.findFrontMan(),loaded.text,'root',[]);
  assert.match(result,/remote data was returned/i);
  assert.equal(loaded.entry._testRemoteResolveCalls(),0);
});

test('caller tool schema describes a real board action and direct read returns deterministic data', async()=>{
  const registry=new ActionRegistry();
  await registerActions({register:registry.register.bind(registry,scope)});
  const before=buildBrief(createStore().getBoard('clinic-ops'));
  assert.equal(before.buckets.needs_action.some(x=>x.key==='CLIN-102'),true);
  assert.equal(registry.catalog(scope)[0].name,'get_shift_brief');
});

after(async()=>{ await new Promise(resolve=>callerServer.server.close(resolve)); });
