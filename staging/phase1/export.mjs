// Synthetic-only CMIS entity adapter. No database, network, routes or credentials.
import { geometryHashOf } from '../../src/services/GeometryVersioning.ts';
import { evaluatePlot } from '../../src/services/EudrStatusService.ts';

const must = (condition, message) => { if (!condition) throw new Error(message); };
const id = value => {
  must(typeof value === 'string' && /^PILOT-[A-Z0-9-]{1,144}$/.test(value), 'Synthetic ID required');
  return value;
};
const revision = n => { must(Number.isSafeInteger(n) && n > 0, 'Positive source revision required'); return n; };
const day = value => {
  must(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'ISO calendar date required');
  const d = new Date(value);
  must(!Number.isNaN(+d) && d.toISOString().slice(0,10) === value, 'Invalid calendar date');
  return value;
};
const datePart = value => day(typeof value === 'string' ? value.slice(0,10) : value.toISOString().slice(0,10));
const allowedTypes = new Set(['LOCAL_BUYER','COOPERATIVE','AGENCY','EXPORTER']);
const commodity = value => {
  const result = {COCOA:'COCOA', COFFEE:'COFFEE', PALM:'OIL_PALM', 'OIL PALM':'OIL_PALM', OIL_PALM:'OIL_PALM'}[String(value).trim().toUpperCase()];
  must(result, 'Unsupported commodity');
  return result;
};
function polygonOrPoint(g, area) {
  const xy = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) &&
    Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
  if (!g || !Number.isFinite(area) || area <= 0) return false;
  if (g.type === 'Point') return area <= 4 && xy(g.coordinates);
  return g.type === 'Polygon' && Array.isArray(g.coordinates) && g.coordinates.length > 0 &&
    g.coordinates.every(r => Array.isArray(r) && r.length >= 4 && r.every(xy) &&
      JSON.stringify(r[0]) === JSON.stringify(r.at(-1)) &&
      new Set(r.map(p => JSON.stringify(p))).size >= 3);
}
export function farmerRecord(farmer, sourceRevision) {
  id(farmer.id);
  return {id:farmer.id, identity_verified:farmer.identityStatus === 'Verified' && farmer.isActive === true,
    source_revision:revision(sourceRevision)};
}
export function plotRecord({farmer,farm,plot,plotCommodity,assessment,assessmentInputs,review,documents,sourceRevision,asOf}) {
  day(asOf); id(farmer.id); id(farm.id); id(farm.geoId); id(plot.id); id(plotCommodity.id);
  must(farm.farmer?.id === farmer.id && plot.farmId === farm.id && plotCommodity.plotId === plot.id,
    'Farmer/farm/plot/commodity association mismatch');
  must(plot.isActive === true && plotCommodity.isActive === true, 'Inactive plot or commodity');
  must(Array.isArray(plot.plotCommodities) && plot.plotCommodities.filter(c=>c.isActive === true).length === 1 &&
    plot.plotCommodities.some(c => c.id === plotCommodity.id && c.isActive === true),
    'Pilot supports a single active commodity per plot; no implicit allocation');
  const geometry = plot.boundary;
  must(polygonOrPoint(geometry, plot.areaHa), 'Unsupported or malformed plot geometry');
  const hash = geometryHashOf(geometry);
  must(hash && hash === plot.geometryHash, 'Geometry hash mismatch');
  const version = revision(plot.geometryVersion);
  const geometryValid = farm.geometryStatus === 'Valid' && farm.overlapsExistingFarm === false && farm.boundaryReviewFlag === false;
  const sameBoundary = r => r && r.plotId === plot.id && r.farmId === farm.id &&
    r.geometryHash === hash && r.geometryVersion === version;
  const currentRisk = sameBoundary(assessment) && assessment.whispVerified === true &&
    assessment.supersededByGeometryChange === false && assessment.flaggedForReassessment === false;
  const riskDate = currentRisk ? datePart(assessment.createdAt) : null;
  const currentReview = currentRisk && sameBoundary(review) && review.isFinal === true &&
    review.riskAssessmentId === assessment.id && Boolean(review.reviewedByUserId) &&
    datePart(review.createdAt) >= riskDate && datePart(review.createdAt) <= asOf;
  const docs = Array.isArray(documents) ? documents : [];
  for (const d of docs) { id(d.id); must(d.farmId === farm.id,'Document farm mismatch'); }
  const legal = docs.length > 0 && docs.every(d=>d.status === 'Valid');
  const risk = currentRisk && riskDate <= asOf && assessmentInputs &&
    datePart(assessmentInputs.assessedAt) === riskDate ? assessmentInputs : null;
  const evaluated = evaluatePlot({
    plotId:plot.id,plotName:'Synthetic',isDefault:plot.isDefault === true,
    hasValidBoundary:geometryValid,assessment:risk,jobStatus:null,jobFailureMessage:null,
    legalDocuments:docs.map(d=>({status:['Valid','Pending','Invalid'].includes(d.status)?d.status:'Invalid'})),
    finalReview:currentReview ? {decision:review.decision,reason:'Synthetic review',reviewedByName:null,createdAt:review.createdAt} : null
  });
  // Extra pilot policy: final cleared review, verified identity and consent are mandatory.
  const eligible = evaluated.status === 'compliant' && currentReview && review.decision === 'cleared' &&
    legal && risk && assessment.legalityRisk === false && farmer.identityStatus === 'Verified' &&
    farmer.isActive === true && farmer.consent === true && geometryValid;
  let state = 'NEEDS_REVIEW';
  if (eligible) state = 'ELIGIBLE';
  else if (evaluated.status === 'high_risk' || evaluated.status === 'non_compliant') state = 'HIGH_RISK';
  else if (evaluated.status === 'assessment_pending') state = 'PENDING';
  if (currentRisk) id(assessment.id);
  if (currentReview) id(review.id);
  return {record:{id:plot.id,farmer_id:farmer.id,farm_id:farm.id,geoid:farm.geoId,commodity:commodity(plotCommodity.commodityName),
    geometry,geometry_version:version,geometry_valid:geometryValid,review_state:state,
    risk_evidence:risk ? assessment.id : null,legal_evidence:legal && currentReview ? review.id : null,
    consent:farmer.consent === true,assessed_on:currentReview ? datePart(review.createdAt):null,source_revision:revision(sourceRevision)},
    cmis_geometry_hash:hash,review_id:currentReview ? review.id:null,legal_document_ids:legal?docs.map(d=>d.id).sort():[]};
}
export function businessRecord({business,credential,credentialKind,authorizedCommodities,sourceRevision}) {
  id(business.id);id(credential.id);
  must(allowedTypes.has(business.type) && credential.business?.id === business.id,'Business/credential association mismatch');
  const exporter=business.type==='EXPORTER';
  must(credentialKind===(exporter?'LICENSE':'PERMIT'), 'Credential category mismatch');
  must(business.eligibility===(exporter?'LICENSE_ALLOWED':'PERMIT_ALLOWED'),'Business eligibility mismatch');
  must((exporter?credential.type:credential.typeOfEntity)===business.type,'Credential role mismatch');
  const source=exporter?authorizedCommodities:credential.intendedCommodities;
  must(Array.isArray(source) && source.length>0,'Explicit commodity authorization required (license has no commodity column)');
  const commodities=[...new Set(source.map(commodity))].sort();
  const start=datePart(credential.validFrom), end=datePart(credential.validTo);
  must(start<=end,'Reversed credential dates');
  const valid=exporter?['LICENSE_ISSUED','ACTIVE'].includes(credential.status):credential.status==='PERMIT_ISSUED';
  const status=valid?'VALID':credential.status==='EXPIRED'?'EXPIRED':credential.status==='SUSPENDED'?'SUSPENDED':'HELD';
  return {id:business.id,category:business.type,credential_id:credential.id,credential_type:credentialKind,
    credential_status:status,valid_from:start,valid_until:end,commodities,source_revision:revision(sourceRevision)};
}
export function makeSnapshot(farmers,plots,businesses) {
  for (const rows of [farmers,plots.map(x=>x.record),businesses]) {
    const ids=rows.map(x=>id(x.id));must(new Set(ids).size===ids.length,'Duplicate source identity');
  }
  return {schema_version:1,synthetic:true,source_system:'CMIS',farmers,plots,businesses};
}
