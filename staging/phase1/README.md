# CMIS × Trace — Phase 1 synthetic staging contract
**Not hosted staging or production integration.** This additive directory is not imported by the application, creates no routes, migrations, credentials or network requests, and handles synthetic PILOT-* identifiers only. It uses the existing CMIS GeometryVersioning and EudrStatusService pure functions directly. No existing application files are changed.

## Run
From CMIS root on Node 24+ (built-in TypeScript stripping):
```sh
node --test staging/phase1/export.test.mjs
node staging/phase1/fixture.mjs > /tmp/lacra-cmis-pilot.json
```
Copy that **synthetic-only** JSON to the Trace staging branch's `staging/phase1/cmis_snapshot.json` and run its tests. The committed example there was generated here. No production data is needed.

## Boundary of this increment
- Actual entity-shaped inputs: Farmer, Farm, Plot, PlotCommodity, RiskAssessment, PlotEudrReview, FarmDocument, Business, Permit and License.
- A source plot is linked explicitly to the farmer/farm/commodity; CMIS geometry version/hash is checked using the native function. The pilot supports a single active commodity per plot and Point (area <=4 ha) or Polygon only. GIS validation is upstream; the structural checks do not prove land legality or accurate area. MultiPolygon/mixed-crop support needs an explicit source-commodity identity design.
- This strict pilot requires a current verified risk assessment, current final cleared review against the exact assessment and boundary, valid documents, consent, verified active farmer, and no overlap/review flag. It prevents weaker eligibility from becoming cleared in the pilot. The review authorization and required document set must be verified by the real authoritative CMIS read service. The assessmentInputs are synthetic pre-shaped evaluator inputs; actual WhISP payload lookup and authorization are not implemented.
- Permit/License status, association, role, validity dates and authorized commodity scope are exported. Exporter licenses lack a commodity column; the caller must supply explicit authorized scope rather than assume all commodities. No historical permit reconciliation or real license activation.
- Explicit source revision values are injected by the synthetic fixture. Real integration needs a persistent transactional outbox and monotonic revision assignment. No customer or farmer PII (names, phone, ID images) is included.
- The snapshot is not signed. Do not use it as an authenticated API or rely on it as a regulatory attestation. Hosted staging must enforce service authentication, authorization, complete evidence loading, provenance, replay protection and freshness. No automatic EUDR compliance or official DDS submission.
- Trace's running WHM code is not the public GitHub baseline. A source-only private backup/reconciliation of the actual server changes and a separate database/environment are mandatory before connecting a real API. No QuickPick/production changes, no deployment. The corresponding Trace branch is a contract candidate, not the WHM source.

## Next gate
Confirm actual deployment source privately, establish isolated staging databases and service secrets, then implement repository read boundaries, transactional source revisions/outbox, authenticated API, crosswalk and exact custody events in actual deployed code. Validate two backends over HTTP, PostgreSQL concurrency, roles, revoked/expired identities, rollback and mobile/admin UI; only then review production rollout separately.
