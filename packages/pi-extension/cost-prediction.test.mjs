import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost, predictTokens } from './cost-prediction.mjs';

const endpoint = 'a'.repeat(64);
const candidates = [{ candidate_id:'a',provider:'demo',model:'one',endpoint },
  { candidate_id:'b',provider:'demo',model:'two',endpoint:'b'.repeat(64) }];
const profile = { kind:'code_implement',difficulty:'routine',requirements:['tools','structured_output'] };
const sample = { role:'ordinary',outcome:'completed',model:'demo/one',selected:'demo/one',usageEndpoint:endpoint,
  ...profile,input:4000,output:600,cacheRead:3000,cacheWrite:0,tokens:7600 };
const price = { status:'known', source:'official', input_per_million:2,output_per_million:4,cache_read_per_million:1 };

test('five samples start prediction gradually, twelve have equal weight with the standard workload', () => {
  const rows = Array.from({ length:12 },() => sample);
  assert.equal(predictTokens(rows.slice(0,4),profile,candidates).size,0);
  const estimates = predictTokens(rows,{ ...profile,requirements:[...profile.requirements].reverse() },candidates);
  assert.deepEqual(estimates.get('a'),{ input:2500,output:800,cacheRead:1500,cacheWrite:0,samples:12,weight:0.5 });
  assert.equal(estimates.has('b'),false);
  const more = predictTokens(Array.from({ length:80 },() => sample),profile,candidates).get('a');
  assert.ok(more.input > 3500 && more.input < sample.input);
  assert.ok(more.weight > 0.9 && more.weight < 1);
});

test('cost is calculated from disjoint token buckets and current rates', () => {
  const prediction = { input:100,output:50,cacheRead:300,cacheWrite:0 };
  assert.equal(estimateCost(price,prediction),0.0007);
  assert.equal(estimateCost({ ...price,output_per_million:8 },prediction),0.0009);
  assert.equal(estimateCost(price,{ ...prediction,reasoning:25 }),0.0007);
  assert.equal(estimateCost(price,{ ...prediction,cacheWrite:100 }),null);
  assert.equal(estimateCost({ ...price,cache_read_per_million:null },prediction),null);
  assert.equal(estimateCost({ ...price,cache_read_per_million:null },{ ...prediction,cacheRead:0 }),0.0004);
  assert.equal(estimateCost({ ...price,status:'stale' },prediction),null);
  assert.equal(estimateCost(price,{ ...prediction,input:Infinity }),null);
  assert.equal(estimateCost(price,null),null);
  assert.equal(estimateCost({ ...price,source:'local',input_per_million:0,output_per_million:0,cache_read_per_million:0 },
    { ...prediction,cacheWrite:100 }),0);
});

test('invalid task kinds, missing token buckets and unidentified rows supply no evidence', () => {
  const rows = Array.from({ length:10 },(_,i) => [
    { ...sample,tokens:8000 },{ ...sample,cacheWrite:null },{ ...sample,usageEndpoint:undefined },
    { ...sample,outcome:'cancelled' },{ ...sample,role:'coordinator' },{ ...sample,selected:'demo/other' },
    { ...sample,input:'4000' },{ ...sample,model:null },{ ...sample,kind:'qa' },{ ...sample,usageEndpoint:'b'.repeat(64) },
  ][i]);
  assert.equal(predictTokens(rows,profile,candidates).size,0);
  assert.equal(predictTokens(Array.from({length:12},() => sample),{ ...profile,kind:'unknown' },candidates).size,0);
});
