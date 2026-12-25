import {geometryHashOf} from '../../src/services/GeometryVersioning.ts';
import {farmerRecord,plotRecord,businessRecord,makeSnapshot} from './export.mjs';
export function source(suffix='A', commodity='Cocoa', offset=0) {
  const farmer={id:'PILOT-FARMER-'+suffix.slice(0,1),identityStatus:'Verified',isActive:true,consent:true};
  const farm={id:'PILOT-FARM-'+suffix,geoId:'PILOT-GEOID-'+suffix,farmer:{id:farmer.id},geometryStatus:'Valid',overlapsExistingFarm:false,boundaryReviewFlag:false};
  const boundary={type:'Polygon',coordinates:[[[offset,0],[offset+.001,0],[offset+.001,.001],[offset,.001],[offset,0]]]};
  const c={id:'PILOT-PC-'+suffix,plotId:'PILOT-PLOT-'+suffix,commodityName:commodity,isActive:true};
  const plot={id:c.plotId,farmId:farm.id,boundary,geometryHash:geometryHashOf(boundary),geometryVersion:1,areaHa:1,isDefault:true,isActive:true,plotCommodities:[c]};
  const assessment={id:'PILOT-RISK-'+suffix,plotId:plot.id,farmId:farm.id,geometryHash:plot.geometryHash,geometryVersion:1,whispVerified:true,supersededByGeometryChange:false,flaggedForReassessment:false,legalityRisk:false,createdAt:'2026-12-18'};
  const review={id:'PILOT-REVIEW-'+suffix,plotId:plot.id,farmId:farm.id,geometryHash:plot.geometryHash,geometryVersion:1,isFinal:true,riskAssessmentId:assessment.id,decision:'cleared',reviewedByUserId:'PILOT-REVIEWER',createdAt:'2026-12-19'};
  return {farmer,farm,plot,plotCommodity:c,assessment,review,documents:[{id:'PILOT-DOC-'+suffix,farmId:farm.id,status:'Valid'}],
    assessmentInputs:{deforestationRisk:false,riskLabel:'low',eufo2020Ha:0,areaHa:1,distAfter2020Ha:0,gfcLossAfter2020Ha:0,post2020EventYears:[],assessedAt:'2026-12-18'},sourceRevision:1,asOf:'2026-12-25'};
}
export function credential(category='LOCAL_BUYER', suffix='BUYER') {
  const exporter=category==='EXPORTER';
  const business={id:'PILOT-'+suffix,type:category,eligibility:exporter?'LICENSE_ALLOWED':'PERMIT_ALLOWED'};
  return {business,credential:{id:'PILOT-CREDENTIAL-'+suffix,business:{id:business.id},type:category,typeOfEntity:category,
    status:exporter?'LICENSE_ISSUED':'PERMIT_ISSUED',validFrom:'2026-01-01',validTo:'2027-01-01',intendedCommodities:['COCOA','PALM']},
    credentialKind:exporter?'LICENSE':'PERMIT',authorizedCommodities:['COCOA'],sourceRevision:1};
}
export function snapshot(){
  const a=source('A'),b=source('B','Cocoa',.01),p=source('A-PALM','Oil Palm',.02);
  return makeSnapshot([farmerRecord(a.farmer,1),farmerRecord(b.farmer,1)],
    [a,b,p].map(plotRecord),[credential(),credential('AGENCY','AGENCY'),credential('EXPORTER','EXPORTER')].map(businessRecord));
}
if(process.argv[1] && import.meta.url===new URL('file://'+process.argv[1]).href) console.log(JSON.stringify(snapshot()));
