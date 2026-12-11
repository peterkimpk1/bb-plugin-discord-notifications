/**
 * The local preview fixture registry a provenance record's seeds must come from: the keys of
 * `PREVIEW_SEED_FIXTURES` in npi-manager's `scripts/dev/run-preview-lease.mjs`, read at 47f6bbd
 * (the file last changed at b5beb4b, 2026-12-07). Each is a synthetic fixture from
 * `e2e/fixtures/seed.ts`, so a preview seeded with them shows no real customer's data.
 *
 * It fails closed. A fixture npi-manager adds later is refused as `seed-unregistered`, and its media
 * is withheld with a note, until it is added here.
 */
export const PREVIEW_SEEDS: readonly string[] = Object.freeze([
  'seedAccountOffboarding', 'seedClients', 'seedMetrcItems', 'seedMr2LocationWrite', 'seedMetrcPackageWorkbench', 'seedPkRepackage',
  'seedPkRepackagePb', 'seedMetrcTagPool', 'seedMetrcKeyIsolation', 'seedAssistantActivity', 'seedBatchRegister', 'seedBatchQaExpectations',
  'seedContentReview', 'seedContentDrafts', 'seedContentFeedback', 'seedContentImages', 'seedContentPerformance',
  'seedContentPerformanceOperator', 'seedContentPerformanceDisabled', 'seedCoaLibrary', 'seedFacilityInspection',
  'seedComplianceEvidenceIsolation', 'seedInventoryRunwayForecast', 'seedInventoryRunwayExplainer', 'seedRunwayAlertWitness',
  'seedInvitationActivation', 'seedLabReviewers', 'seedLedgerCogs', 'seedLedgerRecipeFreeSupplements', 'seedNfMeta', 'seedLedgerCopyWizard',
  'seedLedgerReviewQueue', 'seedGummyRunLabor', 'seedGoOperationHistory', 'seedLedgerUnitBasisGap', 'seedLedgerProductDrill',
  'seedMappedFormulation', 'seedRecipeExports', 'seedNpiItems', 'seedNavigationAudiences', 'seedOrderEntry', 'seedOrderBackorder',
  'seedOrderDrawer', 'seedOrderManifestHandoff', 'seedPilotOnboarding', 'seedPilotSuccess', 'seedProductRecordCandidates', 'seedProducts',
  'seedProductionCalendar', 'seedProductionRuns', 'seedProductionRunsMint', 'seedProductionRunsConvert', 'seedRunConsumptionRehearsal',
  'seedProspectReconcile', 'seedQualityAssessments', 'seedQualityChecklistCoverage', 'seedQualityEquipment', 'seedQualityLegacyIntake',
  'seedQualityRecords', 'seedQualityRegisterDrawer', 'seedQualityTraining', 'seedQualityTrainingSessions', 'seedQualityQuizzes',
  'seedReceivingSupplierInvoiceFiles', 'seedReconcilePair', 'seedRecentActivityLogTime', 'seedTaskGroup', 'seedRsoClient', 'seedSalesMenu',
  'seedStorefrontAudiences', 'seedSupplierInvoiceSkuMatch', 'seedSupportBacklog', 'seedSupportDeskPreview', 'seedSupportTeam', 'seedTastings',
  'seedTwoOrganizationMember',
]);
