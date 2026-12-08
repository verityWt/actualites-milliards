import test from 'node:test';
import assert from 'node:assert/strict';
import { gdeltDate, gdeltVolume, gleifCandidates } from './lib/parse.mjs';

// Known defects: TODO tests become mandatory when the parser is corrected.
test('GDELT rejects impossible calendar dates', {todo: 'strict calendar roundtrip'}, () => {
  assert.equal(gdeltDate('20260230T120000Z'), null);
});
test('GDELT missing volume is not zero', {todo: 'strict numeric validation'}, () => {
  assert.deepEqual(gdeltVolume({timeline:[{data:[{date:'20261207T120000Z',value:null}]}]}), []);
});
test('GLEIF rejects invalid check digits', {todo: 'ISO 17442 checksum'}, () => {
  assert.deepEqual(gleifCandidates({data:[{id:'ABCDEFGHIJKLMNOPQRST',attributes:{entity:{legalName:{name:'Example'}}}}]}), []);
});
test('GLEIF malformed alternate names do not abort collection', {todo: 'array schema guard'}, () => {
  assert.doesNotThrow(() => gleifCandidates({data:[{id:'5493001KJTIIGC8Y1R12',attributes:{entity:{legalName:{name:'Example'},otherNames:{}}}}]}));
});
test('GDELT preserves explicit zero', () => {
  assert.deepEqual(gdeltVolume({timeline:[{data:[{date:'20261207T120000Z',value:0}]}]}), [{date:'2026-12-07T12:00:00Z',value:0}]);
});
