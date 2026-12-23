import type { ApplicationEvidence, ApplicationRequirement } from '../../../entities/application/studentApplicationTypes';
import { CRITERIA } from '../../../tokens';

export function schoolEvidencePreview(
  file: ApplicationEvidence,
  requirement?: Pick<ApplicationRequirement, 'criterionId' | 'id' | 'title' | 'declarations'>
) {
  const owners = requirement?.declarations?.filter(declaration =>
    declaration.evidenceFiles?.some(evidence => evidence.id === file.id)
  );
  const declaration = owners?.length === 1 ? owners[0] : undefined;
  const requirementTitle = requirement?.title || 'Minh chứng';
  if (!file.id || !requirement?.id || !CRITERIA[requirement.criterionId] || !declaration?.id) {
    return { scope: null, requirementTitle, evidenceList: [file] };
  }

  // Navigation in the preview must stay within this declaration's supplement scope.
  return {
    scope: { criterionId: requirement.criterionId, requirementId: requirement.id, declarationId: declaration.id },
    requirementTitle,
    declaration,
    evidenceList: declaration.evidenceFiles,
  };
}
