import test from 'node:test';
import assert from 'node:assert/strict';
import {plotRecord,businessRecord,farmerRecord,makeSnapshot} from './export.mjs';
import {source,credential,snapshot} from './fixture.mjs';
test('native CMIS geometry and compliance helpers export exact plot sources',()=>{
  const s=snapshot();assert.equal(s.plots.length,3);assert.equal(s.plots[0].record.review_state,'ELIGIBLE');assert.equal(s.plots[2].record.commodity,'OIL_PALM');
  assert.equal(s.plots[0].cmis_geometry_hash.length,64);assert.equal(s.businesses[2].credential_type,'LICENSE');
});
test('reject real identifier and farmer association mismatch',()=>{const x=source();x.farmer.id='real-id';assert.throws(()=>plotRecord(x));const y=source();y.farm.farmer.id='PILOT-WRONG';assert.throws(()=>plotRecord(y));});
test('geometry hash tampering or invalid polygon rejected',()=>{const x=source();x.plot.geometryHash='bad';assert.throws(()=>plotRecord(x));const y=source();y.plot.boundary.coordinates[0].pop();assert.throws(()=>plotRecord(y));});
test('stale assessment or review blocks clearance',()=>{for(const field of ['assessment','review']){const x=source();x[field].geometryVersion=2;assert.notEqual(plotRecord(x).record.review_state,'ELIGIBLE');}});
test('identity conflict, missing consent, overlap and unknown legal status fail closed',()=>{for(const mutate of [x=>x.farmer.identityStatus='Conflict',x=>x.farmer.consent=false,x=>x.farm.overlapsExistingFarm=true,x=>x.documents[0].status='UNKNOWN']){const x=source();mutate(x);assert.notEqual(plotRecord(x).record.review_state,'ELIGIBLE');}});
test('missing final review and unverified satellite result cannot clear',()=>{for(const mutate of [x=>x.review=null,x=>x.assessment.whispVerified=false,x=>x.assessment.flaggedForReassessment=true]){const x=source();mutate(x);assert.notEqual(plotRecord(x).record.review_state,'ELIGIBLE');}});
test('no implicit mixed-commodity allocation',()=>{const x=source();x.plot.plotCommodities.push({id:'PILOT-PC-OTHER',isActive:true});assert.throws(()=>plotRecord(x));});
test('credential mapping preserves held/revoked status and requires exporter commodity evidence',()=>{const x=credential();x.credential.status='DG_APPROVED';assert.equal(businessRecord(x).credential_status,'HELD');const y=credential('EXPORTER','EXPORTER');delete y.authorizedCommodities;assert.throws(()=>businessRecord(y));});
test('invalid dates, role mismatch, duplicates, stale review rejected or held',()=>{const x=credential();x.credential.validTo='2026-02-30';assert.throws(()=>businessRecord(x));const y=credential();y.credential.typeOfEntity='AGENCY';assert.throws(()=>businessRecord(y));const a=source();const f=farmerRecord(a.farmer,1);assert.throws(()=>makeSnapshot([f,f],[],[]));a.review.riskAssessmentId='PILOT-OTHER';assert.notEqual(plotRecord(a).record.review_state,'ELIGIBLE');});
