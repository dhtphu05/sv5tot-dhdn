import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApplicationEvidence, ApplicationRequirement } from '../entities/application/studentApplicationTypes';
import { EvidenceReviewViewer } from '../staff/components/review/EvidenceReviewViewer';
import { schoolEvidencePreview } from '../staff/components/review/schoolEvidencePreview';
import type { SelectedReviewScope } from '../staff/reviewTypes';

const file: ApplicationEvidence = {
  id: 'file-a', name: 'test.pdf', fileType: 'pdf', size: '1 KB', uploadedAt: '', status: 'declared',
};
const row: ApplicationRequirement = {
  criterionId: 'academic', id: 'academic-gpa', title: 'Học tập', ruleBadge: '', status: 'declared',
  declarations: [
    { id: 'first', value: 'A', evidenceFiles: [{ ...file, id: 'another' }] },
    { id: 'second', value: 'B', evidenceFiles: [file, { ...file, id: 'file-b' }] },
  ],
};

function preview(scope: SelectedReviewScope | null, reviewStage: 'CITY' | 'SCHOOL' = 'SCHOOL') {
  return renderToStaticMarkup(createElement(EvidenceReviewViewer, {
    isOpen: true, evidence: file, evidenceList: [file], scope, reviewStage,
    canMutate: true, requirementTitle: '', currentEvidenceStatus: 'not_reviewed',
    onClose() {}, onSelectEvidence() {}, onSaveEvidenceNote() {},
    onUpdateEvidenceStatus() {}, onTransitionToSupplementRequest() {},
  }));
}

test('school preview never offers a criterion-wide request when the declaration was lost', () => {
  const html = preview({ criterionId: 'volunteer', requirementId: 'volunteer' });
  assert.ok(html.includes('Trình xem minh chứng: test.pdf'));
  assert.ok(!html.includes('>Bổ sung</span>'));
  assert.ok(html.includes('từ dòng kê khai'));
});

test('a school request follows the clicked row and file, even when the active tab differs', () => {
  const result = schoolEvidencePreview({ ...file }, row);
  assert.deepEqual(result.scope, {
    criterionId: 'academic', requirementId: 'academic-gpa', declarationId: 'second',
  });
  assert.equal(result.declaration, row.declarations[1]);
  assert.deepEqual(result.evidenceList.map(e => e.id), ['file-a', 'file-b']);
  assert.ok(preview(result.scope).includes('>Bổ sung</span>'));
});

test('missing or ambiguous evidence is viewable without targeting an arbitrary declaration', () => {
  const first = { ...row.declarations[0], evidenceFiles: [file] };
  for (const req of [
    undefined, { ...row, declarations: [] }, { ...row, declarations: [first, row.declarations[1]] },
    { ...row, declarations: [{ ...first, id: '' }] },
  ]) {
    const result = schoolEvidencePreview(file, req);
    assert.equal(result.scope, null);
    assert.deepEqual(result.evidenceList, [file]);
    const html = preview(result.scope);
    assert.ok(html.includes('Trình xem minh chứng: test.pdf'));
    assert.ok(html.includes('từ dòng kê khai'));
    assert.ok(!html.includes('>Bổ sung</span>'));
  }
});

test('the ĐHĐN review stage retains its existing supplement action', () => {
  assert.ok(preview({ criterionId: 'academic', requirementId: row.id }, 'CITY').includes('>Bổ sung</span>'));
});
